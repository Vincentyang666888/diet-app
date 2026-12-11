// 雲端同步與朋友功能（Supabase）
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Math.round(n || 0).toLocaleString('zh-TW');
const cfg = window.DK_CLOUD || {};
const dk = window.dk;
const enabled = !!(cfg.url && cfg.key);
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d } catch (e) { return d } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)) } catch (e) { } }
};
const MEALS = { b: '早餐', l: '午餐', d: '晚餐', s: '點心' };

let sb = null, user = null, me = null, authMode = 'in';
let privts = LS.get('dk.privts', 0), queue = LS.get('dk.syncq', { days: [], priv: false });
// 刪除紀錄（墓碑）：記住刪掉的項目 id，合併時才不會被別的裝置「復活」
let tomb = LS.get('dk.tomb', {});
let snap = {};
const lists = d => { const { LOG, EXL } = dk.state(); return [LOG[d] || [], EXL[d] || []] };
const snapOf = d => JSON.stringify(lists(d));
function takeSnap() { const { LOG, EXL } = dk.state(); snap = {}; for (const d of new Set([...Object.keys(LOG), ...Object.keys(EXL)])) snap[d] = snapOf(d) }
takeSnap();

function setSync(t) { const e = $('syncState'); if (e) e.textContent = t }
function pruneTomb() { const lim = dk.key(new Date(Date.now() - 90 * 864e5)); for (const d of Object.keys(tomb)) if (d < lim) delete tomb[d] }
function saveQ() { pruneTomb(); LS.set('dk.syncq', queue); LS.set('dk.privts', privts); LS.set('dk.tomb', tomb) }
const ver = x => x.u || x.t || 0;
const sig = arr => arr.map(x => [x.id, ver(x), x.kcal, x.name, x.photo || '', x.meal || '', x.min || ''].join('\u0001')).sort().join('\u0002');
// 逐項合併：兩邊的項目都留下，被刪除的拿掉，同一項目取較新的修改
function mergeList(a, b, dead) {
  const m = new Map();
  for (const x of [...(a || []), ...(b || [])]) {
    if (!x || !x.id || dead.has(x.id)) continue;
    const o = m.get(x.id); if (!o || ver(x) > ver(o)) m.set(x.id, x);
  }
  return [...m.values()].sort((p, q) => (p.t || 0) - (q.t || 0) || String(p.id).localeCompare(String(q.id)));
}
function mergeDay(d, r) {
  const dead = new Set(tomb[d] || []), [li, le] = lists(d);
  return [mergeList(li, r && r.items, dead), mergeList(le, r && r.ex, dead)];
}

// 本機資料一有變動就記下來，登入時上傳
window.dkOnSet = k => {
  if (k === 'log' || k === 'ex') {
    const { LOG, EXL } = dk.state();
    for (const d of new Set([...Object.keys(LOG), ...Object.keys(EXL), ...Object.keys(snap)])) {
      const s = snapOf(d);
      if (s === snap[d]) continue;
      let before = []; try { const o = JSON.parse(snap[d] || '[[],[]]'); before = [...o[0], ...o[1]].map(x => x.id) } catch (e) { }
      const now = new Set([...(LOG[d] || []), ...(EXL[d] || [])].map(x => x.id));
      const gone = before.filter(id => id && !now.has(id));
      let t = (tomb[d] || []).filter(id => !now.has(id));
      if (gone.length) t = [...new Set([...t, ...gone])];
      if (t.length) tomb[d] = t; else delete tomb[d];
      if (gone.length) queue.priv = true;
      snap[d] = s; if (!queue.days.includes(d)) queue.days.push(d);
    }
  } else if (k === 'profile' || k === 'weights') {
    privts = Date.now(); queue.priv = true;
    const t = dk.key(new Date()); if (!queue.days.includes(t)) queue.days.push(t);
  } else return;
  saveQ(); schedule();
};

let flushT = null, flushing = false;
function schedule(ms = 800) { if (!user) return; clearTimeout(flushT); flushT = setTimeout(flush, ms) }
function rowOf(d, items, ex) {
  return { user_id: user.id, day: d, items, ex, goal: Math.round(dk.goal()), kcal: items.reduce((a, x) => a + (x.kcal || 0), 0), ex_kcal: ex.reduce((a, x) => a + (x.kcal || 0), 0), updated_at: Date.now() };
}
function applyMerged(changed) {
  if (!Object.keys(changed).length) return;
  const L = {}, E = {}; for (const d in changed) { L[d] = changed[d][0]; E[d] = changed[d][1] }
  dk.apply({ LOG: L, EXL: E }); takeSnap();
}
async function pushPriv() {
  const { P, W } = dk.state();
  const { error } = await sb.from('private_state').upsert({ user_id: user.id, data: { profile: P, weights: W, tomb }, updated_at: privts || Date.now() });
  if (error) throw error;
}
async function flush() {
  if (!user || flushing) return; flushing = true;
  try {
    if (queue.priv) { await pushPriv(); queue.priv = false; saveQ() }
    if (queue.days.length) {
      const ds = [...queue.days];
      for (let i = 0; i < ds.length; i += 100) {
        const part = ds.slice(i, i + 100);
        // 寫入前先讀雲端，合併後再寫，避免蓋掉別的裝置剛新增的紀錄
        const { data, error: e1 } = await sb.from('days').select('day,items,ex').in('day', part);
        if (e1) throw e1;
        const remote = Object.fromEntries((data || []).map(r => [r.day, r])), changed = {}, rows = [];
        for (const d of part) {
          const [mi, me2] = mergeDay(d, remote[d]), [li, le] = lists(d);
          if (sig(mi) !== sig(li) || sig(me2) !== sig(le)) changed[d] = [mi, me2];
          if (!remote[d] && !mi.length && !me2.length) continue;
          rows.push(rowOf(d, mi, me2));
        }
        applyMerged(changed);
        if (rows.length) { const { error } = await sb.from('days').upsert(rows); if (error) throw error }
      }
      queue.days = queue.days.filter(d => !ds.includes(d));
    }
    saveQ(); setSync('已同步');
  } catch (e) { console.warn('sync failed', e); setSync('尚未同步，稍後自動重試'); clearTimeout(flushT); flushT = setTimeout(flush, 30000) }
  finally { flushing = false }
}

// 登入或回到 App 時：把雲端和手機的紀錄逐項合併，兩邊都不會被整天蓋掉
async function pull() {
  setSync('同步中…');
  const { data: ps, error: pe } = await sb.from('private_state').select('data,updated_at').maybeSingle();
  if (pe) throw pe;
  const o = {};
  if (ps && ps.data && ps.data.tomb) { for (const d in ps.data.tomb) tomb[d] = [...new Set([...(tomb[d] || []), ...ps.data.tomb[d]])] }
  if (ps && ps.updated_at > privts && ps.data) { if (ps.data.profile) o.P = ps.data.profile; if (ps.data.weights) o.W = ps.data.weights; privts = ps.updated_at }
  else if (dk.state().P && (!ps || privts > (ps.updated_at || 0) || !privts)) { if (!privts) privts = Date.now(); queue.priv = true }
  if (Object.keys(o).length) dk.apply(o);
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('days').select('day,items,ex').order('day').range(from, from + 999);
    if (error) throw error; rows.push(...data); if (data.length < 1000) break;
  }
  const remote = Object.fromEntries(rows.map(r => [r.day, r])), changed = {};
  const { LOG, EXL } = dk.state();
  for (const d of new Set([...Object.keys(remote), ...Object.keys(LOG), ...Object.keys(EXL)])) {
    const r = remote[d], [mi, me2] = mergeDay(d, r), [li, le] = lists(d);
    if (sig(mi) !== sig(li) || sig(me2) !== sig(le)) changed[d] = [mi, me2];
    const rs = r ? [r.items || [], r.ex || []] : [[], []];
    if ((sig(mi) !== sig(rs[0]) || sig(me2) !== sig(rs[1])) && (r || mi.length || me2.length) && !queue.days.includes(d)) queue.days.push(d);
  }
  applyMerged(changed);
  saveQ(); await flush();
}

// 智慧鏡頭的照片：先存在手機，登入後自動上傳，讓朋友看得到
let photoBusy = false;
window.dkSyncPhotos = async () => {
  if (!user || photoBusy || !window.dkPhotos) return; photoBusy = true;
  try {
    const { LOG } = dk.state();
    for (const d of Object.keys(LOG)) {
      const pids = [...new Set((LOG[d] || []).filter(x => x.pid && !x.photo).map(x => x.pid))];
      for (const pid of pids) {
        const dataUrl = await window.dkPhotos.get(pid).catch(() => null);
        if (!dataUrl) continue;
        const blob = await (await fetch(dataUrl)).blob();
        const path = `${user.id}/${pid}.jpg`;
        const { error } = await sb.storage.from('meal-photos').upload(path, blob, { contentType: 'image/jpeg' });
        if (error && !/exist|duplicate/i.test(error.message || '') && error.statusCode !== '409') throw error;
        const cur = dk.state().LOG[d] || [];
        dk.apply({ LOG: { [d]: cur.map(x => x.pid === pid ? { ...x, photo: path, u: Date.now() } : x) } }); window.dkOnSet('log');
      }
    }
  } catch (e) { console.warn('photo upload failed', e); setSync('照片尚未上傳，稍後自動重試'); setTimeout(() => window.dkSyncPhotos(), 60000) }
  finally { photoBusy = false }
};

window.dkPhotoUrl = async path => { if (!sb || !user) return null; const { data } = await sb.storage.from('meal-photos').createSignedUrl(path, 3600); return data && data.signedUrl || null };

// ===== 朋友分頁 =====
function seg(id, v) { for (const b of $(id).children) b.classList.toggle('on', b.dataset.v === v) }
function viewState() {
  $('fOff').classList.toggle('hide', enabled);
  $('fAuth').classList.toggle('hide', !enabled || !!user);
  $('fMain').classList.toggle('hide', !enabled || !user);
}
window.dkFriends = async () => {
  viewState();
  if (!user || !me) return;
  $('meNick').textContent = me.nickname || '我'; $('myCode').textContent = me.friend_code; seg('shareSeg', me.share_level);
  pushView();
  await loadFriends();
};
async function loadFriends() {
  await loadUnread();
  const { data, error } = await sb.rpc('friends_overview', { p_day: dk.key(new Date()) });
  if (error) { $('fList').innerHTML = '<p class="err">讀取朋友失敗，請按「重新整理」再試。</p>'; return }
  const inc = data.filter(f => f.status === 'pending' && f.incoming), out = data.filter(f => f.status === 'pending' && !f.incoming), acc = data.filter(f => f.status === 'accepted');
  $('fReq').innerHTML = inc.length || out.length ? `<div class="card"><h3 style="margin:0">好友邀請</h3>${inc.map(f => `<div class="item"><span class="n">${esc(f.nickname || '未命名')} 想加你為朋友</span><div class="reqb"><button data-acc="${f.req_id}" style="background:var(--hot);color:#fff">接受</button><button data-rej="${f.req_id}" style="background:var(--line);color:var(--ink)">拒絕</button></div></div>`).join('')}${out.map(f => `<div class="item"><span class="n">已邀請 ${esc(f.nickname || '未命名')}</span><span class="note" style="margin:0">等待對方接受</span></div>`).join('')}</div>` : '';
  $('fList').innerHTML = acc.length ? acc.map(f => {
    const g = (f.goal || 0) + (f.ex_kcal || 0), w = g ? Math.min(f.kcal / g, 1) * 100 : 0;
    const un = unread[f.fid] || 0;
    return `<div class="frw"><button class="fr" data-f="${esc(f.fid)}"><b>${esc(f.nickname || '未命名')}</b><span class="v num">${fmt(f.kcal)}${g ? ' / ' + fmt(g) : ''} 大卡</span><span class="t"><i class="${g && f.kcal > g ? 'o' : ''}" style="width:${w}%"></i></span></button><button class="chb" data-chat="${esc(f.fid)}" data-nick="${esc(f.nickname || '朋友')}">聊天${un ? `<span class="badge">${un}</span>` : ''}</button></div>`
  }).join('') : '<p class="empty">還沒有朋友。把你的好友代碼傳給朋友，或輸入朋友的代碼。</p>';
}
$('fRefresh').onclick = () => loadFriends();
$('fReq').onclick = async e => {
  const a = e.target.closest('[data-acc]'), r = e.target.closest('[data-rej]'); if (!a && !r) return;
  const { error } = await sb.rpc('respond_friend_request', { p_id: +(a || r).dataset[a ? 'acc' : 'rej'], p_accept: !!a });
  dk.toast(error ? '操作失敗，請再試一次' : a ? '已成為朋友' : '已拒絕'); loadFriends();
};
$('fSend').onclick = async () => {
  const code = $('fCode').value.trim().toUpperCase(); if (code.length !== 6) { $('fCode').focus(); return }
  const { data, error } = await sb.rpc('send_friend_request', { p_code: code });
  const msg = error ? '送出失敗，請再試一次' : { sent: '邀請已送出，等對方接受', accepted: '你們已經是朋友了', already: '已經邀請過了', self: '這是你自己的代碼', not_found: '找不到這個代碼' }[data] || '已送出';
  dk.toast(msg); if (!error && data !== 'not_found') $('fCode').value = ''; loadFriends();
};
$('copyCode').onclick = async () => { try { await navigator.clipboard.writeText(me.friend_code); dk.toast('已複製代碼') } catch (e) { dk.toast('代碼是 ' + me.friend_code) } };
$('shareSeg').onclick = async e => {
  const b = e.target.closest('button'); if (!b) return;
  const { error } = await sb.from('profiles').update({ share_level: b.dataset.v }).eq('id', user.id);
  if (error) { dk.toast('設定失敗，請再試一次'); return }
  me.share_level = b.dataset.v; seg('shareSeg', me.share_level); dk.toast('已更新分享設定');
};
$('logout').onclick = async () => { if (rt) { sb.removeChannel(rt); rt = null } $('fBadge').classList.add('hide'); setBadge(0); await dropSub(); await sb.auth.signOut(); user = null; me = null; viewState(); dk.toast('已登出，手機上的紀錄仍會保留') };

// 朋友的一天
let fd = { id: null, day: null };
$('fList').onclick = e => { const c = e.target.closest('[data-chat]'); if (c) { openChat(c.dataset.chat, c.dataset.nick); return } const b = e.target.closest('[data-f]'); if (!b) return; fd = { id: b.dataset.f, day: dk.key(new Date()) }; $('fSheet').classList.add('show'); loadDay() };
$('fdX').onclick = () => $('fSheet').classList.remove('show');
$('fSheet').onclick = e => { if (e.target.id === 'fSheet') $('fSheet').classList.remove('show') };
const shift = n => { const [y, m, d] = fd.day.split('-').map(Number), t = new Date(y, m - 1, d + n); if (dk.key(t) <= dk.key(new Date())) { fd.day = dk.key(t); loadDay() } };
$('fdPrev').onclick = () => shift(-1); $('fdNext').onclick = () => shift(1);
async function loadDay() {
  const [y, m, d] = fd.day.split('-').map(Number), t = dk.key(new Date());
  $('fdDay').textContent = fd.day === t ? '今天' : `${m}/${d}`; $('fdNext').style.opacity = fd.day >= t ? .35 : 1;
  $('fdBody').innerHTML = '<div class="spin"><i></i><span>讀取中…</span></div>';
  const { data, error } = await sb.rpc('friend_day', { p_fid: fd.id, p_day: fd.day });
  if (error) { $('fdBody').innerHTML = '<p class="err">讀取失敗，請再試一次。</p>'; return }
  $('fdName').textContent = (data.nickname || '朋友') + ' 的飲食';
  const g = (data.goal || 0) + (data.ex_kcal || 0);
  $('fdKcal').textContent = fmt(data.kcal); $('fdGoal').textContent = g ? `/ ${fmt(g)} 大卡` : '大卡';
  if (data.share === 'kcal') { $('fdBody').innerHTML = `<p class="note" style="font-size:15px">對方設定只分享熱量。${data.ex_kcal ? '今天運動消耗 ' + fmt(data.ex_kcal) + ' 大卡。' : ''}</p>`; return }
  const items = data.items || [], paths = [...new Set(items.map(x => x.photo).filter(Boolean))], urls = {};
  if (paths.length) { const { data: su } = await sb.storage.from('meal-photos').createSignedUrls(paths, 3600); for (const u of su || []) if (u.signedUrl) urls[u.path] = u.signedUrl }
  let html = Object.entries(MEALS).map(([k, n]) => {
    const its = items.filter(x => x.meal === k); if (!its.length) return '';
    const ph = [...new Set(its.map(x => x.photo).filter(p => p && urls[p]))];
    return `<div class="card meal"><h3>${n}<span class="num">${fmt(its.reduce((a, x) => a + (x.kcal || 0), 0))} 大卡</span></h3>${ph.length ? `<div class="photos">${ph.map(p => `<img src="${esc(urls[p])}" alt="${n}的照片" loading="lazy">`).join('')}</div>` : ''}${its.map(x => `<div class="item"><span class="n">${esc(x.name)}</span><span class="k num">${fmt(x.kcal)}</span></div>`).join('')}</div>`;
  }).join('');
  const ex = data.ex || [];
  if (ex.length) html += `<div class="card meal"><h3>運動<span class="num">+${fmt(data.ex_kcal)} 大卡</span></h3>${ex.map(v => `<div class="item"><span class="n">${esc(v.name)} · ${esc(v.min)} 分鐘</span><span class="k num">+${fmt(v.kcal)}</span></div>`).join('')}</div>`;
  $('fdBody').innerHTML = html || '<p class="empty" style="margin-top:14px">這天還沒有紀錄</p>';
}

// ===== 聊天室 =====
let unread = {}, chat = null, chatPoll = null, rt = null;
async function loadUnread() {
  if (!user) return;
  const { data, error } = await sb.rpc('unread_counts');
  if (error) return;
  unread = {}; for (const r of data || []) unread[r.fid] = r.n;
  const tot = Object.values(unread).reduce((a, b) => a + b, 0), b = $('fBadge');
  b.textContent = tot > 99 ? '99+' : tot; b.classList.toggle('hide', !tot); setBadge(tot);
}
const tfmt = d => { const t = new Date(d), n = new Date(); return (t.toDateString() === n.toDateString() ? '' : `${t.getMonth() + 1}/${t.getDate()} `) + `${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` };
function drawChat(stick) {
  const L = $('chList'), atBottom = L.scrollHeight - L.scrollTop - L.clientHeight < 60;
  let last = 0;
  L.innerHTML = chat.msgs.length ? chat.msgs.map(m => { const t = new Date(m.created_at).getTime(), head = t - last > 10 * 60000 ? `<div class="bt">${tfmt(m.created_at)}</div>` : ''; last = t; return head + `<div class="bub ${m.sender === user.id ? 'me' : 'them'}">${esc(m.body)}</div>` }).join('') : '<p class="empty" style="align-self:center">還沒有訊息，打個招呼吧</p>';
  if (stick || atBottom) L.scrollTop = L.scrollHeight;
}
async function loadChat(first) {
  if (!chat) return;
  const f = chat.fid, { data, error } = await sb.from('messages').select('id,sender,recipient,body,created_at')
    .or(`and(sender.eq.${user.id},recipient.eq.${f}),and(sender.eq.${f},recipient.eq.${user.id})`).order('created_at', { ascending: false }).limit(200);
  if (error || !chat || chat.fid !== f) { if (error && first) $('chList').innerHTML = '<p class="err">讀取訊息失敗。如果是第一次使用，請確認已在 Supabase 執行聊天室的設定。</p>'; return }
  const msgs = (data || []).reverse(), changed = msgs.length !== chat.msgs.length || (msgs.length && msgs[msgs.length - 1].id !== chat.msgs[chat.msgs.length - 1]?.id);
  chat.msgs = msgs; if (changed || first) drawChat(first);
  if (msgs.some(m => m.recipient === user.id)) { await sb.rpc('mark_read', { p_friend: f }); if (unread[f]) { delete unread[f]; loadUnread() } }
}
function openChat(fid, nick) {
  chat = { fid, msgs: [] }; $('chName').textContent = nick; $('chList').innerHTML = '<div class="spin"><i></i><span>讀取中…</span></div>';
  $('chSheet').classList.add('show'); loadChat(true);
  clearInterval(chatPoll); chatPoll = setInterval(() => { if (document.visibilityState === 'visible') loadChat(false) }, 4000);
}
function closeChat() { chat = null; clearInterval(chatPoll); $('chSheet').classList.remove('show'); if (!$('v-friends').classList.contains('hide')) loadFriends() }
$('chX').onclick = closeChat;
$('chSheet').onclick = e => { if (e.target.id === 'chSheet') closeChat() };
$('fdChat').onclick = () => { const n = $('fdName').textContent.replace(/ 的飲食$/, ''); $('fSheet').classList.remove('show'); openChat(fd.id, n) };
$('chForm').onsubmit = async e => {
  e.preventDefault(); const body = $('chIn').value.trim(); if (!body || !chat) return;
  $('chIn').value = ''; const tmp = { id: 'tmp' + Date.now(), sender: user.id, recipient: chat.fid, body, created_at: new Date().toISOString() };
  chat.msgs.push(tmp); drawChat(true);
  const { error } = await sb.from('messages').insert({ sender: user.id, recipient: chat.fid, body });
  if (error) { chat.msgs = chat.msgs.filter(m => m !== tmp); drawChat(true); $('chIn').value = body; dk.toast(/row-level|policy/i.test(error.message || '') ? '你們還不是朋友，無法傳訊息' : '傳送失敗，請再試一次'); return }
  loadChat(false);
};
function startRealtime() {
  try {
    if (rt) sb.removeChannel(rt);
    rt = sb.channel('dm-' + user.id).on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `recipient=eq.${user.id}` }, p => {
      const m = p.new; if (!m) return;
      if (chat && chat.fid === m.sender) loadChat(false);
      else { unread[m.sender] = (unread[m.sender] || 0) + 1; loadUnread(); dk.toast('收到新訊息'); if (!$('v-friends').classList.contains('hide')) loadFriends() }
    }).subscribe();
  } catch (e) { }
}


// ===== 推播通知（像 LINE 一樣跳通知）=====
const FN = cfg.url + '/functions/v1/push';
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
const pushOK = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
let pendingChat = null;
try { const q = new URLSearchParams(location.search).get('chat'); if (q) { pendingChat = q; history.replaceState(null, '', location.pathname) } } catch (e) { }
function b64u(s) { const b = atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, ch => ch.charCodeAt(0)) }
async function currentSub() { if (!pushOK) return null; const r = await navigator.serviceWorker.getRegistration(); return r ? r.pushManager.getSubscription() : null }
async function saveSub(s) { const j = s.toJSON(); const { error } = await sb.rpc('save_push_sub', { p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth }); if (error) throw Object.assign(new Error(error.message), { stage: 'save' }) }
async function pushView() {
  const btn = $('pushBtn'), note = $('pushNote'); if (!btn) return;
  btn.classList.remove('hide'); btn.disabled = false;
  if (!pushOK) {
    btn.classList.add('hide');
    note.textContent = isIOS && !standalone ? '要收到通知：先用 Safari 的「分享 → 加入主畫面」，之後從主畫面的圖示打開 App，再回來這裡按「開啟通知」（需要 iOS 16.4 以上）。' : isIOS ? '需要 iOS 16.4 以上才能收到通知，請先更新 iPhone 系統。' : '這個瀏覽器不支援通知。';
    return;
  }
  if (Notification.permission === 'denied') { btn.classList.add('hide'); note.textContent = '通知被關掉了。請到 iPhone「設定 → 通知 → 飲控」打開「允許通知」，再回來這裡。'; return }
  let s = null; try { s = Notification.permission === 'granted' ? await currentSub() : null } catch (e) { }
  btn.textContent = s ? '關閉通知' : '開啟通知'; btn.dataset.on = s ? '1' : '';
  note.textContent = s ? '已開啟 ✓ 朋友傳訊息時會跳出通知。每支手機要各自開啟一次。' : '朋友傳訊息給你時，手機會像 LINE 一樣跳出通知。';
}
$('pushBtn').onclick = async () => {
  const btn = $('pushBtn'); if (btn.disabled) return;
  if (btn.dataset.on) {
    btn.disabled = true;
    try { const s = await currentSub(); if (s) { await sb.rpc('delete_push_sub', { p_endpoint: s.endpoint }); await s.unsubscribe() } dk.toast('已關閉通知') }
    catch (e) { dk.toast('關閉失敗，請再試一次') } finally { pushView() }
    return;
  }
  const ask = Notification.requestPermission(); // 一定要在按鈕當下就請求權限（iPhone 規定）
  btn.disabled = true;
  try {
    if (await ask !== 'granted') { dk.toast('沒有允許通知'); return }
    const reg = await navigator.serviceWorker.ready;
    let s = await reg.pushManager.getSubscription();
    if (!s) {
      let key = null;
      try { const r = await fetch(FN, { headers: { apikey: cfg.key } }); if (r.ok) key = (await r.json()).key } catch (e) { }
      if (!key) throw Object.assign(new Error('no key'), { stage: 'key' });
      s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u(key) });
    }
    await saveSub(s); dk.toast('已開啟通知');
  } catch (e) {
    console.warn('push', e);
    dk.toast(e.stage === 'key' ? '開啟失敗：雲端的推播程式（push）還沒設定好' : e.stage === 'save' ? '開啟失敗：請先在 Supabase 執行推播的 SQL 設定' : '開啟失敗，請再試一次');
  } finally { pushView() }
};
async function refreshSub() { try { if (pushOK && Notification.permission === 'granted') { const s = await currentSub(); if (s) await saveSub(s) } } catch (e) { } }
async function dropSub() { try { const s = await currentSub(); if (s) await sb.rpc('delete_push_sub', { p_endpoint: s.endpoint }) } catch (e) { } }
async function openChatFrom(fid) {
  if (!fid) return;
  if (!user) { pendingChat = fid; return }
  let nick = '朋友';
  try { const { data } = await sb.rpc('friends_overview', { p_day: dk.key(new Date()) }); const f = (data || []).find(x => x.fid === fid); if (f && f.nickname) nick = f.nickname } catch (e) { }
  openChat(fid, nick);
}
if (pushOK) navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.type === 'chat') openChatFrom(e.data.from) });
function setBadge(n) { try { if (navigator.setAppBadge) n ? navigator.setAppBadge(n) : navigator.clearAppBadge() } catch (e) { } }

// 登入／註冊
$('authSeg').onclick = e => { const b = e.target.closest('button'); if (!b) return; authMode = b.dataset.v; seg('authSeg', authMode); $('nickRow').classList.toggle('hide', authMode !== 'up'); $('aGo').textContent = authMode === 'up' ? '註冊並登入' : '登入'; $('aPw').autocomplete = authMode === 'up' ? 'new-password' : 'current-password' };
function authErr(e) {
  const m = (e && e.message) || '';
  if (/Invalid login/i.test(m)) return 'Email 或密碼不對。';
  if (/already registered|already exists/i.test(m)) return '這個 Email 已經註冊過，請改用「登入」。';
  if (/Password should be/i.test(m)) return '密碼至少要 6 個字。';
  if (/Email not confirmed/i.test(m)) return '這個帳號還沒完成 Email 驗證，請先到信箱點確認連結。';
  if (/rate limit/i.test(m)) return '嘗試太多次了，請稍後再試。';
  if (/valid email|invalid format/i.test(m)) return 'Email 格式不對。';
  return m || '發生錯誤，請再試一次。';
}
$('aGo').onclick = async () => {
  const email = $('aEmail').value.trim(), password = $('aPw').value, nick = $('aNick').value.trim();
  $('aErr').classList.add('hide');
  if (!email || password.length < 6 || (authMode === 'up' && !nick)) { $('aErr').textContent = authMode === 'up' && !nick ? '請填暱稱。' : '請填 Email 和至少 6 個字的密碼。'; $('aErr').classList.remove('hide'); return }
  $('aGo').disabled = true;
  try {
    const r = authMode === 'up' ? await sb.auth.signUp({ email, password }) : await sb.auth.signInWithPassword({ email, password });
    if (r.error) throw r.error;
    if (!r.data.session) { $('aErr').textContent = '註冊成功，請先到信箱點確認連結，再回來登入。'; $('aErr').classList.remove('hide'); return }
    await afterLogin(r.data.session.user, authMode === 'up' ? nick : null);
    $('aPw').value = ''; dk.toast(authMode === 'up' ? '註冊成功' : '登入成功');
  } catch (e) { $('aErr').textContent = authErr(e); $('aErr').classList.remove('hide') }
  finally { $('aGo').disabled = false }
};
async function afterLogin(u, nick) {
  user = u;
  const { data, error } = await sb.rpc('ensure_profile', { p_nickname: nick });
  if (!error) me = data;
  try { await pull() } catch (e) { setSync('尚未同步，稍後自動重試'); schedule(30000) }
  window.dkSyncPhotos(); loadUnread(); startRealtime(); refreshSub();
  if (pendingChat) { const f = pendingChat; pendingChat = null; openChatFrom(f) }
  if (!$('v-friends').classList.contains('hide')) window.dkFriends();
}

if (enabled) {
  try {
    const { createClient } = await import('./supabase.js');
    sb = createClient(cfg.url, cfg.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
    const { data } = await sb.auth.getSession();
    if (data.session) afterLogin(data.session.user, null);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && user) { loadUnread(); pull().then(() => window.dkSyncPhotos()).catch(() => { }) } });
    addEventListener('online', () => schedule(100));
  } catch (e) { console.warn('cloud init failed', e) }
}
viewState();
