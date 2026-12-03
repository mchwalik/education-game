/* Education game — service worker (powłoka offline). Właściciel: agent OFFLINE.
   Build podmienia VERSION i PRECACHE (scripts/sw-manifest.mjs). Treści batchy NIE cache'ujemy — trzyma je IndexedDB.
   Pakiet głosu wysokiej jakości (/voice/*, model z Hugging Face) NIE jest w precache — trzyma go cache `eg-tts-assets`. */
const VERSION = /*SW_VERSION*/'dev'/*END_SW_VERSION*/;
const PRECACHE = /*SW_PRECACHE*/[
  '/', '/index.html', '/eg-core.js',
  '/screens/biblioteka.html', '/screens/czytanie.html', '/screens/utrwalanie.html', '/screens/kolekcja.html', '/screens/info.html',
  '/privacy.html', '/offline-badge.js', '/katalog.json', '/polecane.json', '/manifest.webmanifest',
  '/icons/icon-192.png', '/icons/icon-512.png', '/icons/maskable-512.png'
]/*END_SW_PRECACHE*/;
const SHELL = 'eg-shell-' + VERSION;
const RUNTIME = 'eg-runtime-' + VERSION;
const CORE = ['/', '/index.html']; // brak któregoś z nich = instalacja nieudana; reszta „best effort”
// Cache głosu wysokiej jakości (src/voice.js, ~130 MB pobrane na żądanie) — nie należy do wersji powłoki, nie kasujemy go.
const KEEP_ALWAYS = ['eg-tts-assets'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    const results = await Promise.all(PRECACHE.map(async (u) => {
      try {
        const r = await fetch(new Request(u, { cache: 'reload' }));
        if (!r.ok) throw new Error(r.status);
        await cache.put(u, r);
        return true;
      } catch (e) { return !CORE.includes(u); }
    }));
    if (results.includes(false)) throw new Error('precache: brak plików rdzenia');
    // bez skipWaiting: nowa wersja czeka na decyzję użytkownika (komunikat „odśwież”)
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = [SHELL, RUNTIME, ...KEEP_ALWAYS];
    for (const k of await caches.keys()) if (k.startsWith('eg-') && !keep.includes(k)) await caches.delete(k);
    await self.clients.claim();
    // jeśli jest już otwarta strona z poprzedniej wersji, powiadom ją
    for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type: 'EG_SW_ACTIVATED', version: VERSION });
  })());
});

self.addEventListener('message', (event) => {
  const d = event.data || {};
  if (d.type === 'SKIP_WAITING') self.skipWaiting();
  else if (d.type === 'GET_VERSION' && event.source) event.source.postMessage({ type: 'EG_SW_VERSION', version: VERSION });
});


async function networkFirst(req, cacheName, fallbackKeys) {
  const cache = await caches.open(cacheName);
  try {
    const r = await fetch(req);
    if (r && r.ok) cache.put(req, r.clone());
    return r;
  } catch (e) {
    const hit = (await cache.match(req)) || (await caches.match(req, { ignoreSearch: true }));
    if (hit) return hit;
    for (const k of fallbackKeys || []) { const f = await caches.match(k); if (f) return f; }
    throw e;
  }
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  const net = fetch(req).then((r) => { if (r && r.ok) cache.put(req, r.clone()); return r; }).catch(() => null);
  if (hit) { net.catch(() => {}); return hit; }
  const r = await net;
  return r || new Response(JSON.stringify({ error: { code: 'offline', message: 'Brak połączenia' } }),
    { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // POST itd. — bez cache, prosto do sieci
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  const p = url.pathname;

  if (p.startsWith('/p/v1/')) {
    if (/^\/p\/v1\/books\/[^/]+\/batches\//.test(p)) return; // batche: tylko IndexedDB, SW nie dubluje
    if (p === '/p/v1/catalog') return event.respondWith(staleWhileRevalidate(req, RUNTIME));
    if (/^\/p\/v1\/books\/[^/]+\/manifest$/.test(p)) return event.respondWith(networkFirst(req, RUNTIME));
    return; // health, limits, search, progress — zawsze sieć
  }
  if (p.startsWith('/v1/') || p.startsWith('/mcp')) return;
  if (p.startsWith('/voice/')) return; // pakiet głosu: pobiera go voice.js do własnego cache — SW go nie dubluje

  if (req.mode === 'navigate') {
    return event.respondWith(networkFirst(req, SHELL, ['/index.html', '/']));
  }
  // zasoby statyczne: z precache, w tle odświeżane (cache wersjonowany)
  event.respondWith((async () => {
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try { const r = await fetch(req); if (r.ok) (await caches.open(SHELL)).put(req, r.clone()); return r; }
    catch (e) { return new Response('', { status: 503 }); }
  })());
});
