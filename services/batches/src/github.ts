import type { Config } from './env';

/**
 * GitHub REST:
 *  - odczyt pliku z gałęzi wyników: GET /repos/{o}/{r}/contents/{path}?ref=<books>, Accept: application/vnd.github.raw+json
 *    (pliki 1–100 MB tylko w trybie raw; https://docs.github.com/rest/repos/contents). Token: Contents: read.
 *  - uruchomienie: POST /repos/{o}/{r}/actions/workflows/{plik}/dispatches {ref, inputs}
 *    (https://docs.github.com/rest/actions/workflows#create-a-workflow-dispatch-event). Token: Actions: write.
 *    Dokumentacja podaje odpowiedź 200 z workflow_run_id; starsze opisy — 204. Oba kody traktujemy jako sukces.
 *    repository_dispatch NIE jest używany: wymaga Contents: write
 *    (https://docs.github.com/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).
 */

export type Fetcher = typeof fetch;

interface CacheEntry {
  body: string;
  etag: string | null;
  fetchedAt: number;
}

/** Pamięć podręczna w pamięci izolatu (Cache API nie działa na *.workers.dev bez własnej domeny). */
const cache = new Map<string, CacheEntry>();
const MAX_ENTRIES = 20; // batche (~0,7 MB) + metadane audio (~0,1 MB)

export function clearCache(): void {
  cache.clear();
}

export function invalidate(path: string): void {
  for (const k of cache.keys()) if (k.endsWith('|' + path)) cache.delete(k);
}

export function headers(token: string, accept: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept,
    'x-github-api-version': '2022-11-28',
    'user-agent': 'eg-batches-worker',
  };
}

export class GitHubError extends Error {
  constructor(
    public code: string,
    public status: number | null,
  ) {
    super(code);
  }
}

export interface FileResult {
  body: string;
  etag: string | null;
  cached: boolean;
}

export async function getFile(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
  path: string,
  maxAgeMs: number,
  now: number,
): Promise<FileResult | null> {
  const ck = `${cfg.repo}|${cfg.booksRef}|${path}`;
  const hit = cache.get(ck);
  if (hit && now - hit.fetchedAt < maxAgeMs)
    return { body: hit.body, etag: hit.etag, cached: true };
  const url = `${cfg.apiBase}/repos/${cfg.repo}/contents/${path}?ref=${encodeURIComponent(cfg.booksRef)}`;
  const h = headers(token, 'application/vnd.github.raw+json');
  // Zapytanie warunkowe: 304 nie zużywa limitu GitHuba (dokumentacja „conditional requests”).
  if (hit?.etag) h['if-none-match'] = hit.etag;
  let res: Response;
  try {
    res = await doFetch(url, { headers: h });
  } catch {
    throw new GitHubError('github_unreachable', null);
  }
  if (res.status === 304 && hit) {
    await res.body?.cancel().catch(() => undefined);
    hit.fetchedAt = now;
    return { body: hit.body, etag: hit.etag, cached: true };
  }
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new GitHubError(`github_http_${res.status}`, res.status);
  }
  const body = await res.text();
  const etag = res.headers.get('etag');
  cache.delete(ck);
  cache.set(ck, { body, etag, fetchedAt: now });
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  return { body, etag, cached: false };
}

export interface DispatchResult {
  ok: boolean;
  status: number | null;
  runId: string | null;
  error?: string;
}

export async function dispatchBatches(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
  bookNum: string,
  range: string,
  audio?: boolean,
  fromSid?: string,
): Promise<DispatchResult> {
  // Wejścia book.yml: book_id i batches (kontrakt) oraz mock jawnie (w formularzu domyślnie true).
  // mock="false" = prawdziwy, PŁATNY przebieg (Claude API); włączany tylko przez DISPATCH_MOCK="false".
  // Wartości jako tekst (dokumentacja nie precyzuje typu dla wejść boolean — do potwierdzenia pierwszym testem w trybie mock).
  // audio (04.12.2026): wysyłane tylko, gdy AUDIO_ENABLED; undefined = wejścia nie ma (stary book.yml).
  const inputs: Record<string, string> = {
    book_id: `gutenberg:${bookNum}`,
    batches: range,
    mock: cfg.dispatchMock ? 'true' : 'false',
  };
  if (audio !== undefined) inputs.audio = audio ? 'true' : 'false';
  // from_sid (przeskok, 04.12.2026): batch czytelnika bez gotowego tekstu -> book.yml przekazuje zdanie do audio.yml
  // (szybki start zaraz po tekście). Tylko z audio=true; book.yml bez tego wejścia -> 422 i ponowienie bez niego.
  if (audio && fromSid) inputs.from_sid = fromSid;
  return dispatchWorkflow(cfg, token, doFetch, cfg.workflow, inputs);
}

/** Uzupełnienie audio dla batchy gotowych tekstowo: audio.yml z wejściami book (numer) i batches (zakres "3-5"). */
export async function dispatchAudio(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
  bookNum: string,
  range: string,
  fromSid?: string,
): Promise<DispatchResult> {
  // from_sid (szybki start): audio.yml najpierw nagrywa kilka zdań od miejsca czytelnika (meta partial)
  const inputs: Record<string, string> = { book: bookNum, batches: range };
  if (fromSid) inputs.from_sid = fromSid;
  return dispatchWorkflow(cfg, token, doFetch, cfg.audioWorkflow, inputs);
}

async function dispatchWorkflow(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
  workflow: string,
  inputs: Record<string, string>,
): Promise<DispatchResult> {
  const url = `${cfg.apiBase}/repos/${cfg.repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  const body = {
    ref: cfg.workflowRef,
    inputs,
    // od 19.02.2026 GitHub zwraca 200 z workflow_run_id (https://github.blog/changelog/2026-02-19-workflow-dispatch-api-now-returns-run-ids)
    // — potrzebne do wykrywania nieudanych przebiegów (getRun) zamiast czekania na wygaśnięcie blokady
    return_run_details: true,
  };
  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers: {
        ...headers(token, 'application/vnd.github+json'),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: null, runId: null, error: 'github_unreachable' };
  }
  if (res.status === 200 || res.status === 204) {
    let runId: string | null = null;
    if (res.status === 200) {
      try {
        const j = (await res.json()) as { workflow_run_id?: number; id?: number; run_url?: string };
        const id = j.workflow_run_id ?? j.id ?? /\/runs\/(\d+)/.exec(j.run_url ?? '')?.[1];
        if (id != null) runId = String(id);
      } catch {
        /* brak treści — sukces i tak */
      }
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
    return { ok: true, status: res.status, runId };
  }
  await res.body?.cancel().catch(() => undefined);
  return { ok: false, status: res.status, runId: null, error: `github_http_${res.status}` };
}

/**
 * Podkatalogi gałęzi wyników (books/<num>/) = książki, które Worker kiedykolwiek przetwarzał.
 * Brak gałęzi (404) = pusta lista; inny błąd GitHuba = null (katalog wtedy zostaje z książek znanych Workerowi).
 */
export async function listBookDirs(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
): Promise<string[] | null> {
  try {
    const r = await doFetch(
      `${cfg.apiBase}/repos/${cfg.repo}/contents/books?ref=${encodeURIComponent(cfg.booksRef)}`,
      { headers: headers(token, 'application/vnd.github+json') },
    );
    if (r.status === 404) {
      await r.body?.cancel().catch(() => undefined);
      return [];
    }
    if (!r.ok) {
      await r.body?.cancel().catch(() => undefined);
      return null;
    }
    const j = (await r.json()) as { name?: string; type?: string }[];
    if (!Array.isArray(j)) return null;
    return j
      .filter((x) => x.type === 'dir' && /^[1-9]\d{0,6}$/.test(x.name ?? ''))
      .map((x) => x.name!);
  } catch {
    return null;
  }
}

export interface RunState {
  /** queued | in_progress | completed | … (GitHub) */
  status: string;
  /** success | failure | cancelled | timed_out | … ; null dopóki trwa */
  conclusion: string | null;
}

/** Stan przebiegu workflow: GET /repos/{o}/{r}/actions/runs/{id} (token: Actions: read). null = nie udało się sprawdzić. */
export async function getRun(
  cfg: Config,
  token: string,
  doFetch: Fetcher,
  runId: string,
): Promise<RunState | null> {
  if (!/^\d{1,20}$/.test(runId)) return null;
  try {
    const r = await doFetch(`${cfg.apiBase}/repos/${cfg.repo}/actions/runs/${runId}`, {
      headers: headers(token, 'application/vnd.github+json'),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => undefined);
      return null;
    }
    const j = (await r.json()) as { status?: string; conclusion?: string | null };
    return { status: String(j.status ?? ''), conclusion: j.conclusion ?? null };
  } catch {
    return null;
  }
}
