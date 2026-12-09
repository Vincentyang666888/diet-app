// 飲控 App：聊天訊息推播（Supabase Edge Function，名稱：push）
// - GET：回傳推播用的公開金鑰（第一次會自動產生 VAPID 金鑰並存在資料庫 push_config）
// - POST：由資料庫觸發器在有新訊息時呼叫，送推播給收件人的所有裝置
import * as webpush from "jsr:@negrel/webpush@0.5.0";
import { createClient } from "npm:@supabase/supabase-js@2";

const URL_ = Deno.env.get("SUPABASE_URL")!;
function adminKey(): string {
  try {
    const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
    const v = k.default || Object.values(k)[0];
    if (v) return v as string;
  } catch (_) { /* ignore */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}
const db = createClient(URL_, adminKey(), { auth: { persistSession: false } });
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

type Cfg = { secret: string; vapid: webpush.ExportedVapidKeys | null; public_key: string | null };
let server: webpush.ApplicationServer | null = null;
let cfgCache: Cfg | null = null;

async function config(): Promise<Cfg> {
  if (cfgCache?.vapid) return cfgCache;
  const { data, error } = await db.from("push_config").select("secret,vapid,public_key").eq("id", 1).single();
  if (error) throw new Error("push_config: " + error.message);
  let cfg = data as Cfg;
  if (!cfg.vapid) {
    const keys = await webpush.generateVapidKeys({ extractable: true });
    const vapid = await webpush.exportVapidKeys(keys);
    const public_key = await webpush.exportApplicationServerKey(keys);
    const { data: upd } = await db.from("push_config").update({ vapid, public_key }).eq("id", 1).is("vapid", null).select("secret,vapid,public_key");
    if (upd && upd.length) cfg = upd[0] as Cfg;
    else {
      const { data: again } = await db.from("push_config").select("secret,vapid,public_key").eq("id", 1).single();
      cfg = again as Cfg;
    }
  }
  cfgCache = cfg;
  return cfg;
}

async function appServer(cfg: Cfg) {
  if (!server) {
    server = await webpush.ApplicationServer.new({
      contactInformation: "https://vincentyang666888.github.io/diet-app/",
      vapidKeys: await webpush.importVapidKeys(cfg.vapid!),
    });
  }
  return server;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const cfg = await config();
    if (req.method === "GET") return json({ key: cfg.public_key });
    if (req.method !== "POST") return json({ error: "method" }, 405);
    if (req.headers.get("x-push-secret") !== cfg.secret) return json({ error: "forbidden" }, 403);

    const { message_id } = await req.json();
    const { data: m } = await db.from("messages").select("id,sender,recipient,body").eq("id", message_id).single();
    if (!m) return json({ error: "no message" }, 404);
    const [{ data: subs }, { data: prof }, { count }] = await Promise.all([
      db.from("push_subs").select("endpoint,p256dh,auth").eq("user_id", m.recipient),
      db.from("profiles").select("nickname").eq("id", m.sender).single(),
      db.from("messages").select("id", { count: "exact", head: true }).eq("recipient", m.recipient).is("read_at", null),
    ]);
    if (!subs?.length) return json({ sent: 0 });

    const payload = JSON.stringify({
      title: prof?.nickname || "朋友",
      body: String(m.body).slice(0, 200),
      from: m.sender,
      badge: count || 0,
    });
    const as = await appServer(cfg);
    let sent = 0;
    await Promise.all(subs.map(async (s) => {
      try {
        await as.subscribe({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } })
          .pushTextMessage(payload, { urgency: webpush.Urgency.High, ttl: 86400 });
        sent++;
      } catch (e) {
        const st = e instanceof webpush.PushMessageError ? e.response.status : 0;
        if (st === 404 || st === 410) await db.from("push_subs").delete().eq("endpoint", s.endpoint);
        else console.error("push failed", st, String(e));
      }
    }));
    return json({ sent });
  } catch (e) {
    console.error(e);
    return json({ error: String(e) }, 500);
  }
});
