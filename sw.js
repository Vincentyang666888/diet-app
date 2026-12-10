const C='dk-v25',F=['./','./index.html','./anthropic-sdk.js','./cloud.js','./config.js','./supabase.js','./manifest.webmanifest','./icon-180.png','./icon-192.png','./icon-512.png'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(F)));self.skipWaiting()});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C).map(x=>caches.delete(x)))));self.clients.claim()});
self.addEventListener('fetch',e=>{if(e.request.method!=='GET')return;const u=new URL(e.request.url),same=u.origin===location.origin;e.respondWith(fetch(same?new Request(e.request,{cache:'no-cache'}):e.request).then(r=>{const cp=r.clone();caches.open(C).then(c=>c.put(e.request,cp));return r}).catch(()=>caches.match(e.request)))});
self.addEventListener('push',e=>{let d={};try{d=e.data.json()}catch(x){d={body:e.data?e.data.text():''}}
  const t=[self.registration.showNotification(d.title||'飲控',{body:d.body||'你有新訊息',icon:'icon-192.png',badge:'icon-192.png',data:{from:d.from||null}})];
  if(d.badge&&self.navigator.setAppBadge)t.push(self.navigator.setAppBadge(d.badge).catch(()=>{}));
  e.waitUntil(Promise.all(t))});
self.addEventListener('notificationclick',e=>{e.notification.close();const f=e.notification.data&&e.notification.data.from;
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{for(const c of cs){if(f)c.postMessage({type:'chat',from:f});return c.focus()}return self.clients.openWindow('./'+(f?'?chat='+encodeURIComponent(f):''))}))});
