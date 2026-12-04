import type { Config } from './env';
import { GitHubError, headers, type Fetcher } from './github';

/**
 * Audio Kokoro (kontrakt 04.12.2026):
 *  - plik części: GitHub Release `audio-g<num>`, asset `b<NNN>.mp3` (MP3 CBR 32 kbps mono 24 kHz),
 *  - metadane: gałąź `books`, `books/<num>/audio/<NNN>.json` (czytane przez getFile, jak batche).
 *
 * Bajty assetu (https://docs.github.com/rest/releases/assets#get-a-release-asset):
 *   GET /repos/{o}/{r}/releases/assets/{id}, Accept: application/octet-stream -> 302 na podpisany adres
 *   release-assets.githubusercontent.com (ważny ~30 min). Token: Contents: read (fine-grained PAT) — działa
 *   dla repo prywatnego i publicznego. Przekierowanie obsługujemy ręcznie (redirect: 'manual'), żeby nagłówek
 *   Authorization nigdy nie poszedł do CDN, a podpisany adres zapamiętujemy na AUDIO_URL_CACHE_SECONDS.
 *   CDN obsługuje Range (sprawdzone curl-em 04.12.2026: 206 + Content-Range, koniec poza plikiem przycinany,
 *   początek poza plikiem -> 416). Gdy CDN zwróci 200 (cały plik) — bierzemy cały asset do pamięci izolatu.
 *
 * Cache API (caches.default) NIE działa na *.workers.dev bez własnej domeny (Worker działa na workers.dev),
 * więc bajty trzymamy w pamięci izolatu (LRU z limitem AUDIO_MEM_CACHE_MB), binarnie (Uint8Array), nie jako tekst.
 */

export interface AudioSentence {
  sid: string;
  b0: number;
  b1: number;
  dur: number;
  words: [number, number, number][] | null;
}

export interface AudioMeta {
  v: 1;
  book: string;
  n: number;
  voice: string;
  format: 'mp3';
  bitrate: number;
  sample_rate: number;
  bytes: number;
  asset: string;
  release: string;
  sentences: AudioSentence[];
  created: string;
  /** szybki start: tylko kilka zdań od miejsca czytelnika; pełne metadane (bez pola) podmieniają je po scaleniu */
  partial?: boolean;
  [k: string]: unknown;
}

export const AUDIO_STATUSES = ['pending', 'processing', 'ready', 'failed'] as const;

export function audioPath(num: string, n: number): string {
  return `books/${num}/audio/${String(n).padStart(3, '0')}.json`;
}
export function releaseTag(num: string): string {
  return `audio-g${num}`;
}
export function assetName(n: number): string {
  return `b${String(n).padStart(3, '0')}.mp3`;
}

/** Minimalna kontrola kształtu metadanych (to, od czego zależy serwowanie bajtów). null = poprawne. */
export function metaProblem(m: unknown, num: string, n: number): string | null {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return 'not_object';
  const x = m as Record<string, unknown>;
  if (x.v !== 1) return 'version';
  if (x.n !== undefined && x.n !== n) return 'n';
  if (x.format !== undefined && x.format !== 'mp3') return 'format';
  if (x.release !== releaseTag(num)) return 'release';
  if (typeof x.asset !== 'string' || !/^b\d{3}\.mp3$/.test(x.asset)) return 'asset';
  if (!Number.isInteger(x.bytes) || (x.bytes as number) <= 0) return 'bytes';
  if (!Array.isArray(x.sentences)) return 'sentences';
  return null;
}

// ---------------- release -> asset ----------------

export interface AssetInfo {
  id: number;
  name: string;
  size: number;
  updated_at?: string;
}

interface ReleaseEntry {
  assets: Map<string, AssetInfo>;
  fetchedAt: number;
}

const releases = new Map<string, ReleaseEntry>();
/** asset id -> podpisany adres CDN z przekierowania */
const signed = new Map<number, { url: string; at: number }>();

/** Bajty w pamięci izolatu: klucz `etag|from|to` albo `etag|*` (cały asset). LRU po łącznym rozmiarze. */
const bytesCache = new Map<string, Uint8Array>();
let bytesCached = 0;

export function clearAudioCache(): void {
  releases.clear();
  signed.clear();
  bytesCache.clear();
  bytesCached = 0;
}

function memGet(k: string): Uint8Array | undefined {
  const v = bytesCache.get(k);
  if (v) {
    bytesCache.delete(k);
    bytesCache.set(k, v);
  }
  return v;
}
function memPut(k: string, v: Uint8Array, limit: number): void {
  if (v.byteLength > limit) return;
  const old = bytesCache.get(k);
  if (old) {
    bytesCache.delete(k);
    bytesCached -= old.byteLength;
  }
  bytesCache.set(k, v);
  bytesCached += v.byteLength;
  while (bytesCached > limit) {
    const first = bytesCache.keys().next().value!;
    bytesCached -= bytesCache.get(first)!.byteLength;
    bytesCache.delete(first);
  }
}

async function cancel(r: Response): Promise<void> {
  await r.body?.cancel().catch(() => undefined);
}

/** Lista assetów release po tagu (draft nie jest widoczny przez /releases/tags — pipeline publikuje release). */
export async function findAsset(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
  tag: string,
  name: string,
  maxAgeMs: number,
  now: number,
): Promise<AssetInfo | null> {
  const hit = releases.get(tag);
  if (hit && now - hit.fetchedAt < maxAgeMs) return hit.assets.get(name) ?? null;
  const h = headers(token, 'application/vnd.github+json');
  let res: Response;
  try {
    res = await doFetch(
      `${cfg.apiBase}/repos/${cfg.repo}/releases/tags/${encodeURIComponent(tag)}`,
      { headers: h },
    );
  } catch {
    throw new GitHubError('github_unreachable', null);
  }
  if (res.status === 404) {
    await cancel(res);
    releases.delete(tag);
    return null;
  }
  if (res.status !== 200) {
    await cancel(res);
    throw new GitHubError(`github_http_${res.status}`, res.status);
  }
  const j = (await res.json()) as { id?: number; assets?: AssetInfo[] };
  const assets = new Map<string, AssetInfo>();
  const add = (list: AssetInfo[] | undefined) => {
    for (const a of list ?? [])
      if (a && typeof a.name === 'string' && Number.isInteger(a.id))
        assets.set(a.name, { id: a.id, name: a.name, size: a.size, updated_at: a.updated_at });
  };
  add(j.assets);
  // obiekt release może nie zawierać wszystkich assetów — dociągamy listę stronami (100 na stronę)
  if (!assets.has(name) && (j.assets?.length ?? 0) >= 100 && Number.isInteger(j.id)) {
    for (let page = 1; page <= 10; page++) {
      const r = await doFetch(
        `${cfg.apiBase}/repos/${cfg.repo}/releases/${j.id}/assets?per_page=100&page=${page}`,
        { headers: h },
      ).catch(() => null);
      if (!r || r.status !== 200) {
        if (r) await cancel(r);
        break;
      }
      const list = (await r.json()) as AssetInfo[];
      add(list);
      if (list.length < 100 || assets.has(name)) break;
    }
  }
  releases.set(tag, { assets, fetchedAt: now });
  return assets.get(name) ?? null;
}

export function assetEtag(a: AssetInfo): string {
  return `"ga${a.id}-${a.size}"`;
}

/** Podpisany adres CDN assetu (302 z API GitHuba); zapamiętany na urlTtlMs. */
async function signedUrl(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
  a: AssetInfo,
  now: number,
  fresh: boolean,
): Promise<{ url: string } | { response: Response }> {
  const s = signed.get(a.id);
  if (!fresh && s && now - s.at < cfg.audioUrlCacheMs) return { url: s.url };
  let res: Response;
  try {
    res = await doFetch(`${cfg.apiBase}/repos/${cfg.repo}/releases/assets/${a.id}`, {
      headers: headers(token, 'application/octet-stream'),
      redirect: 'manual',
    });
  } catch {
    throw new GitHubError('github_unreachable', null);
  }
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    await cancel(res);
    if (!loc) throw new GitHubError('github_redirect_without_location', res.status);
    signed.set(a.id, { url: loc, at: now });
    return { url: loc };
  }
  if (res.status === 200) return { response: res }; // GitHub oddał bajty bez przekierowania
  await cancel(res);
  if (res.status === 404) throw new GitHubError('audio_asset_missing', 404);
  throw new GitHubError(`github_http_${res.status}`, res.status);
}

/** Pełny plik w odpowiedzi 200 — sprawdzenie długości, zapis do pamięci, wycinek. */
async function fromFull(
  res: Response,
  a: AssetInfo,
  etag: string,
  from: number,
  to: number,
  limit: number,
): Promise<Uint8Array> {
  const all = new Uint8Array(await res.arrayBuffer());
  if (all.byteLength !== a.size) throw new GitHubError('audio_size_mismatch', 200);
  memPut(`${etag}|*`, all, limit);
  return all.slice(from, to);
}

/**
 * Bajty [from, to) assetu. Kolejność: pamięć izolatu (kawałek albo cały plik) -> CDN z Range
 * (206) -> cały plik (200) zapamiętany w pamięci. Podpisany adres wygasły (403/404/410) -> jedno ponowienie przez API.
 */
export async function assetBytes(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
  a: AssetInfo,
  from: number,
  to: number,
  now: number,
): Promise<{ bytes: Uint8Array; source: 'memory' | 'range' | 'full' }> {
  const etag = assetEtag(a);
  if (to <= from) return { bytes: new Uint8Array(0), source: 'memory' };
  const part = memGet(`${etag}|${from}|${to}`);
  if (part) return { bytes: part, source: 'memory' };
  const whole = memGet(`${etag}|*`);
  if (whole) return { bytes: whole.slice(from, to), source: 'memory' };
  const limit = cfg.audioMemCacheBytes;

  for (let attempt = 0; attempt < 2; attempt++) {
    const s = await signedUrl(cfg, token, doFetch, a, now, attempt > 0);
    if ('response' in s) {
      const res = s.response;
      return { bytes: await fromFull(res, a, etag, from, to, limit), source: 'full' };
    }
    let res: Response;
    try {
      // bez Authorization: podpis jest w adresie; Range w bajtach włącznie
      res = await doFetch(s.url, { headers: { range: `bytes=${from}-${to - 1}` } });
    } catch {
      throw new GitHubError('audio_cdn_unreachable', null);
    }
    if (res.status === 206) {
      const cr = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(res.headers.get('content-range') ?? '');
      const buf = new Uint8Array(await res.arrayBuffer());
      if (
        !cr ||
        Number(cr[1]) !== from ||
        Number(cr[2]) !== to - 1 ||
        (cr[3] !== '*' && Number(cr[3]) !== a.size) ||
        buf.byteLength !== to - from
      ) {
        throw new GitHubError('audio_bad_range_response', 206);
      }
      memPut(`${etag}|${from}|${to}`, buf, limit);
      return { bytes: buf, source: 'range' };
    }
    if (res.status === 200) {
      return { bytes: await fromFull(res, a, etag, from, to, limit), source: 'full' };
    }
    await cancel(res);
    signed.delete(a.id);
    if ((res.status === 403 || res.status === 404 || res.status === 410) && attempt === 0) continue;
    throw new GitHubError(`audio_cdn_http_${res.status}`, res.status);
  }
  throw new GitHubError('audio_cdn_failed', null);
}

/** base64 dla Uint8Array (btoa na kawałkach, bez przepełnienia stosu). */
export function toBase64(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
