import type { AppEnv } from './env';
import { config } from './env';
import { corsHeaders, errorBody, ipAllowed, json, safeEqual } from './http';
import { handleRpc } from './mcp';
import { handlePublic, hashId } from './public';
import { Service, ServiceError, type Deps } from './service';

export { Coordinator } from './coordinator';

/**
 * Worker eg-batches — „kolejkowanie” batchy książki dla aplikacji-artefaktu.
 *
 * Trasy:
 *   POST /mcp/<MCP_PATH_SECRET>          serwer MCP (konektor claude.ai) — droga dla aplikacji-artefaktu
 *   GET  /v1/health                      bez autoryzacji
 *   POST /v1/books/<num>/progress        {sentence_id} -> 202 {requested:[n…], …}   (Bearer REST_TOKEN)
 *   GET  /v1/books/<num>/manifest        manifest.json z gałęzi wyników           (Bearer REST_TOKEN)
 *   GET  /v1/books/<num>/batches/<n>     batches/NNN.json z gałęzi wyników        (Bearer REST_TOKEN)
 */

const MAX_BODY = 16 * 1024;

async function readJson(req: Request): Promise<unknown> {
  const len = Number(req.headers.get('content-length') ?? '0');
  if (len > MAX_BODY) throw new ServiceError('body_too_large', 413, 'Za duże body.');
  const text = await req.text();
  if (text.length > MAX_BODY) throw new ServiceError('body_too_large', 413, 'Za duże body.');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ServiceError('bad_json', 400, 'Body nie jest poprawnym JSON-em.');
  }
}

function fail(e: unknown, extra: Record<string, string> = {}): Response {
  if (e instanceof ServiceError) {
    const h = { ...extra };
    const ra = (e.details as { retry_after?: number } | undefined)?.retry_after;
    if (e.http === 429 && ra) h['retry-after'] = String(ra);
    return json(errorBody(e.code, e.message, e.details), e.http, h);
  }
  console.error('internal', e instanceof Error ? e.message : String(e));
  return json(errorBody('internal', 'Błąd wewnętrzny Workera.'), 500, extra);
}

export function createHandler(deps: Partial<Deps> = {}) {
  const d: Deps = {
    fetch: deps.fetch ?? ((...a) => fetch(...a)),
    now: deps.now ?? (() => Date.now()),
  };
  return async function handle(req: Request, env: AppEnv): Promise<Response> {
    const url = new URL(req.url);
    const cfg = config(env);
    const ip = req.headers.get('cf-connecting-ip');
    const origin = req.headers.get('origin');
    const svc = new Service(env, d);

    // ---------- strona główna PWA (plik statyczny z ASSETS, apps/play/dist) ----------
    if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD') && env.ASSETS) {
      return env.ASSETS.fetch(new Request(new URL('/index.html', url), req));
    }

    // ---------- MCP ----------
    if (url.pathname.startsWith('/mcp/') || url.pathname === '/mcp') {
      const secret = url.pathname.slice('/mcp/'.length);
      if (!env.MCP_PATH_SECRET || env.MCP_PATH_SECRET.length < 24) {
        return json(errorBody('not_configured', 'MCP wyłączone (brak MCP_PATH_SECRET).'), 503);
      }
      if (!safeEqual(secret, env.MCP_PATH_SECRET))
        return json(errorBody('not_found', 'Nie ma takiej ścieżki.'), 404);
      if (!ipAllowed(ip, cfg.mcpAllowedCidrs))
        return json(errorBody('forbidden_ip', 'Adres spoza dozwolonych zakresów.'), 403);
      if (origin && !cfg.allowedOrigins.includes(origin))
        return json(errorBody('forbidden_origin', 'Niedozwolony Origin.'), 403);
      if (env.MCP_BEARER) {
        const auth = req.headers.get('authorization') ?? '';
        if (!safeEqual(auth, `Bearer ${env.MCP_BEARER}`))
          return json(errorBody('unauthorized', 'Brak lub zły token.'), 401);
      }
      if (req.method !== 'POST')
        return new Response(null, { status: 405, headers: { allow: 'POST' } });
      const pv = req.headers.get('mcp-protocol-version');
      if (pv && !['2025-11-25', '2025-06-18', '2025-03-26'].includes(pv)) {
        return json(errorBody('bad_protocol_version', 'Nieobsługiwana wersja MCP.'), 400);
      }
      try {
        await svc.rateLimit([{ key: 'global', limit: cfg.rateGlobalPerMin }]);
        const msg = await readJson(req);
        const out = await handleRpc(msg, svc);
        if (out === null) return new Response(null, { status: 202 });
        return json(out, 200);
      } catch (e) {
        return fail(e);
      }
    }

    // ---------- publiczne API aplikacji /p/v1 (bez tokenu; limity) ----------
    if (url.pathname.startsWith('/p/')) {
      const t0 = d.now();
      let res: Response;
      try {
        res = await handlePublic(req, svc, t0);
      } catch (e) {
        res = fail(e);
      }
      // dziennik żądań publicznych (bez treści; urządzenie tylko jako skrót)
      const rawDev = req.headers.get('x-eg-device');
      console.log(
        JSON.stringify({
          ev: 'req',
          m: req.method,
          p: url.pathname,
          s: res.status,
          ms: d.now() - t0,
          d: rawDev
            ? (await hashId('dev', rawDev.trim().toLowerCase(), cfg.publicHashSalt)).slice(0, 8)
            : null,
          ra: res.headers.get('retry-after'),
        }),
      );
      return res;
    }

    // ---------- REST ----------
    if (!url.pathname.startsWith('/v1/'))
      return json(errorBody('not_found', 'Nie ma takiej ścieżki.'), 404);
    const cors = corsHeaders(origin, cfg.allowedOrigins);
    if (req.method === 'OPTIONS') {
      return cors
        ? new Response(null, { status: 204, headers: cors })
        : new Response(null, { status: 403 });
    }
    const ch = cors ?? {};
    if (origin && !cors) return json(errorBody('forbidden_origin', 'Niedozwolony Origin.'), 403);
    if (url.pathname === '/v1/health' && req.method === 'GET') {
      return json(
        { ok: true, service: 'eg-batches', time: new Date(d.now()).toISOString() },
        200,
        ch,
      );
    }
    if (!env.REST_TOKEN)
      return json(errorBody('not_configured', 'REST wyłączone (brak REST_TOKEN).'), 503, ch);
    if (!safeEqual(req.headers.get('authorization') ?? '', `Bearer ${env.REST_TOKEN}`)) {
      return json(errorBody('unauthorized', 'Brak lub zły token.'), 401, ch);
    }
    const m = /^\/v1\/books\/([^/]+)\/(progress|manifest|batches\/([^/]+))$/.exec(url.pathname);
    if (!m) return json(errorBody('not_found', 'Nie ma takiej ścieżki.'), 404, ch);
    try {
      await svc.rateLimit([
        { key: `ip:${ip ?? 'unknown'}`, limit: cfg.ratePerIpPerMin },
        { key: 'global', limit: cfg.rateGlobalPerMin },
      ]);
      const num = svc.book(decodeURIComponent(m[1]!));
      if (m[2] === 'progress') {
        if (req.method !== 'POST')
          return json(errorBody('method_not_allowed', 'Tylko POST.'), 405, {
            ...ch,
            allow: 'POST',
          });
        const body = (await readJson(req)) as { sentence_id?: unknown };
        const r = await svc.progress(num, body?.sentence_id ?? null);
        return json(r, 202, ch);
      }
      if (req.method !== 'GET')
        return json(errorBody('method_not_allowed', 'Tylko GET.'), 405, { ...ch, allow: 'GET' });
      const f = m[2] === 'manifest' ? await svc.manifestText(num) : await svc.batchText(num, m[3]);
      const etag = f.etag;
      if (etag && req.headers.get('if-none-match') === etag)
        return new Response(null, { status: 304, headers: { ...ch, etag } });
      return new Response(f.body, {
        status: 200,
        headers: {
          ...ch,
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'private, max-age=0, must-revalidate',
          ...(etag ? { etag } : {}),
        },
      });
    } catch (e) {
      return fail(e, ch);
    }
  };
}

/**
 * Cron (wrangler.toml [triggers]): (1) „Czytaj dalej” — audio batcha z pozycją czytelnika i następnego dla każdej
 * książki (resumeTick); (2) tryb „cała książka” — dokańcza audio książek czytanych w ostatnich AUDIO_WHOLE_BOOK_HOURS,
 * także gdy aplikacja jest zamknięta (sprawdza runy, zwalnia miejsca, zleca kolejne batche).
 */
export function createScheduled(deps: Partial<Deps> = {}) {
  const d: Deps = {
    fetch: deps.fetch ?? ((...a) => fetch(...a)),
    now: deps.now ?? (() => Date.now()),
  };
  return async function scheduled(env: AppEnv) {
    const svc = new Service(env, d);
    // „Czytaj dalej” najpierw: audio w miejscu czytelnika każdej książki ma pierwszeństwo przed resztą książki
    const resume = await svc
      .resumeTick()
      .catch((e) => [{ book: '*', k: 0, targets: [], ready: [], requested: [], error: String(e) }]);
    if (resume.some((x) => x.requested.length || x.error))
      console.log('audio_resume', JSON.stringify(resume));
    const whole = await svc.audioTick();
    if (whole.length) console.log('audio_tick', JSON.stringify(whole));
    return { resume, whole };
  };
}

const handler = createHandler();
const tick = createScheduled();

export default {
  fetch: (req: Request, env: AppEnv) => handler(req, env),
  scheduled: async (_c: ScheduledController, env: AppEnv, ctx: ExecutionContext) => {
    ctx.waitUntil(tick(env).then(() => undefined));
  },
} satisfies ExportedHandler<AppEnv>;
