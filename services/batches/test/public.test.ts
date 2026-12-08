import { beforeEach, describe, expect, it } from 'vitest';
import { clearCache } from '../src/github';
import { GUTENDEX_URL } from '../src/books';
import type { AppEnv } from '../src/env';
import { makeManifest, setup, REST, DAY, type Status } from './helpers';
import { hashId } from '../src/public';
import type { Coordinator } from '../src/coordinator';

beforeEach(() => clearCache());

const DEV_A = 'a3bb189e-8bf9-4888-9912-ace4e6543002';
const DEV_B = 'b3bb189e-8bf9-4888-9912-ace4e6543002';
const DEV_C = 'c3bb189e-8bf9-4888-9912-ace4e6543002';
const IP = '203.0.113.7';

type T = ReturnType<typeof setup>;

/** Dodatkowe numery książek (inny zakres niż setup(), więc bez kolizji z innymi testami). */
function extra(t: T, i: number): string {
  return String(Number(t.book) + 6_000_000 + i * 1000);
}
function allow(t: T, ...books: string[]) {
  t.env.ALLOWED_BOOKS = ['45', t.book, ...books].join(',');
}

function pub(
  path: string,
  o: {
    device?: string | null;
    ip?: string;
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = { 'cf-connecting-ip': o.ip ?? IP, ...(o.headers ?? {}) };
  if (o.device !== null && o.device !== undefined) headers['x-eg-device'] = o.device;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${REST}/p/v1${path}`, {
    method: o.method ?? 'GET',
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
}
const post = (book: string, device: string | null, ip = IP, sid: string | null = null) =>
  pub(`/books/${book}/progress`, { method: 'POST', device, ip, body: { sentence_id: sid } });

function setTitled(
  t: T,
  book: string,
  statuses: Status[],
  title = 'Test Book',
  author = 'Test Author',
) {
  const m = makeManifest(book, statuses) as Record<string, unknown>;
  m.book = { book_id: `gutenberg:${book}`, title, author };
  t.gh.files.set(`books/${book}/manifest.json`, JSON.stringify(m));
}

describe('/p/v1 — podstawy i walidacja urządzenia', () => {
  it('health: no-store, bez limitów i urządzenia', async () => {
    const t = setup();
    const r = await t.call(pub('/health'));
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await r.json()).toMatchObject({ ok: true, service: 'eg-batches' });
  });

  it('nieznana ścieżka -> 404 JSON, zła metoda -> 405', async () => {
    const t = setup();
    const r = await t.call(pub('/nic'));
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ error: 'not_found' });
    expect((await t.call(new Request(`${REST}/p/v2/catalog`))).status).toBe(404);
    const m = await t.call(pub('/catalog', { method: 'POST', body: {} }));
    expect(m.status).toBe(405);
    expect(m.headers.get('allow')).toBe('GET');
    const g = await t.call(pub(`/books/${t.book}/progress`));
    expect(g.status).toBe(405);
  });

  it('POST wymaga X-EG-Device (uuid v4); zły format = 400 także dla GET', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'pending']);
    const none = await t.call(post(t.book, null));
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ error: 'device_required' });
    for (const bad of [
      'abc',
      '12345678-1234-1234-1234-123456789012',
      'a3bb189e-8bf9-3888-9912-ace4e6543002',
      'x'.repeat(64),
    ]) {
      const r = await t.call(post(t.book, bad));
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: 'bad_device' });
    }
    expect((await t.call(pub('/limits', { device: 'zly' }))).status).toBe(400);
    expect((await t.call(pub('/limits'))).status).toBe(200); // GET bez nagłówka — wolno
    expect(t.gh.dispatches()).toHaveLength(0);
  });

  it('uuid z wielkich liter jest normalizowany (to samo urządzenie)', async () => {
    // limity kosztu jak w produkcji (wrangler.toml), żeby test dotyczył limitu urządzenia, a nie dziennego budżetu
    const t = setup({
      MAX_BATCHES_PER_DAY: '40',
      MAX_DISPATCHES_PER_DAY: '40',
      MAX_USD_PER_DAY: '15',
    });
    const bs = [1, 2, 3, 4].map((i) => extra(t, i));
    allow(t, ...bs);
    expect((await t.call(post(bs[0]!, DEV_A.toUpperCase()))).status).toBe(202);
    expect((await t.call(post(bs[1]!, DEV_A))).status).toBe(202);
    expect((await t.call(post(bs[2]!, DEV_A))).status).toBe(202);
    // czwarty nowy tytuł tego samego urządzenia (limit 3/dobę) — pod wielkimi literami to to samo urządzenie
    const r = await t.call(post(bs[3]!, DEV_A.toUpperCase()));
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: 'limit_device_new_titles' });
  });
});

describe('/p/v1/books/{num}/progress — limity nowych tytułów', () => {
  it('nowy tytuł: zlecono batche startowe 1-3; limit na urządzenie (3/dobę) i kod 429 z retry-after', async () => {
    // limity kosztu jak w produkcji (wrangler.toml): test sprawdza limit urządzenia, nie dzienny budżet batchy
    const t = setup({
      MAX_BATCHES_PER_DAY: '40',
      MAX_DISPATCHES_PER_DAY: '40',
      MAX_USD_PER_DAY: '15',
    });
    const bs = [1, 2, 3, 4].map((i) => extra(t, i));
    allow(t, ...bs);
    const r1 = await t.call(post(bs[0]!, DEV_A));
    expect(r1.status).toBe(202);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    expect(await r1.json()).toMatchObject({ bootstrap: true, requested: [1, 2, 3] });
    expect((await t.call(post(bs[1]!, DEV_A))).status).toBe(202);
    expect((await t.call(post(bs[2]!, DEV_A))).status).toBe(202);
    const r4 = await t.call(post(bs[3]!, DEV_A));
    expect(r4.status).toBe(429);
    expect(await r4.json()).toMatchObject({
      error: 'limit_device_new_titles',
      details: { device: { new_titles_today: 3, new_titles_max: 3 } },
    });
    expect(Number(r4.headers.get('retry-after'))).toBeGreaterThan(0);
    // inne urządzenie, ten sam tytuł (już zlecony dziś, w tym IP): wolno, bo nie jest to nowy tytuł
    expect((await t.call(post(bs[1]!, DEV_B))).status).toBe(202);
  });

  it('powtórzenie tego samego (urządzenie, tytuł) nie zużywa limitu ani nie dubluje zleceń', async () => {
    const t = setup();
    const b1 = extra(t, 1);
    allow(t, b1);
    await t.call(post(b1, DEV_A));
    const again = await t.call(post(b1, DEV_A));
    expect(again.status).toBe(202);
    expect(await again.json()).toMatchObject({ requested: [] });
    expect(t.gh.dispatches()).toHaveLength(1);
    const lim = await (await t.call(pub('/limits', { device: DEV_A }))).json();
    expect(lim).toMatchObject({ device: { new_titles_today: 1, new_titles_max: 3 } });
  });

  it('kontynuacja książki z manifestem i książki już zleconej przez kogoś NIE zużywa limitu', async () => {
    const t = setup({ LOOKAHEAD: '3' });
    const fresh = extra(t, 1);
    const fresh2 = extra(t, 2);
    allow(t, fresh, fresh2);
    t.gh.setManifest(t.book, ['ready', 'pending', 'pending', 'pending']);
    // urządzenie A zużywa swój limit na fresh
    expect((await t.call(post(fresh, DEV_A))).status).toBe(202);
    // ... a mimo to czyta książkę z manifestem
    const c = await t.call(post(t.book, DEV_A, IP, `g${t.book}:c01:s0010`));
    expect(c.status).toBe(202);
    expect(await c.json()).toMatchObject({ k: 1, requested: [2, 3, 4] });
    // urządzenie B dołącza do książki, którą ktoś już zlecił (bez manifestu) — bez limitu
    const j = await t.call(post(fresh, DEV_B));
    expect(j.status).toBe(202);
    expect(await (await t.call(pub('/limits', { device: DEV_B }))).json()).toMatchObject({
      device: { new_titles_today: 0 },
    });
    void fresh2;
  });

  it('limit na IP (3/dobę) niezależnie od urządzeń; inny IP przechodzi', async () => {
    const t = setup({
      PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY: '10',
      PUBLIC_NEW_TITLES_PER_IP_PER_DAY: '2',
    });
    const bs = [1, 2, 3, 4].map((i) => extra(t, i));
    allow(t, ...bs);
    const uuid = (n: number) => `d3bb189e-8bf9-4888-9912-ace4e65430${String(10 + n)}`;
    expect((await t.call(post(bs[0]!, uuid(1)))).status).toBe(202);
    expect((await t.call(post(bs[1]!, uuid(2)))).status).toBe(202);
    const r = await t.call(post(bs[2]!, uuid(3)));
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: 'limit_ip_new_titles' });
    expect((await t.call(post(bs[2]!, uuid(3), '198.51.100.9'))).status).toBe(202);
    // tytuł, który to IP już zamówiło, nie zwiększa jego licznika
    expect((await t.call(post(bs[0]!, uuid(4)))).status).toBe(202);
  });

  it('limit globalny nowych tytułów na dobę; nowa doba UTC go zeruje', async () => {
    const t = setup({
      PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY: '10',
      PUBLIC_NEW_TITLES_PER_IP_PER_DAY: '10',
      PUBLIC_MAX_NEW_TITLES_PER_DAY: '2',
      MAX_BATCHES_PER_DAY: '100',
      MAX_DISPATCHES_PER_DAY: '100',
      MAX_USD_PER_DAY: '1000',
    });
    const bs = [1, 2, 3].map((i) => extra(t, i));
    allow(t, ...bs);
    expect((await t.call(post(bs[0]!, DEV_A, '192.0.2.1'))).status).toBe(202);
    expect((await t.call(post(bs[1]!, DEV_B, '192.0.2.2'))).status).toBe(202);
    const r = await t.call(post(bs[2]!, DEV_C, '192.0.2.3'));
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: 'limit_global_new_titles' });
    const lim = (await (await t.call(pub('/limits', { device: DEV_C }))).json()) as {
      global: { new_titles_today: number; new_titles_max: number };
    };
    expect(lim.global).toMatchObject({ new_titles_today: 2, new_titles_max: 2 });
    t.clock.tick(86_400_000);
    expect((await t.call(post(bs[2]!, DEV_C, '192.0.2.3'))).status).toBe(202);
  });

  it('nieudane zlecenie (błąd GitHuba) zwraca limit nowego tytułu', async () => {
    const t = setup();
    const b1 = extra(t, 1);
    allow(t, b1);
    t.gh.failNextDispatch = 1;
    const bad = await t.call(post(b1, DEV_A));
    expect(bad.status).toBe(502);
    expect(await (await t.call(pub('/limits', { device: DEV_A }))).json()).toMatchObject({
      device: { new_titles_today: 0 },
    });
    expect((await t.call(post(b1, DEV_A))).status).toBe(202);
  });

  it('dzienny limit kosztu (nic nie uruchomiono) zwraca limit nowego tytułu', async () => {
    const t = setup({ MAX_BATCHES_PER_DAY: '0' });
    const b1 = extra(t, 1);
    allow(t, b1);
    const r = await t.call(post(b1, DEV_A));
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ requested: [], limited: 'daily_batches' });
    expect(await (await t.call(pub('/limits', { device: DEV_A }))).json()).toMatchObject({
      device: { new_titles_today: 0 },
    });
  });

  it('walidacja: zły sentence_id i książka spoza listy nie zużywają limitu', async () => {
    const t = setup();
    const b1 = extra(t, 1);
    allow(t, b1);
    const bad = await t.call(
      pub(`/books/${b1}/progress`, { method: 'POST', device: DEV_A, body: { sentence_id: 'xx' } }),
    );
    expect(bad.status).toBe(400);
    expect((await t.call(post('9999999', DEV_A))).status).toBe(403);
    expect((await t.call(post('abc', DEV_A))).status).toBe(400);
    expect(await (await t.call(pub('/limits', { device: DEV_A }))).json()).toMatchObject({
      device: { new_titles_today: 0 },
    });
    expect(t.gh.dispatches()).toHaveLength(0);
  });
});

describe('/p/v1 — rate per IP i limits', () => {
  it('rate per IP: po przekroczeniu 429 rate_limited + Retry-After; health i inny IP bez wpływu', async () => {
    const t = setup({ PUBLIC_RATE_PER_IP_PER_MIN: '3' });
    for (let i = 0; i < 3; i++) expect((await t.call(pub('/limits'))).status).toBe(200);
    const r = await t.call(pub('/limits'));
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: 'rate_limited' });
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await t.call(pub('/health'))).status).toBe(200);
    expect((await t.call(pub('/limits', { ip: '198.51.100.77' }))).status).toBe(200);
    t.clock.tick(61_000);
    expect((await t.call(pub('/limits'))).status).toBe(200);
  });

  it('limits: kształt z kontraktu i no-store', async () => {
    const t = setup({ MAX_USD_PER_DAY: '15' });
    const r = await t.call(pub('/limits', { device: DEV_A }));
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toMatchObject({
      device: { new_titles_today: 0, new_titles_max: 3 },
      global: { usd_today: 0, usd_max: 15 },
    });
  });
});

describe('/p/v1 — manifest, batche, cache', () => {
  it('manifest: public max-age=15 + ETag + 304; brak manifestu = 404 no-store', async () => {
    const t = setup();
    allow(t, extra(t, 3));
    t.gh.setManifest(t.book, ['ready', 'pending']);
    const r = await t.call(pub(`/books/${t.book}/manifest`));
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=15');
    const etag = r.headers.get('etag')!;
    expect(etag).toBeTruthy();
    expect(await r.json()).toMatchObject({ batches_total: 2 });
    const r304 = await t.call(
      pub(`/books/${t.book}/manifest`, { headers: { 'if-none-match': etag } }),
    );
    expect(r304.status).toBe(304);
    expect(r304.headers.get('cache-control')).toBe('public, max-age=15');
    const nf = await t.call(pub(`/books/${extra(t, 3)}/manifest`));
    expect(nf.status).toBe(404);
    expect(nf.headers.get('cache-control')).toBe('no-store');
  });

  it('batch ready: immutable + ETag + 304; processing/pending/brak = 404; zły numer = 400', async () => {
    const t = setup();
    allow(t, extra(t, 3));
    t.gh.setManifest(t.book, ['ready', 'processing', 'pending']);
    for (const n of [1, 2, 3]) t.gh.files.set(`books/${t.book}/batches/00${n}.json`, `{"n":${n}}`);
    const ok = await t.call(pub(`/books/${t.book}/batches/1`));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await ok.json()).toEqual({ n: 1 });
    const etag = ok.headers.get('etag')!;
    expect(
      (await t.call(pub(`/books/${t.book}/batches/1`, { headers: { 'if-none-match': etag } })))
        .status,
    ).toBe(304);
    for (const n of [2, 3, 7]) {
      const r = await t.call(pub(`/books/${t.book}/batches/${n}`));
      expect(r.status).toBe(404);
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(await r.json()).toMatchObject({ error: 'batch_not_found' });
    }
    expect((await t.call(pub(`/books/${t.book}/batches/0`))).status).toBe(400);
    expect((await t.call(pub(`/books/${t.book}/batches/abc`))).status).toBe(400);
    expect((await t.call(pub(`/books/${extra(t, 3)}/batches/1`))).status).toBe(404);
  });
});

describe('/p/v1/catalog', () => {
  it('lektury z >= 1 gotowym batchem; metadane z manifestu; public max-age=300', async () => {
    const t = setup();
    const b2 = extra(t, 1);
    const b3 = extra(t, 2);
    const b4 = extra(t, 3);
    allow(t, b2, b3, b4);
    setTitled(t, t.book, ['ready', 'ready', 'pending', 'pending'], 'Zeta Book', 'Ann Author');
    setTitled(t, b2, ['ready', 'pending'], 'Alpha Book', 'Bob Writer');
    setTitled(t, b3, ['pending', 'pending'], 'Nothing Ready Yet', 'X');
    // b4: brak manifestu
    const r = await t.call(pub('/catalog'));
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=300');
    const j = (await r.json()) as { books: Record<string, unknown>[]; generated_at: string };
    expect(Date.parse(j.generated_at)).toBe(t.clock.now);
    expect(j.books.map((b) => b.num)).toEqual([b2, t.book]); // alfabetycznie po tytule
    expect(j.books[1]).toEqual({
      num: t.book,
      title: 'Zeta Book',
      author: 'Ann Author',
      batches_ready: 2,
      batches_total: 4,
      progress_pct: expect.any(Number),
      lang: 'en',
    });
    expect(j.books[0]).toMatchObject({
      title: 'Alpha Book',
      batches_ready: 1,
      batches_total: 2,
      lang: 'en',
    });
  });

  it('źródła kandydatów: podkatalogi gałęzi books (OPEN_BOOKS) i książki zlecone przez Worker; bez OPEN_BOOKS tylko ALLOWED', async () => {
    const closed = setup();
    const listed = extra(closed, 1);
    setTitled(closed, listed, ['ready'], 'Listed Only');
    setTitled(closed, closed.book, ['ready'], 'Allowed');
    const rc = (await (await closed.call(pub('/catalog'))).json()) as { books: { num: string }[] };
    expect(rc.books.map((b) => b.num)).toEqual([closed.book]);

    const t = setup({ OPEN_BOOKS: 'true' });
    const dirBook = extra(t, 1);
    const knownBook = extra(t, 2);
    setTitled(t, dirBook, ['ready', 'pending'], 'From Branch Listing');
    setTitled(t, knownBook, ['ready'], 'Known By Worker');
    // knownBook trafia do requests: zlecenie przez publiczne API (książka bez manifestu na początku nie jest tu potrzebna —
    // wystarczy zlecić batch książki, która ma manifest z pending)
    t.gh.files.delete(`books/${knownBook}/manifest.json`);
    allow(t, knownBook);
    await t.call(post(knownBook, DEV_A));
    setTitled(t, knownBook, ['ready'], 'Known By Worker');
    t.gh.listFails = false;
    let nums: string[] = [];
    for (let i = 0; i < 15 && !(nums.includes(dirBook) && nums.includes(knownBook)); i++) {
      t.clock.tick(1);
      const j = (await (await t.call(pub('/catalog'))).json()) as { books: { num: string }[] };
      nums = j.books.map((b) => b.num);
    }
    expect(nums).toContain(dirBook);
    expect(nums).toContain(knownBook);
  });

  it('awaria listingu GitHuba nie psuje katalogu (zostają książki znane)', async () => {
    const t = setup();
    setTitled(t, t.book, ['ready', 'pending'], 'Still Here');
    t.gh.listFails = true;
    const r = await t.call(pub('/catalog'));
    expect(r.status).toBe(200);
    expect(((await r.json()) as { books: unknown[] }).books).toHaveLength(1);
  });
});

describe('/p/v1/search', () => {
  it('q < 2 znaki = 400; wynik Gutendex z cache public max-age=3600', async () => {
    const t = setup();
    expect((await t.call(pub('/search?q=a'))).status).toBe(400);
    expect((await t.call(pub('/search'))).status).toBe(400);
    t.gh.ext.set(`${GUTENDEX_URL}?languages=en&search=alice`, [
      200,
      JSON.stringify({
        results: [
          {
            id: 11,
            title: 'Alice in Wonderland',
            authors: [{ name: 'Carroll, Lewis' }],
            languages: ['en'],
            download_count: 9,
            media_type: 'Text',
          },
        ],
      }),
    ]);
    const r = await t.call(pub('/search?q=alice'));
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(await r.json()).toMatchObject({
      source: 'gutendex',
      hits: [{ num: '11', title: 'Alice in Wonderland' }],
    });
  });
});

describe('istniejące trasy bez zmian', () => {
  it('/v1 nadal wymaga Bearer, a nieznane ścieżki poza /p/ dają JSON 404', async () => {
    const t = setup();
    expect((await t.call(new Request(`${REST}/v1/books/${t.book}/manifest`))).status).toBe(401);
    expect((await t.call(new Request(`${REST}/index.html`))).status).toBe(404);
    const e: AppEnv = t.env;
    expect(e.REST_TOKEN).toBeTruthy();
  });
});

describe('/p/v1 — retencja i skróty identyfikatorów', () => {
  const coordOf = (t: T) =>
    t.env.COORD.get(t.env.COORD.idFromName('global')) as DurableObjectStub<Coordinator>;

  it('do Coordinatora trafia skrót SHA-256, nie surowy uuid ani IP; limity działają dalej', async () => {
    const t = setup();
    const b1 = extra(t, 1);
    allow(t, b1);
    expect((await t.call(post(b1, DEV_A))).status).toBe(202);
    const h = await hashId('dev', DEV_A);
    expect(h).toMatch(/^[0-9a-f]{32}$/);
    expect(h).not.toContain(DEV_A);
    expect(await hashId('dev', DEV_A, 'inna-sol')).not.toBe(h);
    expect(await hashId('ip', DEV_A)).not.toBe(h);
    const c = coordOf(t);
    const u = await c.titleUsage(h, await hashId('ip', IP), t.clock.now);
    expect(u).toMatchObject({ device: 1, ip: 1 });
    // surowy identyfikator nie jest znany liczniku
    expect((await c.titleUsage(DEV_A, IP, t.clock.now)).device).toBe(0);
    const lim = await (await t.call(pub('/limits', { device: DEV_A }))).json();
    expect(lim).toMatchObject({ device: { new_titles_today: 1 } });
  });

  it('wpisy starsze niż 2 doby UTC są usuwane (przy zapisie i przez purgeTitles)', async () => {
    const t = setup();
    const b1 = extra(t, 1);
    allow(t, b1);
    const c = coordOf(t);
    const dev = await hashId('dev', DEV_A);
    expect((await t.call(post(b1, DEV_A))).status).toBe(202);
    expect(await c.titleRows(dev)).toBe(1);
    t.clock.tick(2 * DAY); // dzień wpisu = dziś-2: jeszcze trzymany
    await c.purgeTitles(t.clock.now);
    expect(await c.titleRows(dev)).toBe(1);
    t.clock.tick(DAY); // 3 doby wstecz -> usunięty
    await c.purgeTitles(t.clock.now);
    expect(await c.titleRows(dev)).toBe(0);
  });

  it('zapis nowego tytułu czyści stare wpisy tego samego urządzenia', async () => {
    const t = setup();
    const b1 = extra(t, 1);
    const b2 = extra(t, 2);
    allow(t, b1, b2);
    const c = coordOf(t);
    const dev = await hashId('dev', DEV_B);
    await t.call(post(b1, DEV_B));
    t.clock.tick(4 * DAY);
    expect((await t.call(post(b2, DEV_B))).status).toBe(202);
    expect(await c.titleRows(dev)).toBe(1); // tylko dzisiejszy
  });
});

describe('strona główna PWA (Static Assets, html_handling=none)', () => {
  it('GET / oddaje /index.html z ASSETS, a inne ścieżki nie są przechwytywane', async () => {
    const seen: string[] = [];
    const ASSETS = {
      fetch: async (r: Request) => {
        seen.push(new URL(r.url).pathname);
        return new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } });
      },
    } as unknown as Fetcher;
    const t = setup({ ASSETS });
    const r = await t.call(new Request(`${REST}/`));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/html');
    expect(seen).toEqual(['/index.html']);
    const other = await t.call(new Request(`${REST}/nie-ma-takiej`));
    expect(other.status).toBe(404);
    expect(seen).toEqual(['/index.html']);
  });
});
