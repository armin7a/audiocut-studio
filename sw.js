/**
 * AudioCut Studio – Service Worker (Offline-Betrieb)
 *
 * Strategie „Netzwerk zuerst, Speicher als Ersatz“:
 * - Online: Dateien kommen frisch vom Server (Updates kommen sofort an) und
 *   werden dabei im Speicher aktualisiert.
 * - Offline oder Server antwortet nicht innerhalb von 4 s: Antwort aus dem Speicher.
 * Deine Lieder liegen ohnehin lokal (IndexedDB) und brauchen kein Netz.
 *
 * Bei neuen App-Dateien: unten in APP_FILES eintragen.
 */
const CACHE = 'audiocut-app-v1';
const TIMEOUT_MS = 4000;

const APP_FILES = [
  './',
  './index.html',
  './player.html',
  './effects.js',
  './library.js',
  './covers.js',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // Frisch vom Server holen, nicht aus dem HTTP-Zwischenspeicher
    await cache.addAll(APP_FILES.map(url => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('audiocut-app-') && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
  });
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Nur eigene Dateien; blob:, data: und fremde Server nicht anfassen
  if (url.origin !== self.location.origin) return;
  if (req.headers.has('range')) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const network = fetch(req).then(res => {
      if (res && res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
      return res;
    });
    try {
      return await withTimeout(network, TIMEOUT_MS);
    } catch (err) {
      // ?track=… usw. ignorieren, damit index.html auch mit Parametern gefunden wird
      const cached = await cache.match(req, { ignoreSearch: true })
        || (req.mode === 'navigate' && await cache.match('./player.html'));
      if (cached) {
        // Antwortet das Netz doch noch, landet die frische Version für das nächste Mal im Speicher
        event.waitUntil(network.catch(() => {}));
        return cached;
      }
      return network;   // nichts gespeichert: echten Netzwerkfehler weitergeben
    }
  })());
});
