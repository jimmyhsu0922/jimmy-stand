const V = 'stand-v1';
const FILES = ["./", "app.css", "app.js", "title.js", "tuner.js", "chords.js", "chords.bin", "config.js", "manifest.webmanifest", "icon-192.png", "pdf/FoxitDingbats.pfb", "pdf/FoxitFixed.pfb", "pdf/FoxitFixedBold.pfb", "pdf/FoxitFixedBoldItalic.pfb", "pdf/FoxitFixedItalic.pfb", "pdf/FoxitSerif.pfb", "pdf/FoxitSerifBold.pfb", "pdf/FoxitSerifBoldItalic.pfb", "pdf/FoxitSerifItalic.pfb", "pdf/FoxitSymbol.pfb", "pdf/LiberationSans-Bold.ttf", "pdf/LiberationSans-BoldItalic.ttf", "pdf/LiberationSans-Italic.ttf", "pdf/LiberationSans-Regular.ttf", "pdf/jbig2.wasm", "pdf/jbig2_nowasm_fallback.js", "pdf/openjpeg.wasm", "pdf/openjpeg_nowasm_fallback.js", "pdf/pdf.min.js", "pdf/pdf.worker.min.js", "pdf/qcms_bg.wasm"];
const LIBS = ['fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net'];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(V).then(c => Promise.all(FILES.map(f => c.add(f).catch(() => {})))));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== V && k !== 'shared') await caches.delete(k);
    await self.clients.claim();
  })());
});

// 從別的 App「分享」過來的檔案，先暫存再交給主畫面
async function takeShare(req) {
  const home = new URL('./', self.registration.scope);
  try {
    const fd = await req.formData();
    const c = await caches.open('shared');
    for (const k of await c.keys()) await c.delete(k);
    let i = 0;
    for (const f of fd.getAll('files')) {
      if (!f || !f.size) continue;
      await c.put(new URL('shared-' + i++, home).href, new Response(f, { headers: {
        'content-type': f.type || 'application/octet-stream', 'x-name': encodeURIComponent(f.name || '') } }));
    }
    const text = fd.get('text') || '';
    if (!i && text) await c.put(new URL('shared-text', home).href, new Response(text, { headers: { 'x-name': encodeURIComponent(fd.get('title') || '') } }));
  } catch (err) {}
  return Response.redirect(home.href + '?shared=1', 303);
}

async function cacheFirst(req) {
  const c = await caches.open(V);
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') c.put(req, res.clone());
  return res;
}
async function networkFirst(req) {
  const c = await caches.open(V);
  const key = req.mode === 'navigate' ? new URL('./', self.registration.scope).href : req;
  const net = fetch(req).then(r => { if (r.ok) c.put(key, r.clone()); return r; });
  net.catch(() => {});
  const slow = new Promise(r => setTimeout(r, 3500));
  try {
    const first = await Promise.race([net, slow]);
    if (first) return first;
  } catch (err) {}
  return (await c.match(key)) || net;
}

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  const mine = u.origin === location.origin;
  if (e.request.method === 'POST' && mine && u.pathname.endsWith('/share')) return e.respondWith(takeShare(e.request));
  if (e.request.method !== 'GET') return;
  if (mine) return e.respondWith(u.pathname.includes('/pdf/') ? cacheFirst(e.request) : networkFirst(e.request));
  if (LIBS.includes(u.hostname)) e.respondWith(cacheFirst(e.request));
});
