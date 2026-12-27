/* PIG Mobile PWA Service Worker — caches ONLY /mobile static shell, never POST or API/auth responses. */
const CACHE_NAME = 'pig-mobile-shell-quad4';
const SHELL_URLS = [
  './',
  './styles.css?v=quad4',
  './markdown.js?v=quad4',
  './app.js?v=quad4',
  './mecha.png',
  './mocha.png',
  './pet-sprite-mecha.png',
  './pet-sprite-mocha.png',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

function isShellUrl(url) {
  return url.origin === self.location.origin && url.pathname.startsWith('/mobile');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(SHELL_URLS.map((u) => cache.add(u)))
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('pig-mobile-shell-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // Never touch POST/PUT/DELETE or any authenticated requests
  if (req.method !== 'GET' || req.headers.has('authorization')) return;

  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (!isShellUrl(url)) return; // never intercept or cache /v1/* or other API routes

  // Navigation: network-first so HTML updates arrive immediately, offline fallback to cached shell
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('./', copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match('./').then((cached) => cached || caches.match('/mobile/'))
        )
    );
    return;
  }

  // Static assets: cache-first with network fill (only cache ok basic responses)
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});
