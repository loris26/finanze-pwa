const CACHE_NAME = 'finanze-pwa-v13';
const ECHARTS_URL = 'https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js';
const STATIC_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './js/constants.js',
  './js/utils.js',
  './js/demo-data.js',
  './js/analytics.js',
  './js/api.js',
  './js/charts.js',
  './js/app.js',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(STATIC_ASSETS)
          .then(() => cache.add(new Request(ECHARTS_URL, { mode: 'cors' })).catch(() => {}))
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function isWhitelistedCdnAsset(url) {
  if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.indexOf('/echarts') !== -1) return true;
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') return true;
  return false;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Non mettere MAI in cache chiamate API verso Google Apps Script o altri host API dinamici
  if (
    url.hostname.includes('script.google') ||
    url.hostname.includes('script.googleusercontent') ||
    url.hostname.includes('generativelanguage.googleapis')
  ) {
    return;
  }

  // Asset locali (app shell HTML/JS/CSS): network-first con fallback a cache
  // per evitare di restare bloccati su versioni vecchie dopo un deploy su GitHub Pages
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp && resp.status === 200) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return resp;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // CDN statici whitelisted (ECharts, Google Fonts): stale-while-revalidate
  if (isWhitelistedCdnAsset(url)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const networkFetch = fetch(req)
          .then((resp) => {
            if (resp && (resp.status === 200 || resp.type === 'opaque')) {
              const copy = resp.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
            }
            return resp;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
  }
});
