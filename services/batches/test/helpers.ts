import { env } from 'cloudflare:workers';
import { expect } from 'vitest';
import { createHandler } from '../src/index';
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
  runId = 1000;
  failNextDispatch = 0;
  listFails = false;
  /** stan runów workflow: run_id -> {status, conclusion} (GET /actions/runs/{id}) */
  runs = new Map<string, { status: string; conclusion: string | null }>();
  /** odpowiedzi spoza API GitHuba (GITenberg raw, Gutendex): url -> [status, body, headers] */
  ext = new Map<string, [number, string, Record<string, string>?]>();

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
    const disp = /^\/repos\/octo\/eg-test\/actions\/workflows\/book\.yml\/dispatches$/.exec(
      u.pathname,
    );
    if (disp && method === 'POST') {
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
        // listing katalogu (GET contents/books): podkatalogi books/<num>/ z zapisanych plików
        if (this.listFails) return new Response('{"message":"boom"}', { status: 500 });
        const dirs = [...new Set([...this.files.keys()].map((k) => /^books\/(\d+)\//.exec(k)?.[1]))]
          .filter(Boolean)
          .map((name) => ({ name, type: 'dir' }));
        return Response.json(dirs);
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
  return { gh, clock, book, env: e, call };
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
