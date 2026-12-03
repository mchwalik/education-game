import type { Config } from './env';
import { errorBody, json } from './http';
import { parseSid, readBatches } from './plan';
import { Service, ServiceError } from './service';
import type { TitleLimits } from './coordinator';
import { parseNote, readNoteBody } from './notes';

/**
 * Publiczne API aplikacji (PWA/TWA) — trasy /p/v1/*, kontrakt: docs/PLAY.md.
 * Bez tokenu; ochrona = limity (rate per IP, nowe tytuły na urządzenie / IP / globalnie, istniejące limity kosztu).
 * Urządzenie = nagłówek X-EG-Device (uuid v4 losowany raz w telefonie); wymagany dla POST, opcjonalny dla GET.
 */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_BODY = 16 * 1024;

const CC = {
  none: 'no-store',
  catalog: 'public, max-age=300',
  search: 'public, max-age=3600',
  immutable: 'public, max-age=31536000, immutable',
};

function jsonCached(body: string, cache: string, req: Request, etag?: string | null): Response {
  if (etag && req.headers.get('if-none-match') === etag)
    return new Response(null, { status: 304, headers: { etag, 'cache-control': cache } });
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': cache,
      ...(etag ? { etag } : {}),
    },
  });
}

/** null = brak nagłówka; zły format = 400. Zwraca znormalizowany (małe litery) uuid. */
export function deviceOf(req: Request): string | null {
  const raw = req.headers.get('x-eg-device');
  if (raw === null) return null;
  const d = raw.trim().toLowerCase();
  if (!UUID_V4.test(d)) throw new ServiceError('bad_device', 400, 'X-EG-Device musi być uuid v4.');
  return d;
}

const DEFAULT_SALT = 'eg-public-v1';

/**
 * Skrót SHA-256 (z solą PUBLIC_HASH_SALT albo stałą) identyfikatora urządzenia / adresu IP — do Durable Object
 * trafia tylko ten skrót (32 znaki hex), nigdy surowy uuid ani IP. Skrót jest deterministyczny, więc limity
 * działają jak dotąd. Prefiks `kind` rozdziela przestrzenie (urządzenie vs IP).
 */
export async function hashId(kind: 'dev' | 'ip', value: string, salt?: string): Promise<string> {
  const data = new TextEncoder().encode(`${salt || DEFAULT_SALT}|${kind}|${value}`);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return [...h.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function secondsToUtcMidnight(now: number): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
}

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (text.length > MAX_BODY) throw new ServiceError('body_too_large', 413, 'Za duże body.');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ServiceError('bad_json', 400, 'Body nie jest poprawnym JSON-em.');
  }
}

const titleLimits = (c: Config): TitleLimits => ({
  perDevice: c.publicTitlesPerDevice,
  perIp: c.publicTitlesPerIp,
  global: c.publicTitlesGlobal,
});

const LIMIT_MSG: Record<string, string> = {
  limit_device_new_titles: 'Dzienny limit nowych książek dla tego urządzenia został wykorzystany.',
  limit_ip_new_titles: 'Dzienny limit nowych książek z tego adresu sieciowego został wykorzystany.',
  limit_global_new_titles:
    'Dzienny limit nowych książek dla wszystkich użytkowników został wykorzystany.',
};

/**
 * POST progress. Książka z manifestem albo już zlecona przez kogokolwiek = kontynuacja (bez limitu nowych tytułów;
 * koszt wspólny). Książka bez manifestu i bez zleceń = NOWY TYTUŁ: walidacja (bez kosztu) -> limity -> zlecenie;
 * gdy nic nie uruchomiono, limit wraca.
 */
async function publicProgress(
  svc: Service,
  req: Request,
  rawNum: string,
  device: string,
  ip: string,
  now: number,
) {
  const num = svc.book(rawNum);
  const body = (await readJson(req)) as { sentence_id?: unknown } | null;
  const sid = body?.sentence_id ?? null;
  if (sid !== null && sid !== '') {
    const p = parseSid(sid);
    if (!p)
      throw new ServiceError(
        'bad_sentence_id',
        400,
        'Niepoprawny sentence_id (oczekiwano np. g45:c01:s0001).',
      );
    if (p.book !== num)
      throw new ServiceError('sentence_other_book', 400, 'sentence_id należy do innej książki.');
  }
  let hasManifest = true;
  try {
    await svc.manifestText(num);
  } catch (e) {
    if (e instanceof ServiceError && e.code === 'manifest_not_found') hasManifest = false;
    else throw e;
  }
  const coord = svc.coord();
  if (hasManifest || (await coord.bookStarted(num))) return svc.progress(num, sid);

  await svc.validateNewBook(num);
  const r = await coord.reserveTitle(num, device, ip, now, titleLimits(svc.cfg));
  if (!r.ok) {
    const u = await coord.titleUsage(device, ip, now);
    throw new ServiceError(r.code, 429, LIMIT_MSG[r.code]!, {
      retry_after: secondsToUtcMidnight(now),
      device: { new_titles_today: u.device, new_titles_max: svc.cfg.publicTitlesPerDevice },
    });
  }
  try {
    const res = await svc.progress(num, sid, true);
    if (r.charged && res.requested.length === 0 && res.in_progress.length === 0)
      await coord.releaseTitle(num, device, now);
    return res;
  } catch (e) {
    if (r.charged) await coord.releaseTitle(num, device, now);
    throw e;
  }
}

/**
 * Uwagi głosowe właściciela: POST /p/v1/notes (TOFU — pierwsze urządzenie zostaje właścicielem, inne -> 403
 * not_owner; powtórzone id -> 200 z tym samym numerem; limit NOTES_PER_HOUR -> 429) i GET /p/v1/notes/owner.
 * Odczyt uwag tylko przez narzędzia MCP (src/mcp.ts), nie przez publiczne API.
 */
async function handleNotes(
  req: Request,
  svc: Service,
  path: string,
  now: number,
  hashDevice: (d: string | null) => Promise<string | null>,
): Promise<Response> {
  const get = req.method === 'GET' || req.method === 'HEAD';
  if (path === '/p/v1/notes/owner') {
    if (!get) return json(errorBody('method_not_allowed', 'Tylko GET.'), 405, { allow: 'GET' });
    // nagłówek brakujący albo w złym formacie = po prostu nie-właściciel (bez 400)
    let raw: string | null = null;
    try {
      raw = deviceOf(req);
    } catch {
      raw = null;
    }
    return json(await svc.coord().notesOwner(await hashDevice(raw)), 200);
  }
  if (req.method !== 'POST')
    return json(errorBody('method_not_allowed', 'Tylko POST.'), 405, { allow: 'POST' });
  const raw = deviceOf(req);
  if (!raw) throw new ServiceError('device_required', 400, 'Brak nagłówka X-EG-Device (uuid v4).');
  const device = (await hashDevice(raw))!;
  const note = parseNote(await readNoteBody(req));
  const r = await svc.coord().notesAdd(device, note, now, svc.cfg.notesPerHour);
  if (!r.ok) {
    if (r.code === 'not_owner')
      return json(
        errorBody('not_owner', 'Uwagi może wysyłać tylko urządzenie właściciela aplikacji.'),
        403,
      );
    throw new ServiceError('notes_rate_limited', 429, 'Za dużo uwag w ciągu godziny.', {
      retry_after: r.retryAfter,
    });
  }
  return json({ ok: true, id: r.id, number: r.number }, r.created ? 201 : 200);
}

/** Obsługa /p/... ; błędy ServiceError tłumaczy wywołujący (fail w index.ts). */
export async function handlePublic(req: Request, svc: Service, now: number): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  const cfg = svc.cfg;
  const ip = await hashId(
    'ip',
    req.headers.get('cf-connecting-ip') ?? 'unknown',
    svc.env.PUBLIC_HASH_SALT,
  );
  const hashDevice = async (d: string | null) =>
    d === null ? null : hashId('dev', d, svc.env.PUBLIC_HASH_SALT);
  const get = req.method === 'GET' || req.method === 'HEAD';
  const notAllowed = (allow: string) =>
    json(errorBody('method_not_allowed', `Tylko ${allow}.`), 405, { allow });

  if (path === '/p/v1/health') {
    if (!get) return notAllowed('GET');
    return json({ ok: true, service: 'eg-batches', time: new Date(now).toISOString() }, 200);
  }
  if (path === '/p/v1/notes' || path === '/p/v1/notes/owner') {
    await svc.rateLimit([{ key: `pub:${ip}`, limit: cfg.publicRatePerIpPerMin }]);
    return handleNotes(req, svc, path, now, hashDevice);
  }
  const m =
    /^\/p\/v1\/(catalog|search|limits|books\/([^/]+)\/(progress|manifest|batches\/([^/]+)))$/.exec(
      path,
    );
  if (!m) return json(errorBody('not_found', 'Nie ma takiej ścieżki.'), 404);

  await svc.rateLimit([{ key: `pub:${ip}`, limit: cfg.publicRatePerIpPerMin }]);

  if (m[1] === 'catalog') {
    if (!get) return notAllowed('GET');
    deviceOf(req);
    return jsonCached(JSON.stringify(await svc.catalog()), CC.catalog, req);
  }
  if (m[1] === 'search') {
    if (!get) return notAllowed('GET');
    deviceOf(req);
    const r = await svc.search(url.searchParams.get('q'));
    return jsonCached(JSON.stringify(r), CC.search, req);
  }
  if (m[1] === 'limits') {
    if (!get) return notAllowed('GET');
    const device = await hashDevice(deviceOf(req));
    const coord = svc.coord();
    const [u, usage] = await Promise.all([
      coord.titleUsage(device, ip, now),
      coord.dailyUsage(now, cfg.estUsdPerBatch),
    ]);
    return json(
      {
        device: { new_titles_today: u.device, new_titles_max: cfg.publicTitlesPerDevice },
        global: {
          usd_today: usage.est_usd,
          usd_max: cfg.maxUsdPerDay,
          new_titles_today: u.global,
          new_titles_max: cfg.publicTitlesGlobal,
        },
        ip: { new_titles_today: u.ip, new_titles_max: cfg.publicTitlesPerIp },
      },
      200,
    );
  }

  // /p/v1/books/{num}/...
  const what = m[3]!;
  if (what === 'progress') {
    if (req.method !== 'POST') return notAllowed('POST');
    const rawDevice = deviceOf(req);
    if (!rawDevice)
      throw new ServiceError('device_required', 400, 'Brak nagłówka X-EG-Device (uuid v4).');
    const device = (await hashDevice(rawDevice))!;
    const r = await publicProgress(svc, req, decodeURIComponent(m[2]!), device, ip, now);
    return json(r, 202);
  }
  if (!get) return notAllowed('GET');
  deviceOf(req);
  const num = svc.book(decodeURIComponent(m[2]!));
  if (what === 'manifest') {
    const f = await svc.manifestText(num);
    return jsonCached(
      f.body,
      'public, max-age=' + Math.round(cfg.manifestCacheMs / 1000),
      req,
      f.etag,
    );
  }
  // batch: tylko gotowy (status ready w manifeście); bez manifestu z batches — o gotowości decyduje istnienie pliku
  const n = Number(m[4]);
  if (!/^\d{1,3}$/.test(m[4]!) || n < 1)
    throw new ServiceError('bad_batch', 400, 'Niepoprawny numer batcha (1–999).');
  const mf = await svc.manifestText(num).catch((e) => {
    if (e instanceof ServiceError && e.code === 'manifest_not_found') return null;
    throw e;
  });
  if (!mf) throw new ServiceError('batch_not_found', 404, 'Ten batch nie jest jeszcze gotowy.');
  let bs = null;
  try {
    bs = readBatches(JSON.parse(mf.body));
  } catch {
    /* manifest nieczytelny — decyduje plik */
  }
  const entry = bs?.find((b) => b.n === n);
  if (bs && Number.isInteger(n) && (!entry || entry.status !== 'ready'))
    throw new ServiceError('batch_not_found', 404, 'Ten batch nie jest jeszcze gotowy.');
  const f = await svc.batchText(num, m[4]);
  return jsonCached(f.body, CC.immutable, req, f.etag);
}
