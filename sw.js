const CACHE_VERSION = 'fisi-organizer-v70';
const CDN_HOST = 'cdn.jsdelivr.net';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './assets/icon.svg',
  './assets/icon-maskable.svg',
  './js/app.js',
  './js/db.js',
  './js/date-utils.js',
  './js/gemini-api.js',
  './js/global-search.js',
  './js/grades-modal.js',
  './js/google-drive.js',
  './js/media-utils.js',
  './js/pdf-export.js',
  './js/school-schedule.js',
  './js/smart-calendar-series.js',
  './js/spreadsheet-engine.js',
  './js/ui.js',
  './js/views/dashboard.js',
  './js/views/berichtsheft.js',
  './js/views/unterlagen.js',
  './js/views/hausaufgaben.js',
  './js/views/excel.js',
  './js/views/fremdwoerter.js',
  './js/views/ki-chat.js',
  './js/views/trash.js',
  './js/views/settings.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) =>
        Promise.all(
          APP_SHELL_ASSETS.map((asset) =>
            fetch(new Request(asset, { cache: 'no-cache' })).then((response) => {
              if (response && response.ok) {
                return cache.put(asset, response);
              }
              return undefined;
            })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_VERSION)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);

  // jsPDF & SheetJS (xlsx) vom CDN nach erstem Abruf ebenfalls für Offline-Export/-Import cachen
  if (url.hostname === CDN_HOST && (url.pathname.includes('jspdf') || url.pathname.includes('xlsx'))) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response && response.ok) {
              const copy = response.clone();
              caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
            }
            return response;
          })
      )
    );
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }

  // Navigation requests: network first (bypassing stale HTTP disk cache) with cache fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request.url, { cache: 'no-cache' })
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Static app assets: network-first (revalidating against HTTP cache) with offline cache fallback
  event.respondWith(
    fetch(request, { cache: 'no-cache' })
      .then((networkResponse) => {
        if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
          const copy = networkResponse.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
        }
        return networkResponse;
      })
      .catch(() => caches.match(request))
  );
});
