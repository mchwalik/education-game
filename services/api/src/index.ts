import {
  authenticateAudioWriter,
  authenticatePipeline,
  authenticateUser,
  type AuthDeps,
} from './auth';
import { preflight, withCors } from './cors';
import { readLimits, type AppEnv } from './env';
import { HttpError, errorResponse, json } from './http';
import { getAudio, getAudioMeta, putAudio, putAudioMeta } from './routes/audio';
import {
  chapterParam,
  getBookOne,
  getBooks,
  getChapter,
  getManifest,
  postBook,
  postBookStatus,
  putChapter,
  putManifest,
} from './routes/books';
import { getEvents, postEvents } from './routes/events';
import { BOOK_ID_RE, SENTENCE_ID_RE } from './validate';

export type Deps = AuthDeps;

type Gate = 'none' | 'user' | 'audio-writer' | 'pipeline';

interface Route {
  method: string;
  pattern: RegExp;
  gate: Gate;
  handler: (c: Ctx) => Promise<Response>;
}

interface Ctx {
  request: Request;
  env: AppEnv;
  url: URL;
  deps: Deps;
  params: string[];
}

const SEG = '([^/]+)';

function decodeParam(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new HttpError(400, 'bad_path', 'Niepoprawne kodowanie sciezki.');
  }
}

function bookIdParam(s: string): string {
  const id = decodeParam(s);
  if (!BOOK_ID_RE.test(id)) throw new HttpError(400, 'validation_failed', 'Niepoprawny book_id.');
  return id;
}

const routes: Route[] = [
  {
    method: 'GET',
    pattern: /^\/v1\/health$/,
    gate: 'none',
    handler: async ({ env }) => {
      const row = await env.DB.prepare('SELECT 1 AS ok').first<{ ok: number }>();
      return json({ ok: row?.ok === 1, service: 'eg-api', time: new Date().toISOString() });
    },
  },

  // --- uzytkownik (Cloudflare Access) ---
  {
    method: 'POST',
    pattern: /^\/v1\/events$/,
    gate: 'user',
    handler: ({ request, env }) => postEvents(request, env.DB, readLimits(env)),
  },
  {
    method: 'GET',
    pattern: /^\/v1\/events$/,
    gate: 'user',
    handler: ({ url, env }) => getEvents(url, env.DB, readLimits(env)),
  },
  { method: 'GET', pattern: /^\/v1\/books$/, gate: 'user', handler: ({ env }) => getBooks(env.DB) },
  {
    method: 'POST',
    pattern: /^\/v1\/books$/,
    gate: 'user',
    handler: ({ request, env, deps }) => postBook(request, env, readLimits(env), deps.fetch),
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/v1/books/${SEG}$`),
    gate: 'user',
    handler: ({ env, params }) => getBookOne(env.DB, bookIdParam(params[0]!)),
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/v1/books/${SEG}/manifest$`),
    gate: 'user',
    handler: ({ request, env, params }) => getManifest(request, env, bookIdParam(params[0]!)),
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/v1/books/${SEG}/chapters/${SEG}$`),
    gate: 'user',
    handler: ({ request, env, params }) =>
      getChapter(request, env, bookIdParam(params[0]!), chapterParam(params[1]!)),
  },
  {
    method: 'PUT',
    pattern: /^\/v1\/audio\/([^/]+)$/,
    gate: 'audio-writer',
    handler: ({ request, env, params }) =>
      putAudio(request, env, readLimits(env), sentenceIdParam(params[0]!)),
  },
  {
    method: 'GET',
    pattern: /^\/v1\/audio\/([^/]+)$/,
    gate: 'user',
    handler: ({ request, env, params }) => getAudio(request, env, sentenceIdParam(params[0]!)),
  },
  {
    method: 'PUT',
    pattern: /^\/v1\/audio\/([^/]+)\/meta$/,
    gate: 'audio-writer',
    handler: ({ request, env, params }) => putAudioMeta(request, env, sentenceIdParam(params[0]!)),
  },
  {
    method: 'GET',
    pattern: /^\/v1\/audio\/([^/]+)\/meta$/,
    gate: 'user',
    handler: ({ request, env, params }) => getAudioMeta(request, env, sentenceIdParam(params[0]!)),
  },

  // --- pipeline (Bearer PIPELINE_TOKEN) ---
  {
    method: 'PUT',
    pattern: new RegExp(`^/v1/books/${SEG}/manifest$`),
    gate: 'pipeline',
    handler: ({ request, env, params }) => putManifest(request, env, bookIdParam(params[0]!)),
  },
  {
    method: 'PUT',
    pattern: new RegExp(`^/v1/books/${SEG}/chapters/${SEG}$`),
    gate: 'pipeline',
    handler: ({ request, env, params }) =>
      putChapter(request, env, readLimits(env), bookIdParam(params[0]!), chapterParam(params[1]!)),
  },
  {
    method: 'POST',
    pattern: new RegExp(`^/v1/books/${SEG}/status$`),
    gate: 'pipeline',
    handler: ({ request, env, params }) => postBookStatus(request, env, bookIdParam(params[0]!)),
  },
];

function sentenceIdParam(s: string): string {
  const id = decodeParam(s);
  if (!SENTENCE_ID_RE.test(id))
    throw new HttpError(400, 'validation_failed', 'Niepoprawny sentence_id (np. g45:c04:s0072).');
  return id;
}

/** Fabryka obslugi z wstrzykiwanymi zaleznosciami (testy podstawiaja atrapy fetch i zegara). */
export function createHandler(deps: Deps) {
  return async function handle(request: Request, env: AppEnv): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') return preflight(request, env);

      let matchedPath = false;
      for (const r of routes) {
        const m = r.pattern.exec(url.pathname);
        if (!m) continue;
        matchedPath = true;
        if (r.method !== request.method) continue;
        if (r.gate === 'user') await authenticateUser(request, env, deps);
        else if (r.gate === 'audio-writer') await authenticateAudioWriter(request, env, deps);
        else if (r.gate === 'pipeline') await authenticatePipeline(request, env);
        const res = await r.handler({ request, env, url, deps, params: m.slice(1) });
        return withCors(res, request, env);
      }
      // Odpowiedzi 404/405 nie ujawniaja istnienia tras nieuwierzytelnionym - ale trasy nie sa tajne, wiec zwykle kody.
      throw matchedPath
        ? new HttpError(405, 'method_not_allowed', 'Metoda niedozwolona.')
        : new HttpError(404, 'not_found', 'Nie ma takiej sciezki.');
    } catch (e) {
      if (e instanceof HttpError) return withCors(errorResponse(e), request, env);
      console.error('unhandled', e instanceof Error ? e.message : String(e));
      return withCors(
        errorResponse(new HttpError(500, 'internal_error', 'Blad wewnetrzny.')),
        request,
        env,
      );
    }
  };
}

const defaultHandler = createHandler({ fetch: (...a) => fetch(...a), now: () => Date.now() });

export default {
  fetch(request: Request, env: AppEnv): Promise<Response> {
    return defaultHandler(request, env);
  },
} satisfies ExportedHandler<AppEnv>;
