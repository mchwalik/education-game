import { env as workerEnv } from 'cloudflare:workers';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { _resetAuthCacheForTests } from '../src/auth';
import type { AppEnv } from '../src/env';
import { createHandler } from '../src/index';
import { uuidv7 } from '../src/http';

export const TEAM = 'testteam.cloudflareaccess.com';
export const AUD = 'test-aud-tag';
export const PIPELINE_TOKEN = 'test-pipeline-token-0123456789';
export const APP_ORIGIN = 'https://app.example.test';
export const BASE = 'https://api.example.test';

export const baseEnv = workerEnv as unknown as AppEnv;
export const envWith = (over: Partial<AppEnv>): AppEnv => ({ ...baseEnv, ...over }) as AppEnv;

export interface TestKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

export async function makeKey(kid: string): Promise<TestKey> {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  return { kid, privateKey, jwk: { ...jwk, kid, alg: 'RS256', use: 'sig' } };
}

export async function signToken(
  key: TestKey,
  opts: {
    aud?: string;
    iss?: string;
    expSec?: number;
    nowSec?: number;
    email?: string | null;
    commonName?: string;
  } = {},
): Promise<string> {
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  return new SignJWT(
    opts.email === null
      ? { common_name: opts.commonName ?? 'svc.access', sub: '' }
      : { email: opts.email ?? 'marcin@example.test' },
  )
    .setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setIssuer(opts.iss ?? `https://${TEAM}`)
    .setAudience(opts.aud ?? AUD)
    .setIssuedAt(now)
    .setExpirationTime(opts.expSec ?? now + 3600)
    .sign(key.privateKey);
}

export interface Harness {
  handle: (
    path: string,
    init?: RequestInit & { env?: AppEnv; origin?: string },
  ) => Promise<Response>;
  /** wywolania atrapy fetch (URL + init) */
  calls: { url: string; init?: RequestInit }[];
  setNow: (ms: number) => void;
  setJwks: (keys: TestKey[] | null) => void;
  setDispatch: (r: { status?: number; throws?: boolean }) => void;
  key: TestKey;
  authHeaders: (extra?: Record<string, string>) => Promise<Record<string, string>>;
  pipelineHeaders: (extra?: Record<string, string>) => Record<string, string>;
}

/** Zestaw testowy: handler z atrapa fetch (JWKS Access + GitHub API) i wlasnym zegarem. Zadnych prawdziwych polaczen. */
export async function harness(): Promise<Harness> {
  _resetAuthCacheForTests();
  const key = await makeKey('key-1');
  let jwks: TestKey[] | null = [key];
  let now = Date.now();
  let dispatch: { status?: number; throws?: boolean } = { status: 204 };
  const calls: Harness['calls'] = [];

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    if (url === `https://${TEAM}/cdn-cgi/access/certs`) {
      if (!jwks) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({ keys: jwks.map((k) => k.jwk) }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.startsWith('https://api.github.com/repos/')) {
      if (dispatch.throws) throw new TypeError('network down');
      return new Response(null, { status: dispatch.status ?? 204 });
    }
    throw new Error(`Nieoczekiwane wywolanie sieci w tescie: ${url}`);
  }) as typeof fetch;

  const handler = createHandler({ fetch: fakeFetch, now: () => now });
  return {
    calls,
    key,
    setNow: (ms) => {
      now = ms;
    },
    setJwks: (k) => {
      jwks = k;
    },
    setDispatch: (d) => {
      dispatch = d;
    },
    handle: (path, init = {}) => {
      const { env: e, origin, ...rest } = init;
      const headers = new Headers(rest.headers);
      if (origin) headers.set('origin', origin);
      return handler(
        new Request(path.startsWith('http') ? path : BASE + path, { ...rest, headers }),
        e ?? baseEnv,
      );
    },
    authHeaders: async (extra = {}) => ({
      'cf-access-jwt-assertion': await signToken(key, { nowSec: Math.floor(now / 1000) }),
      ...extra,
    }),
    pipelineHeaders: (extra = {}) => ({ authorization: `Bearer ${PIPELINE_TOKEN}`, ...extra }),
  };
}

export const newEvent = (over: Record<string, unknown> = {}) => ({
  event_id: uuidv7(),
  type: 'word_saved',
  ts: new Date().toISOString(),
  device_id: 'phone-1',
  book_id: 'gutenberg:45',
  payload: { item_id: 'en:cottage:noun#1' },
  ...over,
});

export const jsonBody = (v: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(v),
});
