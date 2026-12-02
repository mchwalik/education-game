import { describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import {
  AUD,
  PIPELINE_TOKEN,
  TEAM,
  baseEnv,
  envWith,
  harness,
  makeKey,
  signToken,
} from './helpers';

describe('bramka uzytkownika (Cloudflare Access JWT)', () => {
  it('odrzuca zadanie bez tokenu (401) na wszystkich endpointach uzytkownika', async () => {
    const h = await harness();
    const targets: [string, string][] = [
      ['GET', '/v1/events'],
      ['POST', '/v1/events'],
      ['GET', '/v1/books'],
      ['POST', '/v1/books'],
      ['GET', '/v1/books/gutenberg:45'],
      ['GET', '/v1/books/gutenberg:45/manifest'],
      ['GET', '/v1/books/gutenberg:45/chapters/1'],
      ['GET', '/v1/audio/g45:c04:s0072'],
      ['PUT', '/v1/audio/g45:c04:s0072'],
    ];
    for (const [method, path] of targets) {
      const res = await h.handle(path, { method });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('przyjmuje poprawny token', async () => {
    const h = await harness();
    const res = await h.handle('/v1/books', { headers: await h.authHeaders() });
    expect(res.status).toBe(200);
  });

  it('odrzuca zla audience, zly issuer, token wygasly, obcy klucz i HS256', async () => {
    const h = await harness();
    const now = Math.floor(Date.now() / 1000);
    const other = await makeKey('key-1'); // ten sam kid, inny klucz prywatny
    const hs = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', kid: 'key-1' })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .setExpirationTime(now + 600)
      .sign(new TextEncoder().encode('0123456789abcdef0123456789abcdef'));
    const tokens: Record<string, string> = {
      'zla audience': await signToken(h.key, { aud: 'inna-aplikacja' }),
      'zly issuer': await signToken(h.key, { iss: 'https://obcy.cloudflareaccess.com' }),
      wygasly: await signToken(h.key, { nowSec: now - 7200, expSec: now - 3600 }),
      'obcy klucz': await signToken(other),
      hs256: hs,
      smieci: 'to.nie.jest-jwt',
    };
    for (const [name, token] of Object.entries(tokens)) {
      const res = await h.handle('/v1/books', { headers: { 'cf-access-jwt-assertion': token } });
      expect(res.status, name).toBe(401);
    }
  });

  it('token service-token (bez claimu email) nie otwiera endpointow uzytkownika', async () => {
    const h = await harness();
    const svc = await signToken(h.key, { email: null });
    const res = await h.handle('/v1/books', { headers: { 'cf-access-jwt-assertion': svc } });
    expect(res.status).toBe(401);
  });

  it('rotacja kluczy: nieznany kid odswieza JWKS, ale nie czesciej niz cooldown', async () => {
    const h = await harness();
    const t0 = 1_800_000_000_000;
    h.setNow(t0);
    const ok = await h.handle('/v1/books', { headers: await h.authHeaders() });
    expect(ok.status).toBe(200);
    const certsCalls = () => h.calls.filter((c) => c.url.endsWith('/cdn-cgi/access/certs')).length;
    expect(certsCalls()).toBe(1);

    // drugi token tym samym kluczem: z cache, bez nowego pobrania
    await h.handle('/v1/books', { headers: await h.authHeaders() });
    expect(certsCalls()).toBe(1);

    // nowy klucz (rotacja po stronie Access): zaraz po pobraniu cooldown blokuje odswiezenie -> 401
    const rotated = await makeKey('key-2');
    h.setJwks([h.key, rotated]);
    const tok = await signToken(rotated, { nowSec: Math.floor(t0 / 1000) });
    expect(
      (await h.handle('/v1/books', { headers: { 'cf-access-jwt-assertion': tok } })).status,
    ).toBe(401);
    expect(certsCalls()).toBe(1);

    // po cooldownie: odswiezenie i sukces
    h.setNow(t0 + 60_000);
    const tok2 = await signToken(rotated, { nowSec: Math.floor((t0 + 60_000) / 1000) });
    expect(
      (await h.handle('/v1/books', { headers: { 'cf-access-jwt-assertion': tok2 } })).status,
    ).toBe(200);
    expect(certsCalls()).toBe(2);
  });

  it('503 gdy nie mozna pobrac kluczy Access i brak cache', async () => {
    const h = await harness();
    h.setJwks(null);
    const res = await h.handle('/v1/books', { headers: await h.authHeaders() });
    expect(res.status).toBe(503);
    expect((await res.json<{ error: string }>()).error).toBe('auth_unavailable');
  });

  it('fail closed: brak ACCESS_AUD / ACCESS_TEAM_DOMAIN -> 503, nigdy dostep', async () => {
    const h = await harness();
    const headers = await h.authHeaders();
    expect(
      (await h.handle('/v1/books', { headers, env: envWith({ ACCESS_AUD: undefined }) })).status,
    ).toBe(503);
    expect(
      (await h.handle('/v1/books', { headers, env: envWith({ ACCESS_TEAM_DOMAIN: '' }) })).status,
    ).toBe(503);
  });

  it('DEV_BYPASS_AUTH=1 dziala tylko na localhost', async () => {
    const h = await harness();
    const dev = envWith({ DEV_BYPASS_AUTH: '1' });
    expect((await h.handle('http://localhost:8787/v1/books', { env: dev })).status).toBe(200);
    expect((await h.handle('http://127.0.0.1:8787/v1/books', { env: dev })).status).toBe(200);
    // ta sama flaga na prawdziwej domenie nie otwiera bramki
    expect((await h.handle('https://api.example.test/v1/books', { env: dev })).status).toBe(401);
    // bez flagi localhost tez wymaga tokenu
    expect((await h.handle('http://localhost:8787/v1/books')).status).toBe(401);
    // flaga inna niz "1"
    expect(
      (
        await h.handle('http://localhost:8787/v1/books', {
          env: envWith({ DEV_BYPASS_AUTH: 'true' }),
        })
      ).status,
    ).toBe(401);
  });

  it("DEV_BYPASS_AUTH nie wylacza tokenu pipeline'u", async () => {
    const h = await harness();
    const dev = envWith({ DEV_BYPASS_AUTH: '1' });
    const res = await h.handle('http://localhost:8787/v1/books/gutenberg:45/status', {
      method: 'POST',
      env: dev,
      body: '{}',
    });
    expect(res.status).toBe(401);
  });
});

describe('lista dozwolonych e-maili (ALLOWED_EMAILS)', () => {
  it('e-mail spoza listy -> 403, nawet z poprawnym JWT', async () => {
    const h = await harness();
    const tok = await signToken(h.key, { email: 'obcy@example.test' });
    const res = await h.handle('/v1/books', { headers: { 'cf-access-jwt-assertion': tok } });
    expect(res.status).toBe(403);
  });

  it('porownanie bez rozroznienia wielkosci liter; lista po przecinku/spacji', async () => {
    const h = await harness();
    const env = envWith({ ALLOWED_EMAILS: 'inny@example.test, MARCIN@Example.Test' });
    const res = await h.handle('/v1/books', { headers: await h.authHeaders(), env });
    expect(res.status).toBe(200);
  });

  it('fail closed: pusta lub brakujaca lista -> 503 (produkcja), nie dostep', async () => {
    const h = await harness();
    const headers = await h.authHeaders();
    for (const v of [undefined, '', '  , ']) {
      const res = await h.handle('/v1/books', { headers, env: envWith({ ALLOWED_EMAILS: v }) });
      expect(res.status, JSON.stringify(v)).toBe(503);
    }
  });

  it('tryb dev (localhost) nie wymaga listy', async () => {
    const h = await harness();
    const env = envWith({ DEV_BYPASS_AUTH: '1', ALLOWED_EMAILS: undefined });
    expect((await h.handle('http://localhost:8787/v1/books', { env })).status).toBe(200);
  });
});

describe("bramka pipeline'u (PIPELINE_TOKEN)", () => {
  const paths: [string, string][] = [
    ['PUT', '/v1/books/gutenberg:45/manifest'],
    ['PUT', '/v1/books/gutenberg:45/chapters/1'],
    ['POST', '/v1/books/gutenberg:45/status'],
  ];

  it('odrzuca brak tokenu, zly token i token uzytkownika (JWT Access)', async () => {
    const h = await harness();
    for (const [method, path] of paths) {
      expect(
        (await h.handle(path, { method, body: '{}' })).status,
        `${method} ${path} bez tokenu`,
      ).toBe(401);
      expect(
        (
          await h.handle(path, {
            method,
            body: '{}',
            headers: { authorization: 'Bearer zly-token' },
          })
        ).status,
      ).toBe(401);
      expect(
        (await h.handle(path, { method, body: '{}', headers: { authorization: PIPELINE_TOKEN } }))
          .status,
        'bez schematu Bearer',
      ).toBe(401);
      expect(
        (await h.handle(path, { method, body: '{}', headers: await h.authHeaders() })).status,
        'sam JWT uzytkownika',
      ).toBe(401);
    }
  });

  it('503 gdy PIPELINE_TOKEN nie jest ustawiony (nigdy otwarte)', async () => {
    const h = await harness();
    for (const empty of [undefined, '']) {
      const res = await h.handle('/v1/books/gutenberg:45/status', {
        method: 'POST',
        body: '{}',
        env: envWith({ PIPELINE_TOKEN: empty }),
        headers: { authorization: 'Bearer ' },
      });
      expect(res.status).toBe(503);
    }
  });

  it('poprawny token przechodzi bramke (404 bo ksiazki nie ma, nie 401)', async () => {
    const h = await harness();
    const res = await h.handle('/v1/books/gutenberg:999/status', {
      method: 'POST',
      body: '{}',
      headers: h.pipelineHeaders(),
    });
    expect(res.status).toBe(404);
    expect(baseEnv.PIPELINE_TOKEN).toBe(PIPELINE_TOKEN);
  });
});

describe('health i CORS', () => {
  it('GET /v1/health jest otwarty', async () => {
    const h = await harness();
    const res = await h.handle('/v1/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, service: 'eg-api' });
  });

  it('CORS tylko dla APP_ORIGIN', async () => {
    const h = await harness();
    const headers = await h.authHeaders();
    const good = await h.handle('/v1/books', { headers, origin: 'https://app.example.test' });
    expect(good.headers.get('access-control-allow-origin')).toBe('https://app.example.test');
    const evil = await h.handle('/v1/books', { headers, origin: 'https://evil.example.test' });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
    const none = await h.handle('/v1/books', { headers });
    expect(none.headers.get('access-control-allow-origin')).toBeNull();

    const pfOk = await h.handle('/v1/events', {
      method: 'OPTIONS',
      origin: 'https://app.example.test',
    });
    expect(pfOk.status).toBe(204);
    expect(pfOk.headers.get('access-control-allow-origin')).toBe('https://app.example.test');
    const pfBad = await h.handle('/v1/events', {
      method: 'OPTIONS',
      origin: 'https://evil.example.test',
    });
    expect(pfBad.status).toBe(403);
    // bez APP_ORIGIN nie ma CORS wcale
    const noCfg = await h.handle('/v1/health', {
      origin: 'https://app.example.test',
      env: envWith({ APP_ORIGIN: undefined }),
    });
    expect(noCfg.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('nieznana sciezka 404, zla metoda 405', async () => {
    const h = await harness();
    expect((await h.handle('/v1/nie-ma')).status).toBe(404);
    expect((await h.handle('/v1/health', { method: 'DELETE' })).status).toBe(405);
  });
});
