const CACHE_NAME = 'plattenregal-shell-v12';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './js/main.js',
  './js/schema.js',
  './js/i18n/i18n.js',
  './js/i18n/de.js',
  './js/i18n/en.js',
  './js/i18n/boot.js',
  './js/storage/storage-interface.js',
  './js/storage/google-drive-adapter.js',
  './js/services/gemini-service.js',
  './js/services/cover-service.js',
  './js/services/export-service.js',
  './js/core/sorting-engine.js',
  './js/core/sync-decision.js',
  './js/core/drive-redirect.js',
  './js/ui/catalog-view.js',
  './js/ui/media-modal.js',
  './js/ui/shelf-editor.js',
  './js/ui/sort-manager.js',
  './js/ui/settings-modal.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('plattenregal-shell-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
