import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import type { AppEnv } from './env';
import { HttpError } from './http';

/**
 * Bramka dostepu.
 *  - Endpointy uzytkownika: JWT Cloudflare Access z naglowka `Cf-Access-Jwt-Assertion`
 *    (klucze: https://<team>.cloudflareaccess.com/cdn-cgi/access/certs, audience = ACCESS_AUD, issuer = domena zespolu).
 *    Zrodlo procedury: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 *  - Endpointy pipeline'u: `Authorization: Bearer <PIPELINE_TOKEN>` (porownanie w stalym czasie).
 *  - Tryb dev: DEV_BYPASS_AUTH=1 wylacza TYLKO bramke uzytkownika i tylko dla hosta localhost/127.0.0.1/[::1].
 * Zasada: brak konfiguracji = odmowa (fail closed), nigdy dostep otwarty.
 */

export interface Principal {
  kind: 'user' | 'dev';
  email?: string;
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
  const jwks = (await res.json()) as JSONWebKeySet;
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

export async function authenticateUser(
  request: Request,
  env: AppEnv,
  deps: AuthDeps,
): Promise<Principal> {
  const url = new URL(request.url);
  if (isDevBypass(env, url)) return { kind: 'dev', email: 'dev@localhost' };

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
    // Token logowania przez IdP ma claim `email`; token service-token (np. dla pipeline'u) go nie ma
    // (https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/).
    // Endpointy uzytkownika wymagaja tozsamosci uzytkownika, wiec service token ich nie otwiera.
    if (typeof payload.email !== 'string' || payload.email === '') {
      throw new HttpError(401, 'unauthorized', 'Token nie identyfikuje uzytkownika.');
    }
    return { kind: 'user', email: payload.email };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    // celowo bez szczegolow (nie ujawniamy, co dokladnie bylo zle)
    throw new HttpError(401, 'unauthorized', 'Niewazny token Access.');
  }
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
