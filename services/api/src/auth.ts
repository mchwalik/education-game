import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from 'jose';
import type { AppEnv } from './env';
import { HttpError } from './http';

/**
 * Bramka dostepu.
 *  - Endpointy uzytkownika: JWT Cloudflare Access z naglowka `Cf-Access-Jwt-Assertion`
 *    (klucze: https://<team>.cloudflareaccess.com/cdn-cgi/access/certs, audience = ACCESS_AUD, issuer = domena zespolu).
 *    Zrodlo procedury: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 *  - Uzytkownik musi byc na liscie ALLOWED_EMAILS (pusta = 503). Wgrywanie audio (PUT /v1/audio/*) dopuszcza dodatkowo
 *    osobny service token Access (AUDIO_SERVICE_CLIENT_ID).
 *  - Endpointy pipeline'u: `Authorization: Bearer <PIPELINE_TOKEN>` (porownanie w stalym czasie).
 *  - Tryb dev: DEV_BYPASS_AUTH=1 wylacza TYLKO bramke uzytkownika i tylko dla hosta localhost/127.0.0.1/[::1].
 * Zasada: brak konfiguracji = odmowa (fail closed), nigdy dostep otwarty.
 */

export interface Principal {
  kind: 'user' | 'dev' | 'service';
  email?: string;
  clientId?: string;
}

export interface AuthDeps {
  /** fetch uzywany do pobrania kluczy Access (w testach atrapa). */
  fetch: typeof fetch;
  now: () => number;
}

interface JwksCacheEntry {
  jwks: JSONWebKeySet;
  fetchedAt: number;
}

// Cache kluczy w pamieci izolatu. Parametry (TTL, cooldown) to nasze decyzje inzynieryjne, nie liczby Cloudflare.
// Dokumentacja Access: klucz podpisu rotuje domyslnie co 6 tygodni, poprzedni wazny 7 dni -> dopasowanie po `kid`.
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000;
const jwksCache = new Map<string, JwksCacheEntry>();

export function _resetAuthCacheForTests(): void {
  jwksCache.clear();
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function isDevBypass(env: AppEnv, url: URL): boolean {
  return env.DEV_BYPASS_AUTH === '1' && LOCAL_HOSTS.has(url.hostname);
}

export function normalizeTeamDomain(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

async function getJwks(
  host: string,
  kid: string | undefined,
  deps: AuthDeps,
): Promise<JSONWebKeySet> {
  const cached = jwksCache.get(host);
  const now = deps.now();
  const fresh = cached && now - cached.fetchedAt < JWKS_TTL_MS;
  const hasKid = cached && (!kid || cached.jwks.keys.some((k) => k.kid === kid));
  if (cached && fresh && hasKid) return cached.jwks;
  // nieznany kid (rotacja) albo przeterminowany cache -> odswiez, ale nie czesciej niz cooldown
  if (cached && now - cached.fetchedAt < JWKS_REFRESH_COOLDOWN_MS) return cached.jwks;

  let res: Response;
  try {
    res = await deps.fetch(`https://${host}/cdn-cgi/access/certs`, {
      headers: { accept: 'application/json' },
    });
  } catch {
    if (cached) return cached.jwks;
    throw new HttpError(503, 'auth_unavailable', 'Nie mozna pobrac kluczy Cloudflare Access.');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    if (cached) return cached.jwks;
    throw new HttpError(503, 'auth_unavailable', 'Nie mozna pobrac kluczy Cloudflare Access.');
  }
  let jwks: JSONWebKeySet;
  try {
    jwks = (await res.json()) as JSONWebKeySet;
  } catch {
    throw new HttpError(
      503,
      'auth_unavailable',
      'Niepoprawna odpowiedz z endpointu kluczy Access.',
    );
  }
  if (!jwks || !Array.isArray(jwks.keys)) {
    throw new HttpError(
      503,
      'auth_unavailable',
      'Niepoprawna odpowiedz z endpointu kluczy Access.',
    );
  }
  jwksCache.set(host, { jwks, fetchedAt: now });
  return jwks;
}

function peekKid(token: string): string | undefined {
  try {
    const head = token.split('.')[0] ?? '';
    const json = atob(head.replace(/-/g, '+').replace(/_/g, '/'));
    const kid = (JSON.parse(json) as { kid?: unknown }).kid;
    return typeof kid === 'string' ? kid : undefined;
  } catch {
    return undefined;
  }
}

/** Lista dozwolonych e-maili (ALLOWED_EMAILS, rozdzielona przecinkami/spacjami; bez rozroznienia wielkosci liter). */
export function parseAllowedEmails(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? '')
      .split(/[\s,;]+/)
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e !== ''),
  );
}

/** Weryfikacja JWT Access (podpis, iss, aud, RS256). Zwraca claimy; nie sprawdza tozsamosci. */
async function verifyAccessJwt(request: Request, env: AppEnv, deps: AuthDeps): Promise<JWTPayload> {
  if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) {
    throw new HttpError(
      503,
      'auth_not_configured',
      'Brak konfiguracji bramki Access (ACCESS_AUD / ACCESS_TEAM_DOMAIN).',
    );
  }
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) throw new HttpError(401, 'unauthorized', 'Brak naglowka Cf-Access-Jwt-Assertion.');

  const host = normalizeTeamDomain(env.ACCESS_TEAM_DOMAIN);
  const jwks = await getJwks(host, peekKid(token), deps);
  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      issuer: `https://${host}`,
      audience: env.ACCESS_AUD,
      algorithms: ['RS256'],
      clockTolerance: 5,
      currentDate: new Date(deps.now()),
    });
    return payload;
  } catch {
    // celowo bez szczegolow (nie ujawniamy, co dokladnie bylo zle)
    throw new HttpError(401, 'unauthorized', 'Niewazny token Access.');
  }
}

/**
 * Tozsamosc uzytkownika z claimu `email` (token service-token go nie ma:
 * https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)
 * + lista ALLOWED_EMAILS (obrona w glab: zla polityka w panelu Access nie otwiera API).
 * Pusta/brak ALLOWED_EMAILS = 503 (fail closed).
 */
function userFromPayload(payload: JWTPayload, env: AppEnv): Principal {
  const allowed = parseAllowedEmails(env.ALLOWED_EMAILS);
  if (allowed.size === 0) {
    throw new HttpError(503, 'auth_not_configured', 'Brak konfiguracji listy ALLOWED_EMAILS.');
  }
  if (typeof payload.email !== 'string' || payload.email === '') {
    throw new HttpError(401, 'unauthorized', 'Token nie identyfikuje uzytkownika.');
  }
  if (!allowed.has(payload.email.trim().toLowerCase())) {
    throw new HttpError(403, 'forbidden', 'Ten adres e-mail nie ma dostepu.');
  }
  return { kind: 'user', email: payload.email };
}

export async function authenticateUser(
  request: Request,
  env: AppEnv,
  deps: AuthDeps,
): Promise<Principal> {
  if (isDevBypass(env, new URL(request.url))) return { kind: 'dev', email: 'dev@localhost' };
  return userFromPayload(await verifyAccessJwt(request, env, deps), env);
}

/**
 * Bramka wgrywania audio (plan awaryjny TTS z komputera, bez przegladarki): uzytkownik (jak wyzej) ALBO
 * service token Access o `common_name` rownym AUDIO_SERVICE_CLIENT_ID - OSOBNY token, nie ten z pipeline'u.
 * Service token z innym Client ID (np. pipeline'u) jest odrzucany. Tylko dla tras /v1/audio/* (PUT).
 */
export async function authenticateAudioWriter(
  request: Request,
  env: AppEnv,
  deps: AuthDeps,
): Promise<Principal> {
  if (isDevBypass(env, new URL(request.url))) return { kind: 'dev', email: 'dev@localhost' };
  const payload = await verifyAccessJwt(request, env, deps);
  if (typeof payload.email === 'string' && payload.email !== '')
    return userFromPayload(payload, env);
  const wanted = env.AUDIO_SERVICE_CLIENT_ID;
  if (!wanted) {
    throw new HttpError(401, 'unauthorized', 'Token nie identyfikuje uzytkownika.');
  }
  const cn = payload.common_name;
  if (typeof cn !== 'string' || cn === '' || !(await safeEqual(cn, wanted))) {
    throw new HttpError(401, 'unauthorized', 'Token nie ma uprawnien do wgrywania audio.');
  }
  return { kind: 'service', clientId: cn };
}

/** Porownanie w stalym czasie przez skroty SHA-256 (rowna dlugosc) + crypto.subtle.timingSafeEqual. */
async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  return (
    crypto.subtle as unknown as { timingSafeEqual(a: ArrayBuffer, b: ArrayBuffer): boolean }
  ).timingSafeEqual(ha, hb);
}

export async function authenticatePipeline(request: Request, env: AppEnv): Promise<void> {
  if (!env.PIPELINE_TOKEN) {
    throw new HttpError(
      503,
      'auth_not_configured',
      "Brak sekretu PIPELINE_TOKEN - endpointy pipeline'u wylaczone.",
    );
  }
  const header = request.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m || !(await safeEqual(m[1]!.trim(), env.PIPELINE_TOKEN))) {
    throw new HttpError(401, 'unauthorized', "Niepoprawny token pipeline'u.");
  }
}
