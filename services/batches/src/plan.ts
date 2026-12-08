/**
 * Czysta logika reguły wyprzedzenia (kontrakt batchy, 03.12.2026):
 *   k = numer batcha zawierającego najdalej przeczytane zdanie (0 przed startem)
 *   -> batche 1…k+2 muszą być ready albo processing.
 * Bez sieci i bez stanu — łatwe do testowania.
 */

export type BatchStatus = 'ready' | 'processing' | 'pending';

export interface ManifestBatch {
  n: number;
  first_sid: string;
  last_sid: string;
  sentences?: number;
  chapters?: number[];
  status: BatchStatus | string;
  /** audio Kokoro (04.12.2026): pending | processing | ready | failed; brak = batch sprzed audio (traktowany jak pending) */
  audio?: string;
  audio_bytes?: number;
}

export interface BatchManifest {
  batches: ManifestBatch[];
  batches_total?: number;
}

/** Identyfikator zdania z pipeline'u: g<książka>:c<rozdział>:s<zdanie>, np. g45:c01:s0001. */
const SID_RE = /^g(\d{1,7}):c(\d{1,4}):s(\d{1,6})$/;

export interface ParsedSid {
  book: string;
  chapter: number;
  sentence: number;
}

export function parseSid(sid: unknown): ParsedSid | null {
  if (typeof sid !== 'string' || sid.length > 40) return null;
  const m = SID_RE.exec(sid);
  if (!m) return null;
  return { book: String(Number(m[1])), chapter: Number(m[2]), sentence: Number(m[3]) };
}

function key(p: ParsedSid): number {
  return p.chapter * 1_000_000 + p.sentence;
}

/** Sprawdza minimalny kształt manifestu batchy; zwraca listę posortowaną po n albo null. */
export function readBatches(manifest: unknown): ManifestBatch[] | null {
  if (!manifest || typeof manifest !== 'object') return null;
  const b = (manifest as { batches?: unknown }).batches;
  if (!Array.isArray(b) || b.length === 0) return null;
  const out: ManifestBatch[] = [];
  for (const x of b) {
    if (!x || typeof x !== 'object') return null;
    const r = x as ManifestBatch;
    if (!Number.isInteger(r.n) || r.n < 1) return null;
    if (!parseSid(r.first_sid) || !parseSid(r.last_sid)) return null;
    out.push(r);
  }
  out.sort((a, c) => a.n - c.n);
  return out;
}

/** Numer batcha zawierającego zdanie (0 = brak / przed startem). */
export function batchOf(batches: ManifestBatch[], sid: ParsedSid): number {
  const k = key(sid);
  for (const b of batches) {
    const lo = key(parseSid(b.first_sid)!);
    const hi = key(parseSid(b.last_sid)!);
    if (k >= lo && k <= hi) return b.n;
  }
  return 0;
}

export interface Plan {
  /** batch najdalej przeczytanego zdania */
  k: number;
  /** batche, które według reguły powinny już być ready/processing (1…k+lookahead) */
  window: number[];
  /** z okna: status pending w manifeście — kandydaci do uruchomienia */
  pending: number[];
  /** z okna: processing w manifeście */
  processing: number[];
}

export function plan(batches: ManifestBatch[], k: number, lookahead: number): Plan {
  const last = Math.min(k + lookahead, batches.length ? batches[batches.length - 1]!.n : 0);
  const window: number[] = [];
  const pending: number[] = [];
  const processing: number[] = [];
  for (const b of batches) {
    if (b.n < 1 || b.n > last) continue;
    window.push(b.n);
    if (b.status === 'pending') pending.push(b.n);
    else if (b.status === 'processing') processing.push(b.n);
  }
  return { k, window, pending, processing };
}

/** [3,4,5,8] -> ["3-5","8"] — jeden wpis = jedno uruchomienie workflow. */
export function toRanges(ns: number[]): string[] {
  const s = [...new Set(ns)].sort((a, b) => a - b);
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j]! + 1) j++;
    out.push(i === j ? String(s[i]) : `${s[i]}-${s[j]}`);
    i = j + 1;
  }
  return out;
}

export function expandRange(r: string): number[] {
  const m = /^(\d+)(?:-(\d+))?$/.exec(r);
  if (!m) return [];
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  const out: number[] = [];
  for (let i = a; i <= b; i++) out.push(i);
  return out;
}

/** Front gotowych batchy: najwyższe m, dla którego batche 1..m mają status ready (0 = batch 1 niegotowy). */
export function readyFront(batches: ManifestBatch[]): number {
  const ready = new Set(batches.filter((b) => b.status === 'ready').map((b) => b.n));
  let m = 0;
  while (ready.has(m + 1)) m++;
  return m;
}

/** Postęp przetwarzania (decyzja Marcina 03.12.2026): gotowe batche / wszystkie batche × 100, 1 miejsce po przecinku. */
export function progressPct(batches: ManifestBatch[]): number {
  if (!batches.length) return 0;
  const ready = batches.filter((b) => b.status === 'ready').length;
  return Math.round((ready / batches.length) * 1000) / 10;
}

/**
 * Kandydaci do uzupełnienia audio (audio.yml): batche gotowe tekstowo z okna max(1,k)…k+lookahead,
 * których audio nie jest ready ani processing (brak pola = pending). Okno zaczyna się od bieżącego batcha,
 * nie od 1 — przeczytanych batchy nie udźwiękawiamy. Kolejność: od najbliższego.
 */
export function audioCandidates(batches: ManifestBatch[], k: number, lookahead: number): number[] {
  const lo = Math.max(1, k);
  const hi = k + lookahead;
  return batches
    .filter(
      (b) =>
        b.n >= lo &&
        b.n <= hi &&
        b.status === 'ready' &&
        b.audio !== 'ready' &&
        b.audio !== 'processing',
    )
    .map((b) => b.n)
    .sort((a, b) => a - b);
}

/**
 * Okno tekstu po przeskoku (04.12.2026): czytelnik w batchu k za frontem gotowych batchy -> tylko batche k…k+lookahead
 * (bez dziur 1…k-1, czyli bez kaskady w głąb książki). Kolejność: od batcha czytelnika.
 */
export function planFrom(batches: ManifestBatch[], k: number, lookahead: number): Plan {
  const window: number[] = [];
  const pending: number[] = [];
  const processing: number[] = [];
  for (const b of batches) {
    if (b.n < k || b.n > k + lookahead) continue;
    window.push(b.n);
    if (b.status === 'pending') pending.push(b.n);
    else if (b.status === 'processing') processing.push(b.n);
  }
  return { k, window, pending, processing };
}

/**
 * „Przygotuj dalej” (07.12.2026): pierwsze `count` batchy, które nie są jeszcze ready (pending/processing), niezależnie od
 * pozycji czytelnika.
 */
export function planAhead(
  batches: ManifestBatch[],
  count: number,
): { window: number[]; pending: number[]; processing: number[] } {
  const window: number[] = [];
  const pending: number[] = [];
  const processing: number[] = [];
  for (const b of batches) {
    if (window.length >= count) break;
    if (b.status === 'ready') continue;
    window.push(b.n);
    if (b.status === 'pending') pending.push(b.n);
    else if (b.status === 'processing') processing.push(b.n);
  }
  return { window, pending, processing };
}

/**
 * Tryb „cała książka” (offline, 04.12.2026): pozostałe batche gotowe tekstowo bez audio ready/processing, POZA oknem
 * max(1,k)…k+lookahead (okno obsługuje audioCandidates z priorytetem). Kolejność od miejsca czytelnika: najpierw dalej
 * w przód (k+lookahead+1 … koniec), potem przeczytane wstecz (k-1 … 1).
 */
export function audioWholeBook(batches: ManifestBatch[], k: number, lookahead: number): number[] {
  const lo = Math.max(1, k);
  const hi = k + lookahead;
  const free = batches.filter(
    (b) => b.status === 'ready' && b.audio !== 'ready' && b.audio !== 'processing',
  );
  const ahead = free
    .filter((b) => b.n > hi)
    .map((b) => b.n)
    .sort((a, b) => a - b);
  const behind = free
    .filter((b) => b.n < lo)
    .map((b) => b.n)
    .sort((a, b) => b - a);
  return [...ahead, ...behind];
}
