const CACHE_NAME = 'pig-ui-shell-quad1';
const STATIC_ASSETS = [
  '/ui/styles.css?v=quad1', '/ui/app.js?v=quad1', '/ui/pet.css?v=mecha3', '/ui/pet.js?v=mecha3',
  '/ui/assets/mecha.png'
];
self.addEventListener('install', (ev) => {
  self.skipWaiting();
  ev.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(STATIC_ASSETS).catch(() => {})));
});
self.addEventListener('activate', (ev) => {
  ev.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith('pig-ui-shell-') && key !== CACHE_NAME).map(key => caches.delete(key))
  )).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (ev) => {
  const url = new URL(ev.request.url);
  if (ev.request.method !== 'GET' || url.pathname.startsWith('/v1/') || url.pathname === '/health') return;
  if (url.pathname.startsWith('/ui/assets/')) {
    ev.respondWith(caches.match(ev.request).then(hit => hit || fetch(ev.request).then(res => {
      const clone = res.clone();
      caches.open(CACHE_NAME).then(c => c.put(ev.request, clone));
      return res;
    })));
    return;
  }
  ev.respondWith(fetch(ev.request).then(res => {
    if (url.pathname.startsWith('/ui/')) {
      const clone = res.clone();
      caches.open(CACHE_NAME).then(c => c.put(ev.request, clone));
    }
    return res;
  }).catch(() => caches.match(ev.request)));
});
