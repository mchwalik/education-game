/** Pobieranie plików pomocniczych (słowniki misaki, głosy) z trwałym cache (Cache Storage, gdy dostępny). */
const CACHE_NAME = 'eg-tts-assets';

export async function cachedFetch(url: string): Promise<Response> {
  let cache: Cache | undefined;
  try {
    cache = await (globalThis as { caches?: CacheStorage }).caches?.open(CACHE_NAME);
    const hit = await cache?.match(url);
    if (hit) return hit;
  } catch {
    cache = undefined; // niebezpieczny kontekst (http po IP) – bez cache
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} dla ${url}`);
  if (cache) {
    try {
      await cache.put(url, res.clone());
    } catch {
      /* brak miejsca – ignorujemy */
    }
  }
  return res;
}

export async function fetchJson<T = unknown>(url: string): Promise<T> {
  return (await cachedFetch(url)).json() as Promise<T>;
}

export async function fetchBytes(url: string): Promise<ArrayBuffer> {
  return (await cachedFetch(url)).arrayBuffer();
}
