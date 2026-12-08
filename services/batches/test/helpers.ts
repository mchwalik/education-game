import { env } from 'cloudflare:workers';
import { expect } from 'vitest';
import { createHandler, createScheduled } from '../src/index';
import type { AppEnv } from '../src/env';

/** Atrapa GitHuba: manifesty i batche z pamięci, rejestr wywołań dispatch. Żadnych prawdziwych połączeń. */
export interface Call {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
}

export type Status = 'ready' | 'processing' | 'pending';

/** Manifest wg kontraktu: batch 1 = 60 zdań rozdziału 1, dalej po 250 zdań w rozdziałach 2..6 (uproszczenie). */
export function makeManifest(book: string, statuses: Status[]) {
  const batches = statuses.map((status, i) => {
    const n = i + 1;
    if (n === 1)
      return {
        n,
        first_sid: `g${book}:c01:s0001`,
        last_sid: `g${book}:c01:s0060`,
        sentences: 60,
        chapters: [1],
        status,
      };
    const ch = String(n).padStart(2, '0');
    return {
      n,
      first_sid: `g${book}:c${ch}:s0001`,
      last_sid: `g${book}:c${ch}:s0250`,
      sentences: 250,
      chapters: [n],
      status,
    };
  });
  return {
    schema_version: '2.0',
    book: { book_id: `gutenberg:${book}` },
    batching: { target_sentences: 250, first_sentences: 60 },
    batches,
    batches_total: batches.length,
    batches_ready: batches.filter((b) => b.status === 'ready').length,
  };
}

export class FakeGitHub {
  calls: Call[] = [];
  files = new Map<string, string>();
  dispatchStatus = 204;
  /** true = listing katalogu books/ zwraca błąd (awaria GitHuba); katalog API musi wtedy przeżyć */
  listFails = false;
  runId = 1000;
  failNextDispatch = 0;
  /** stan runów workflow: run_id -> {status, conclusion} (GET /actions/runs/{id}) */
  runs = new Map<string, { status: string; conclusion: string | null }>();
  /** odpowiedzi spoza API GitHuba (GITenberg raw, Gutendex): url -> [status, body, headers] */
  ext = new Map<string, [number, string, Record<string, string>?]>();
  /** release po tagu: tag -> {id, assets} (GET /releases/tags/{tag}) */
  releases = new Map<
    string,
    { id: number; assets: { id: number; name: string; size: number }[] }
  >();
  /** bajty assetów: asset id -> zawartość (serwowana przez atrapę CDN po przekierowaniu) */
  assetData = new Map<number, Uint8Array>();
  /** CDN ignoruje Range i zwraca cały plik (200) */
  cdnIgnoresRange = false;
  /** ile kolejnych żądań do CDN ma dostać 403 (wygasły podpis) */
  cdnExpired = 0;
  /** book.yml bez wejścia `audio` (stary workflow) -> 422 dla dispatchu z audio */
  rejectAudioInput = false;
  /** book.yml bez wejścia `from_sid` (workflow sprzed przeskoku) -> 422 dla dispatchu z from_sid */
  rejectFromSidInput = false;
  /** workflowy, których nie ma (404 przy dispatchu) */
  missingWorkflows = new Set<string>();
  /** wywołania z opcją redirect (sprawdzenie redirect: 'manual') */
  redirects: string[] = [];

  setRelease(book: string, files: Record<number, Uint8Array>, firstId = 500) {
    let id = firstId;
    const assets = Object.entries(files).map(([n, data]) => {
      const a = { id: id++, name: `b${String(n).padStart(3, '0')}.mp3`, size: data.byteLength };
      this.assetData.set(a.id, data);
      return a;
    });
    this.releases.set(`audio-g${book}`, { id: 77, assets });
    return assets;
  }

  setAudioMeta(book: string, n: number, bytes: number, extra: Record<string, unknown> = {}) {
    this.files.set(
      `books/${book}/audio/${String(n).padStart(3, '0')}.json`,
      JSON.stringify(audioMeta(book, n, bytes, extra)),
    );
  }

  setManifest(book: string, statuses: Status[]) {
    this.files.set(`books/${book}/manifest.json`, JSON.stringify(makeManifest(book, statuses)));
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    this.calls.push({ url, method, body, headers });
    const u = new URL(url);
    if (init?.redirect) this.redirects.push(`${init.redirect} ${u.pathname}`);
    if (u.host === 'cdn.example.test') {
      const id = Number(/^\/asset\/(\d+)$/.exec(u.pathname)?.[1]);
      const data = this.assetData.get(id);
      if (!data || u.searchParams.get('sig') !== 'ok') return new Response('nope', { status: 404 });
      if (headers.authorization) return new Response('two auth mechanisms', { status: 400 });
      if (this.cdnExpired > 0) {
        this.cdnExpired--;
        return new Response('expired', { status: 403 });
      }
      const m = /^bytes=(\d+)-(\d+)$/.exec(headers.range ?? '');
      if (!m || this.cdnIgnoresRange) return new Response(data, { status: 200 });
      const a = Number(m[1]);
      if (a >= data.byteLength)
        return new Response('', {
          status: 416,
          headers: { 'content-range': `bytes */${data.byteLength}` },
        });
      const b = Math.min(Number(m[2]), data.byteLength - 1);
      return new Response(data.slice(a, b + 1), {
        status: 206,
        headers: { 'content-range': `bytes ${a}-${b}/${data.byteLength}` },
      });
    }
    const rel = /^\/repos\/octo\/eg-test\/releases\/tags\/(.+)$/.exec(u.pathname);
    if (rel && method === 'GET') {
      const r = this.releases.get(decodeURIComponent(rel[1]!));
      if (!r) return new Response('{"message":"Not Found"}', { status: 404 });
      return Response.json({ id: r.id, tag_name: rel[1], assets: r.assets });
    }
    const asset = /^\/repos\/octo\/eg-test\/releases\/assets\/(\d+)$/.exec(u.pathname);
    if (asset && method === 'GET') {
      const id = Number(asset[1]);
      if (!this.assetData.has(id)) return new Response('{"message":"Not Found"}', { status: 404 });
      if (headers.accept !== 'application/octet-stream') return Response.json({ id });
      if (!headers.authorization) return new Response('{"message":"Not Found"}', { status: 404 });
      return new Response(null, {
        status: 302,
        headers: { location: `https://cdn.example.test/asset/${id}?sig=ok` },
      });
    }
    const disp = /^\/repos\/octo\/eg-test\/actions\/workflows\/([^/]+)\/dispatches$/.exec(
      u.pathname,
    );
    if (disp && method === 'POST') {
      if (this.missingWorkflows.has(disp[1]!))
        return new Response('{"message":"Not Found"}', { status: 404 });
      const inputs = (body as { inputs?: Record<string, string> } | null)?.inputs ?? {};
      if (this.rejectAudioInput && disp[1] === 'book.yml' && 'audio' in inputs)
        return new Response('{"message":"Unexpected inputs provided: [\\"audio\\"]"}', {
          status: 422,
        });
      if (this.rejectFromSidInput && disp[1] === 'book.yml' && 'from_sid' in inputs)
        return new Response('{"message":"Unexpected inputs provided: [\\"from_sid\\"]"}', {
          status: 422,
        });
      if (this.failNextDispatch > 0) {
        this.failNextDispatch--;
        return new Response('{"message":"boom"}', { status: 500 });
      }
      if (this.dispatchStatus === 200) {
        return Response.json({ workflow_run_id: ++this.runId, run_url: 'x', html_url: 'y' });
      }
      return new Response(null, { status: this.dispatchStatus });
    }
    const run = /^\/repos\/octo\/eg-test\/actions\/runs\/(\d+)$/.exec(u.pathname);
    if (run && method === 'GET') {
      const st = this.runs.get(run[1]!) ?? { status: 'in_progress', conclusion: null };
      return Response.json({ id: Number(run[1]), ...st });
    }
    const cont = /^\/repos\/octo\/eg-test\/contents\/(.+)$/.exec(u.pathname);
    if (cont && method === 'GET') {
      const path = decodeURIComponent(cont[1]!);
      if (path === 'books') {
        // listing gałęzi wyników: podkatalogi books/<num>/ z istniejących plików
        if (this.listFails) return new Response('{"message":"boom"}', { status: 500 });
        const dirs = new Set<string>();
        for (const k of this.files.keys()) {
          const m = /^books\/([^/]+)\//.exec(k);
          if (m) dirs.add(m[1]!);
        }
        return Response.json([...dirs].sort().map((name) => ({ name, type: 'dir' })));
      }
      const f = this.files.get(path);
      if (f === undefined) return new Response('{"message":"Not Found"}', { status: 404 });
      const etag = `"${f.length}-${path.length}"`;
      if (headers['if-none-match'] === etag)
        return new Response(null, { status: 304, headers: { etag } });
      return new Response(f, {
        status: 200,
        headers: { etag, 'content-type': 'application/vnd.github.raw+json' },
      });
    }
    const x = this.ext.get(url);
    if (x)
      return new Response(method === 'HEAD' ? null : x[1], { status: x[0], headers: x[2] ?? {} });
    return new Response('{"message":"unexpected"}', { status: 418 });
  };

  dispatches() {
    return this.calls.filter((c) => c.url.endsWith('/dispatches'));
  }
}

/** Metadane audio wg kontraktu (books/<num>/audio/NNN.json). */
export function audioMeta(
  book: string,
  n: number,
  bytes: number,
  extra: Record<string, unknown> = {},
) {
  return {
    v: 1,
    book: `gutenberg:${book}`,
    n,
    voice: 'af_heart',
    format: 'mp3',
    bitrate: 32000,
    sample_rate: 24000,
    bytes,
    asset: `b${String(n).padStart(3, '0')}.mp3`,
    release: `audio-g${book}`,
    sentences: [
      {
        sid: `g${book}:c01:s0001`,
        b0: 0,
        b1: Math.floor(bytes / 2),
        dur: 3.2,
        words: [[0, 0.05, 0.3]],
      },
      { sid: `g${book}:c01:s0002`, b0: Math.floor(bytes / 2), b1: bytes, dur: 2.9, words: null },
    ],
    created: '2026-12-04T10:00:00Z',
    ...extra,
  };
}

/** Deterministyczne „MP3” do testów (bajty 0..255 w kółko z przesunięciem). */
export function fakeMp3(size: number, seed = 0): Uint8Array {
  const b = new Uint8Array(size);
  for (let i = 0; i < size; i++) b[i] = (i * 7 + seed) & 0xff;
  return b;
}

export const DAY = 86_400_000;
let counter = 0;
/**
 * Obiekt Durable Object „global” może być wspólny dla plików testowych, więc każdy test dostaje własną dobę UTC
 * (osobne liczniki dzienne) i własny numer książki (osobne blokady). Ziarno = skrót ścieżki pliku testu.
 */
function seed(): number {
  const p = expect.getState().testPath ?? '';
  let h = 0;
  for (const ch of p) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return (h % 9000) * 100 + ++counter;
}
export function freshClock(s: number): {
  now: number;
  tick: (ms: number) => void;
  fn: () => number;
} {
  const c = {
    now: Date.UTC(2030, 0, 1) + s * 3 * DAY + 3_600_000,
    tick: (ms: number) => (c.now += ms),
    fn: () => c.now,
  };
  return c;
}

export function setup(overrides: Partial<AppEnv> = {}) {
  const gh = new FakeGitHub();
  const s = seed();
  const clock = freshClock(s);
  const book = String(1_000_000 + s);
  const e = { ...(env as unknown as AppEnv), ALLOWED_BOOKS: `45,${book}`, ...overrides } as AppEnv;
  const handler = createHandler({ fetch: gh.fetch as typeof fetch, now: clock.fn });
  const call = (req: Request) => handler(req, e);
  const sched = createScheduled({ fetch: gh.fetch as typeof fetch, now: clock.fn });
  /** tryb „cała książka” (audioTick) — wynik jak przed „Czytaj dalej” */
  const cron = async () => (await sched(e)).whole;
  /** pełny przebieg crona: {resume, whole} */
  const cronAll = () => sched(e);
  return { gh, clock, book, env: e, call, cron, cronAll };
}

export const REST = 'https://eg-batches.example.workers.dev';
export const AUTH = { authorization: 'Bearer test-rest-token' };
export const MCP_URL = `${REST}/mcp/test-mcp-path-secret-0123456789`;
export const ANTHROPIC_IP = '160.79.105.17';

export function progress(book: string, sentence_id: string | null, ip = '203.0.113.5') {
  return new Request(`${REST}/v1/books/${book}/progress`, {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json', 'cf-connecting-ip': ip },
    body: JSON.stringify({ sentence_id }),
  });
}

export function rpc(body: unknown, headers: Record<string, string> = {}) {
  return new Request(MCP_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'cf-connecting-ip': ANTHROPIC_IP,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}
