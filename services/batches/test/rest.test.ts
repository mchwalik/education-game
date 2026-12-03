import { beforeEach, describe, expect, it } from 'vitest';
import { clearCache } from '../src/github';
import { AUTH, REST, progress, setup } from './helpers';

beforeEach(() => clearCache());

describe('POST /v1/books/<num>/progress', () => {
  it('przed startem uruchamia batch 2 (1 gotowy) z poprawnymi wejściami workflow', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'pending', 'pending', 'pending']);
    const res = await t.call(progress(t.book, null));
    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      book_id: `gutenberg:${t.book}`,
      k: 0,
      requested: [2],
      in_progress: [],
      limited: null,
    });
    const d = t.gh.dispatches();
    expect(d).toHaveLength(1);
    expect(d[0]!.url).toBe(
      'https://api.github.com/repos/octo/eg-test/actions/workflows/book.yml/dispatches',
    );
    expect(d[0]!.body).toEqual({
      ref: 'main',
      inputs: { book_id: `gutenberg:${t.book}`, batches: '2', mock: 'false' },
      return_run_details: true,
    });
    expect(d[0]!.headers.authorization).toBe('Bearer test-gh-token');
  });

  it('bezpiecznik: bez DISPATCH_MOCK="false" workflow dostaje mock=true', async () => {
    for (const v of [undefined, '', 'true', 'TAK']) {
      const t = setup({ DISPATCH_MOCK: v });
      t.gh.setManifest(t.book, ['ready', 'pending']);
      await t.call(progress(t.book, null));
      expect((t.gh.dispatches()[0]!.body as { inputs: { mock: string } }).inputs.mock).toBe('true');
    }
  });

  it('jest idempotentny: powtórzenie niczego nie uruchamia', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'pending', 'pending']);
    await t.call(progress(t.book, `g${t.book}:c01:s0010`));
    const res = await t.call(progress(t.book, `g${t.book}:c01:s0020`));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ requested: [], in_progress: [2, 3] });
    expect(t.gh.dispatches()).toHaveLength(1);
  });

  it('postęp do batcha 2 -> uruchamia 3-4 jednym przebiegiem', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'ready', 'pending', 'pending', 'pending']);
    await t.call(progress(t.book, null));
    const res = await t.call(progress(t.book, `g${t.book}:c02:s0100`));
    expect(await res.json()).toMatchObject({
      k: 2,
      window: [1, 2, 3, 4],
      requested: [3, 4],
    });
    expect(
      t.gh.dispatches().map((c) => (c.body as { inputs: { batches: string } }).inputs.batches),
    ).toEqual(['3-4']);
  });

  it('równoległe zgłoszenia: każdy batch uruchomiony dokładnie raz', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'ready', 'pending', 'pending']);
    const rs = await Promise.all(
      Array.from({ length: 8 }, () => t.call(progress(t.book, `g${t.book}:c02:s0005`))),
    );
    expect(rs.every((r) => r.status === 202)).toBe(true);
    const all = t.gh
      .dispatches()
      .flatMap((c) => (c.body as { inputs: { batches: string } }).inputs.batches);
    expect(all).toEqual(['3-4']);
  });

  it('nie uruchamia batchy ready ani processing (status z manifestu)', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'ready', 'processing', 'pending', 'ready']);
    const res = await t.call(progress(t.book, `g${t.book}:c02:s0001`));
    expect(await res.json()).toMatchObject({ requested: [4], in_progress: [3] });
  });

  it('błąd GitHuba -> 502 i zwolnienie blokady; ponowienie działa', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'pending']);
    t.gh.failNextDispatch = 1;
    const r1 = await t.call(progress(t.book, null));
    expect(r1.status).toBe(502);
    expect(await r1.json()).toMatchObject({ error: 'dispatch_failed' });
    const r2 = await t.call(progress(t.book, null));
    expect(r2.status).toBe(202);
    expect(await r2.json()).toMatchObject({ requested: [2], usage: { batches: 1, dispatches: 1 } });
  });

  it('zapamiętuje workflow_run_id, gdy GitHub zwraca 200', async () => {
    const t = setup();
    t.gh.dispatchStatus = 200;
    t.gh.setManifest(t.book, ['ready', 'pending']);
    const res = await t.call(progress(t.book, null));
    expect(await res.json()).toMatchObject({ runs: [{ range: '2', run_id: '1001' }] });
  });

  it('po wygaśnięciu blokady (batch wciąż pending) uruchamia ponownie', async () => {
    const t = setup({ LOCK_TTL_SECONDS: '600' });
    t.gh.setManifest(t.book, ['ready', 'pending']);
    await t.call(progress(t.book, null));
    t.clock.tick(5 * 60_000);
    await t.call(progress(t.book, null));
    expect(t.gh.dispatches()).toHaveLength(1);
    t.clock.tick(6 * 60_000);
    await t.call(progress(t.book, null));
    expect(t.gh.dispatches()).toHaveLength(2);
  });

  it('limit na wywołanie: najwyżej 3 batche, najwcześniejsze najpierw', async () => {
    const t = setup({ LOOKAHEAD: '6' });
    t.gh.setManifest(t.book, ['pending', 'pending', 'pending', 'pending', 'pending', 'pending']);
    const res = await t.call(progress(t.book, null));
    expect(await res.json()).toMatchObject({
      requested: [1, 2, 3],
      deferred: [4, 5, 6],
      limited: 'per_call',
    });
  });

  it('dzienny limit batchy (6) i kosztu', async () => {
    const t = setup({ MAX_BATCHES_PER_CALL: '10', LOOKAHEAD: '9' });
    t.gh.setManifest(t.book, Array(9).fill('pending'));
    const res = await t.call(progress(t.book, null));
    expect(await res.json()).toMatchObject({
      requested: [1, 2, 3, 4, 5, 6],
      deferred: [7, 8, 9],
      limited: 'daily_batches',
    });
    const t2 = setup({
      MAX_BATCHES_PER_CALL: '10',
      MAX_BATCHES_PER_DAY: '100',
      MAX_USD_PER_DAY: '1',
      EST_USD_PER_BATCH: '0.41',
      LOOKAHEAD: '3',
    });
    t2.gh.setManifest(t2.book, Array(5).fill('pending'));
    const r2 = await t2.call(progress(t2.book, null));
    expect(await r2.json()).toMatchObject({
      requested: [1, 2],
      limited: 'daily_usd',
      usage: { est_usd: 0.82 },
    });
  });

  it('nowa doba UTC zeruje limity', async () => {
    const t = setup({ MAX_BATCHES_PER_DAY: '1' });
    t.gh.setManifest(t.book, ['pending', 'pending', 'pending']);
    expect(await (await t.call(progress(t.book, null))).json()).toMatchObject({
      requested: [1],
      deferred: [2],
    });
    t.gh.setManifest(t.book, ['processing', 'pending', 'pending']);
    t.clock.tick(86_400_000);
    expect(await (await t.call(progress(t.book, null))).json()).toMatchObject({ requested: [2] });
  });

  it('dzienny limit uruchomień workflow (zakresy)', async () => {
    const t = setup({ MAX_DISPATCHES_PER_DAY: '1', MAX_BATCHES_PER_CALL: '10', LOOKAHEAD: '4' });
    t.gh.setManifest(t.book, ['pending', 'ready', 'pending', 'pending']);
    const res = await t.call(progress(t.book, null));
    expect(await res.json()).toMatchObject({
      requested: [1],
      deferred: [3, 4],
      limited: 'daily_dispatches',
    });
  });

  it('walidacja: książka spoza listy, zły sentence_id, zdanie innej książki, nieznane zdanie', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'pending']);
    expect((await t.call(progress('9999', null))).status).toBe(403);
    expect((await t.call(progress(t.book, 'abc'))).status).toBe(400);
    expect((await t.call(progress(t.book, 'g45:c01:s0001'))).status).toBe(400);
    const r = await t.call(progress(t.book, `g${t.book}:c09:s0001`));
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: 'unknown_sentence' });
    expect(t.gh.dispatches()).toHaveLength(0);
  });

  it('pusta lista dozwolonych książek = nic nie wolno', async () => {
    const t = setup({ ALLOWED_BOOKS: '' });
    t.gh.setManifest(t.book, ['pending']);
    expect((await t.call(progress(t.book, null))).status).toBe(403);
  });

  it('manifest bez batches -> 409', async () => {
    const t = setup();
    t.gh.files.set(`books/${t.book}/manifest.json`, JSON.stringify({ chapters: [] }));
    expect((await t.call(progress(t.book, null))).status).toBe(409);
  });

  it('brak manifestu (nowa książka) -> zleca batche 1-2 jednym przebiegiem, bez duplikatów', async () => {
    const t = setup();
    const res = await t.call(progress(t.book, null));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      bootstrap: true,
      k: 0,
      window: [1, 2, 3],
      requested: [1, 2, 3],
    });
    const d = t.gh.dispatches();
    expect(d).toHaveLength(1);
    expect(d[0]!.body).toMatchObject({
      ref: 'main',
      inputs: { book_id: `gutenberg:${t.book}`, batches: '1-3' },
    });
    // ponowne zgłoszenie (manifestu nadal brak, workflow jeszcze go nie zapisał) — blokada DO, nic nowego
    const again = await t.call(progress(t.book, `g${t.book}:c01:s0005`));
    expect(again.status).toBe(202);
    expect(await again.json()).toMatchObject({
      bootstrap: true,
      requested: [],
      in_progress: [1, 2, 3],
    });
    expect(t.gh.dispatches()).toHaveLength(1);
  });

  it('brak GITHUB_TOKEN -> 503', async () => {
    const t = setup({ GITHUB_TOKEN: '' });
    expect((await t.call(progress(t.book, null))).status).toBe(503);
  });
});

describe('GET manifest i batch', () => {
  it('zwraca manifest z gałęzi books, ETag i 304', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready']);
    const res = await t.call(new Request(`${REST}/v1/books/${t.book}/manifest`, { headers: AUTH }));
    expect(res.status).toBe(200);
    const etag = res.headers.get('etag')!;
    expect(await res.json()).toMatchObject({ batches_total: 1 });
    const c = t.gh.calls[0]!;
    expect(c.url).toBe(
      `https://api.github.com/repos/octo/eg-test/contents/books/${t.book}/manifest.json?ref=books`,
    );
    expect(c.headers.accept).toBe('application/vnd.github.raw+json');
    const r304 = await t.call(
      new Request(`${REST}/v1/books/${t.book}/manifest`, {
        headers: { ...AUTH, 'if-none-match': etag },
      }),
    );
    expect(r304.status).toBe(304);
  });

  it('batch: NNN.json, cache w pamięci, 404 gdy brak', async () => {
    const t = setup();
    t.gh.files.set(`books/${t.book}/batches/003.json`, '{"batch":3}');
    const r = await t.call(new Request(`${REST}/v1/books/${t.book}/batches/3`, { headers: AUTH }));
    expect(await r.text()).toBe('{"batch":3}');
    await t.call(new Request(`${REST}/v1/books/${t.book}/batches/3`, { headers: AUTH }));
    expect(t.gh.calls).toHaveLength(1);
    expect(
      (await t.call(new Request(`${REST}/v1/books/${t.book}/batches/4`, { headers: AUTH }))).status,
    ).toBe(404);
    expect(
      (await t.call(new Request(`${REST}/v1/books/${t.book}/batches/0`, { headers: AUTH }))).status,
    ).toBe(400);
    expect(
      (await t.call(new Request(`${REST}/v1/books/${t.book}/batches/..%2Fx`, { headers: AUTH })))
        .status,
    ).toBe(400);
  });
});

describe('dostęp i nadużycia (REST)', () => {
  it('bez tokenu 401, bez REST_TOKEN 503, zdrowie bez tokenu', async () => {
    const t = setup();
    expect((await t.call(new Request(`${REST}/v1/books/${t.book}/manifest`))).status).toBe(401);
    expect((await t.call(new Request(`${REST}/v1/health`))).status).toBe(200);
    const t2 = setup({ REST_TOKEN: '' });
    expect(
      (await t2.call(new Request(`${REST}/v1/books/${t2.book}/manifest`, { headers: AUTH })))
        .status,
    ).toBe(503);
  });

  it('CORS tylko dla dozwolonych originów', async () => {
    const t = setup();
    const ok = await t.call(
      new Request(`${REST}/v1/books/${t.book}/progress`, {
        method: 'OPTIONS',
        headers: { origin: 'https://app.example.test' },
      }),
    );
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://app.example.test');
    const bad = await t.call(
      new Request(`${REST}/v1/books/${t.book}/progress`, {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.test' },
      }),
    );
    expect(bad.status).toBe(403);
    const badGet = await t.call(
      new Request(`${REST}/v1/books/${t.book}/manifest`, {
        headers: { ...AUTH, origin: 'https://evil.test' },
      }),
    );
    expect(badGet.status).toBe(403);
  });

  it('limit zapytań na IP', async () => {
    const t = setup({ RATE_PER_IP_PER_MIN: '2' });
    t.gh.setManifest(t.book, ['ready']);
    const ip = '198.51.100.77';
    expect((await t.call(progress(t.book, null, ip))).status).toBe(202);
    expect((await t.call(progress(t.book, null, ip))).status).toBe(202);
    const r = await t.call(progress(t.book, null, ip));
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBeTruthy();
    expect((await t.call(progress(t.book, null, '198.51.100.78'))).status).toBe(202);
    t.clock.tick(60_000);
    expect((await t.call(progress(t.book, null, ip))).status).toBe(202);
  });

  it('za duże body -> 413', async () => {
    const t = setup();
    const r = await t.call(
      new Request(`${REST}/v1/books/${t.book}/progress`, {
        method: 'POST',
        headers: AUTH,
        body: 'x'.repeat(20000),
      }),
    );
    expect(r.status).toBe(413);
  });
});
