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
let dayts = LS.get('dk.dayts', {}), privts = LS.get('dk.privts', 0), queue = LS.get('dk.syncq', { days: [], priv: false });
let snap = {};
const snapOf = d => JSON.stringify([(dk.state().LOG[d] || []), (dk.state().EXL[d] || [])]);
function takeSnap() { const { LOG, EXL } = dk.state(); snap = {}; for (const d of new Set([...Object.keys(LOG), ...Object.keys(EXL)])) snap[d] = snapOf(d) }
takeSnap();

function setSync(t) { const e = $('syncState'); if (e) e.textContent = t }
function saveQ() { LS.set('dk.syncq', queue); LS.set('dk.dayts', dayts); LS.set('dk.privts', privts) }

// 本機資料一有變動就記下來，登入時上傳
window.dkOnSet = k => {
  if (k === 'log' || k === 'ex') {
    const { LOG, EXL } = dk.state();
    for (const d of new Set([...Object.keys(LOG), ...Object.keys(EXL), ...Object.keys(snap)])) {
      const s = snapOf(d);
      if (s !== snap[d]) { snap[d] = s; dayts[d] = Date.now(); if (!queue.days.includes(d)) queue.days.push(d) }
    }
  } else if (k === 'profile' || k === 'weights') {
    privts = Date.now(); queue.priv = true;
    const t = dk.key(new Date()); if (!queue.days.includes(t)) queue.days.push(t);
  } else return;
  saveQ(); schedule();
};

let flushT = null, flushing = false;
function schedule(ms = 800) { if (!user) return; clearTimeout(flushT); flushT = setTimeout(flush, ms) }
function dayRow(d) {
  const { LOG, EXL } = dk.state(), items = LOG[d] || [], ex = EXL[d] || [];
  return { user_id: user.id, day: d, items, ex, goal: Math.round(dk.goal()), kcal: items.reduce((a, x) => a + (x.kcal || 0), 0), ex_kcal: ex.reduce((a, x) => a + (x.kcal || 0), 0), updated_at: dayts[d] || Date.now() };
}
async function flush() {
  if (!user || flushing) return; flushing = true;
  try {
    if (queue.days.length) {
      const ds = [...queue.days];
      for (let i = 0; i < ds.length; i += 200) {
        const { error } = await sb.from('days').upsert(ds.slice(i, i + 200).map(dayRow));
        if (error) throw error;
      }
      queue.days = queue.days.filter(d => !ds.includes(d));
    }
    if (queue.priv) {
      const { P, W } = dk.state();
      const { error } = await sb.from('private_state').upsert({ user_id: user.id, data: { profile: P, weights: W }, updated_at: privts || Date.now() });
      if (error) throw error;
      queue.priv = false;
    }
    saveQ(); setSync('已同步');
  } catch (e) { setSync('尚未同步，稍後自動重試'); clearTimeout(flushT); flushT = setTimeout(flush, 30000) }
  finally { flushing = false }
}

// 登入後：雲端較新的用雲端，手機較新或雲端沒有的就上傳
async function pull() {
  setSync('同步中…');
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('days').select('day,items,ex,updated_at').order('day').range(from, from + 999);
    if (error) throw error; rows.push(...data); if (data.length < 1000) break;
  }
  const { LOG, EXL } = dk.state(), patchL = {}, patchE = {}, remote = {};
  for (const r of rows) {
    remote[r.day] = 1;
    if ((r.updated_at || 0) > (dayts[r.day] || 0)) { patchL[r.day] = r.items || []; patchE[r.day] = r.ex || []; dayts[r.day] = r.updated_at }
    else if ((dayts[r.day] || 0) > (r.updated_at || 0) && !queue.days.includes(r.day)) queue.days.push(r.day);
  }
  for (const d of new Set([...Object.keys(LOG), ...Object.keys(EXL)])) {
    if (!remote[d] && ((LOG[d] || []).length || (EXL[d] || []).length) && !queue.days.includes(d)) { if (!dayts[d]) dayts[d] = Date.now(); queue.days.push(d) }
  }
  const o = {};
  if (Object.keys(patchL).length) { o.LOG = patchL; o.EXL = patchE }
  const { data: ps } = await sb.from('private_state').select('data,updated_at').maybeSingle();
  if (ps && ps.updated_at > privts && ps.data) { if (ps.data.profile) o.P = ps.data.profile; if (ps.data.weights) o.W = ps.data.weights; privts = ps.updated_at }
  else if (dk.state().P && (!ps || privts > (ps.updated_at || 0) || !privts)) { if (!privts) privts = Date.now(); queue.priv = true }
  if (Object.keys(o).length) { dk.apply(o); takeSnap() }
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
        dk.apply({ LOG: { [d]: cur.map(x => x.pid === pid ? { ...x, photo: path } : x) } }); window.dkOnSet('log');
      }
    }
  } catch (e) { console.warn('photo upload failed', e); setSync('照片尚未上傳，稍後自動重試'); setTimeout(() => window.dkSyncPhotos(), 60000) }
  finally { photoBusy = false }
};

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
  await loadFriends();
};
async function loadFriends() {
  const { data, error } = await sb.rpc('friends_overview', { p_day: dk.key(new Date()) });
  if (error) { $('fList').innerHTML = '<p class="err">讀取朋友失敗，請按「重新整理」再試。</p>'; return }
  const inc = data.filter(f => f.status === 'pending' && f.incoming), out = data.filter(f => f.status === 'pending' && !f.incoming), acc = data.filter(f => f.status === 'accepted');
  $('fReq').innerHTML = inc.length || out.length ? `<div class="card"><h3 style="margin:0">好友邀請</h3>${inc.map(f => `<div class="item"><span class="n">${esc(f.nickname || '未命名')} 想加你為朋友</span><div class="reqb"><button data-acc="${f.req_id}" style="background:var(--hot);color:#fff">接受</button><button data-rej="${f.req_id}" style="background:var(--line);color:var(--ink)">拒絕</button></div></div>`).join('')}${out.map(f => `<div class="item"><span class="n">已邀請 ${esc(f.nickname || '未命名')}</span><span class="note" style="margin:0">等待對方接受</span></div>`).join('')}</div>` : '';
  $('fList').innerHTML = acc.length ? acc.map(f => {
    const g = (f.goal || 0) + (f.ex_kcal || 0), w = g ? Math.min(f.kcal / g, 1) * 100 : 0;
    return `<button class="fr" data-f="${esc(f.fid)}"><b>${esc(f.nickname || '未命名')}</b><span class="v num">${fmt(f.kcal)}${g ? ' / ' + fmt(g) : ''} 大卡</span><span class="t"><i class="${g && f.kcal > g ? 'o' : ''}" style="width:${w}%"></i></span></button>`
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
$('logout').onclick = async () => { await sb.auth.signOut(); user = null; me = null; viewState(); dk.toast('已登出，手機上的紀錄仍會保留') };

// 朋友的一天
let fd = { id: null, day: null };
$('fList').onclick = e => { const b = e.target.closest('[data-f]'); if (!b) return; fd = { id: b.dataset.f, day: dk.key(new Date()) }; $('fSheet').classList.add('show'); loadDay() };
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
  window.dkSyncPhotos();
  if (!$('v-friends').classList.contains('hide')) window.dkFriends();
}

if (enabled) {
  try {
    const { createClient } = await import('./supabase.js');
    sb = createClient(cfg.url, cfg.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
    const { data } = await sb.auth.getSession();
    if (data.session) afterLogin(data.session.user, null);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && user) pull().then(() => window.dkSyncPhotos()).catch(() => { }) });
    addEventListener('online', () => schedule(100));
  } catch (e) { console.warn('cloud init failed', e) }
}
viewState();
