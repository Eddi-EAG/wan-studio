/* =====================================================================
   Service worker — met en cache UNIQUEMENT les fichiers de l'application
   (shell) pour un démarrage instantané / hors-ligne.
   Les appels à l'API SpicyAPI et les médias distants ne sont jamais
   mis en cache (clé API, URLs signées, vidéos volumineuses).

   ⚠️ Incrémentez CACHE_VERSION à chaque déploiement pour forcer la mise à jour.
   ===================================================================== */
const CACHE_VERSION = 'wan-studio-v1';
const APP_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((c) => c.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // On ne touche qu'aux GET de notre propre origine (jamais l'API ni les médias).
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  // Stratégie « network-first » : on prend la dernière version si le réseau répond,
  // sinon on sert le cache (mode hors-ligne).
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html'))),
  );
});
