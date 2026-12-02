/* Minimalny service worker (szkielet): cache powłoki aplikacji, network-first dla nawigacji i statyki.
   Właściwa strategia offline (IndexedDB, paczki książek) — w kolejnych etapach.
   ZASADA: API (`/v1/*`) przy wspólnym originie NIGDY nie przechodzi przez ten SW — ani cache, ani fallback.
   Dane trzyma IndexedDB; odpowiedź API zawsze z sieci, a przy braku sieci zwykły błąd fetch (nigdy HTML powłoki). */
const CACHE = 'eg-shell-v2';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon.svg'];

/** Ścieżki API na tym samym originie, których SW nie dotyka. */
function isApi(url) {
  return url.pathname === '/v1' || url.pathname.startsWith('/v1/');
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (isApi(url)) return; // bez respondWith: przeglądarka robi zwykłe żądanie sieciowe, bez cache SW
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() =>
        caches
          .match(req)
          // powłoka (HTML) jako zapas tylko dla nawigacji; pozostałe żądania dostają zwykły błąd
          .then((hit) => hit || (req.mode === 'navigate' ? caches.match('/') : undefined))
          .then((hit) => hit || Response.error()),
      ),
  );
});
