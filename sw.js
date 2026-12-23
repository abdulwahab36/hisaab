// Offline cache for the app shell. Bump VERSION after changing any file.
const VERSION = 'hisaab-v47';
const FILES = ['./', './index.html', './style.css?v=47', './config.js?v=47', './app.js?v=47', './manifest.json', './font.woff2?v=47', './icon.svg?v=47', './icon-192.png?v=47', './icon-512.png?v=47'];
const SHARE = 'hisaab-share'; // a shared bank message waits here until the app reads it, then it is deleted

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== SHARE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// A shared message is handled on the phone. It is never sent to the server.
async function takeShare(get) {
  const text = ['title', 'text', 'url'].map(k => get(k)).filter(Boolean).join(' ');
  const c = await caches.open(SHARE);
  await c.put('./msg', new Response(text));
  return Response.redirect('./index.html?shared=1', 303);
}
// Network first (so updates arrive), fall back to cache when offline.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (e.request.method === 'POST' && url.pathname.endsWith('/share')) { e.respondWith(e.request.formData().then(f => takeShare(k => f.get(k)))); return; }
  if (e.request.method !== 'GET') return;
  if (e.request.mode === 'navigate' && (url.searchParams.get('text') || url.searchParams.get('title'))) { e.respondWith(takeShare(k => url.searchParams.get(k))); return; }
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }).then(res => {
      if (res.ok && !(e.request.mode === 'navigate' && url.search)) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
  );
});
