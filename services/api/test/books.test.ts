import { describe, expect, it } from 'vitest';
import { baseEnv, envWith, harness } from './helpers';
import { uuidv7 } from '../src/http';

// book_id z kontraktow: tylko Project Gutenberg (gutenberg:<numer>); losowy numer, by testy sie nie zderzaly
const uniqBook = () => `gutenberg:${Math.floor(1e8 + Math.random() * 9e8)}`;

async function postBook(h: Awaited<ReturnType<typeof harness>>, body: unknown, env = baseEnv) {
  const auth = await h.authHeaders({ 'content-type': 'application/json' });
  return h.handle('/v1/books', { method: 'POST', headers: auth, body: JSON.stringify(body), env });
}
const githubCalls = (h: Awaited<ReturnType<typeof harness>>) =>
  h.calls.filter((c) => c.url.includes('api.github.com'));
const eventsFor = async (bookId: string) =>
  (
    await baseEnv.DB.prepare(
      'SELECT type, device_id, payload FROM events WHERE book_id = ? ORDER BY seq',
    )
      .bind(bookId)
      .all<{ type: string; device_id: string; payload: string }>()
  ).results;

describe('POST /v1/books + repository_dispatch', () => {
  it('zapisuje ksiazke i wysyla dispatch z poprawnym body', async () => {
    const h = await harness();
    const id = uniqBook();
    const res = await postBook(h, {
      book_id: id,
      title: 'Anne of Green Gables',
      author: 'L. M. Montgomery',
    });
    expect(res.status).toBe(202);
    const body = await res.json<{
      book: { status: string; title: string };
      job: { job_id: string; status: string };
      dispatched: boolean;
    }>();
    expect(body.dispatched).toBe(true);
    expect(body.job).toMatchObject({ status: 'dispatched' });
    expect(body).not.toHaveProperty('job_id');
    expect(body.book).toMatchObject({ status: 'queued', title: 'Anne of Green Gables' });

    const calls = githubCalls(h);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.github.com/repos/octo/eg-test/dispatches');
    expect(calls[0]!.init?.method).toBe('POST');
    const headers = new Headers(calls[0]!.init?.headers);
    expect(headers.get('authorization')).toBe('Bearer test-github-token');
    expect(headers.get('accept')).toBe('application/vnd.github+json');
    expect(headers.get('user-agent')).toBeTruthy();
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({
      event_type: 'import_book',
      client_payload: { book_id: id, job_id: body.job.job_id },
    });

    // zadanie w historii + zdarzenie import_started w dzienniku
    const job = await baseEnv.DB.prepare(
      'SELECT status, dispatch_http_status FROM book_jobs WHERE job_id = ?',
    )
      .bind(body.job.job_id)
      .first();
    expect(job).toEqual({ status: 'dispatched', dispatch_http_status: 204 });
    const evs = await eventsFor(id);
    expect(evs.map((e) => e.type)).toEqual(['import_started']);
    expect(evs[0]!.device_id).toBe('server');
  });

  it('jest idempotentny: druga prosba nie wysyla drugiego dispatchu; reimport=true wysyla', async () => {
    const h = await harness();
    const id = uniqBook();
    await postBook(h, { book_id: id });
    const again = await postBook(h, { book_id: id });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({
      dispatched: false,
      job: null,
      note: 'already_queued',
    });
    expect(githubCalls(h)).toHaveLength(1);

    const re = await postBook(h, { book_id: id, reimport: true });
    expect(re.status).toBe(202);
    expect(githubCalls(h)).toHaveLength(2);
    const jobs = await baseEnv.DB.prepare('SELECT COUNT(*) AS n FROM book_jobs WHERE book_id = ?')
      .bind(id)
      .first<{ n: number }>();
    expect(jobs!.n).toBe(2);
  });

  it('blad GitHuba -> 502, ksiazka w statusie error, ponowna prosba ponawia dispatch', async () => {
    const h = await harness();
    const id = uniqBook();
    h.setDispatch({ status: 401 });
    const res = await postBook(h, { book_id: id });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({
      error: 'dispatch_failed',
      reason: 'github_http_401',
      book: { status: 'error' },
      job: { status: 'dispatch_failed' },
    });
    expect(
      (await baseEnv.DB.prepare('SELECT status FROM book_jobs WHERE book_id = ?')
        .bind(id)
        .first<{ status: string }>())!.status,
    ).toBe('dispatch_failed');

    h.setDispatch({ status: 204 });
    const retry = await postBook(h, { book_id: id });
    expect(retry.status).toBe(202);
    expect((await retry.json<{ book: { status: string } }>()).book.status).toBe('queued');
    expect(githubCalls(h)).toHaveLength(2);
  });

  it('siec padla -> 502 github_unreachable; brak konfiguracji -> 502 bez wywolania sieci', async () => {
    const h = await harness();
    h.setDispatch({ throws: true });
    const a = await postBook(h, { book_id: uniqBook() });
    expect(a.status).toBe(502);
    expect(await a.json()).toMatchObject({ reason: 'github_unreachable' });

    const h2 = await harness();
    const b = await postBook(
      h2,
      { book_id: uniqBook() },
      envWith({ GITHUB_DISPATCH_TOKEN: undefined }),
    );
    expect(b.status).toBe(502);
    expect(await b.json()).toMatchObject({ reason: 'dispatch_not_configured' });
    expect(githubCalls(h2)).toHaveLength(0);
  });

  it('waliduje book_id i pola', async () => {
    const h = await harness();
    for (const bad of [
      {},
      { book_id: '45' },
      { book_id: 'gutenberg:' },
      { book_id: 'x y:1' },
      { book_id: 'gutenberg:45', title: 5 },
    ]) {
      expect((await postBook(h, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(githubCalls(h)).toHaveLength(0);
  });

  it('GET /v1/books i /v1/books/:id', async () => {
    const h = await harness();
    const id = uniqBook();
    await postBook(h, { book_id: id, title: 'T' });
    const list = await (
      await h.handle('/v1/books', { headers: await h.authHeaders() })
    ).json<{ books: { book_id: string }[] }>();
    expect(list.books.map((b) => b.book_id)).toContain(id);
    const one = await (
      await h.handle(`/v1/books/${id}`, { headers: await h.authHeaders() })
    ).json<{ book: { book_id: string }; jobs: unknown[]; chapters: unknown[] }>();
    expect(one.book.book_id).toBe(id);
    expect(one.jobs).toHaveLength(1);
    expect(one.chapters).toEqual([]);
    expect(
      (await h.handle('/v1/books/gutenberg:999999998', { headers: await h.authHeaders() })).status,
    ).toBe(404);
  });
});

const SHA_RE = /^[0-9a-f]{64}$/;
const sha = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
const TEXT_HASH = 'a'.repeat(64);
const chapterBody = (n: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema_version: '2.0',
    book_id: 'x',
    text_hash: TEXT_HASH,
    chapter: { n, title: `Rozdzial ${n}`, sentence_count: 1 },
    sentences: [],
    ...extra,
  });

/** Manifest wg kontraktu book-manifest; `ready` = mapa numer -> { sha256, size } wgranych rozdzialow, reszta pending. */
function manifestFor(
  id: string,
  total: number,
  ready: Record<number, { sha256: string; size: number }>,
  over: Record<string, unknown> = {},
) {
  return {
    schema_version: '2.0',
    book: {
      book_id: id,
      title: 'Anne of Green Gables',
      author: 'L. M. Montgomery',
      source: { type: 'gutenberg', id: Number(id.split(':')[1]) },
      text_hash: TEXT_HASH,
    },
    chapters: Array.from({ length: total }, (_, i) => {
      const n = i + 1;
      const r = ready[n];
      return {
        n,
        title: `Rozdzial ${n}`,
        status: r ? 'ready' : 'pending',
        sentence_count: r ? 1 : null,
        package: r ? { ...r, schema_version: '2.0' } : null,
      };
    }),
    provenance: {
      pipeline_version: '0.1.0',
      model: { name: 'mock-llm', version: '' },
      prompt_version: 'enrich-v1',
      generated_at: '2026-12-02T10:00:00Z',
    },
    ...over,
  };
}

describe('manifest + paczki rozdzialow (pipeline -> R2 -> uzytkownik)', () => {
  type H = Awaited<ReturnType<typeof harness>>;
  const putChapter = (
    h: H,
    id: string,
    n: number,
    body: string,
    headers: Record<string, string> = {},
  ) =>
    h.handle(`/v1/books/${id}/chapters/${n}`, {
      method: 'PUT',
      headers: h.pipelineHeaders({ 'content-type': 'application/json', ...headers }),
      body,
    });
  const putManifest = (h: H, id: string, body: unknown, headers: Record<string, string> = {}) =>
    h.handle(`/v1/books/${id}/manifest`, {
      method: 'PUT',
      headers: h.pipelineHeaders({ 'content-type': 'application/json', ...headers }),
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const status = (h: H, id: string, body: unknown) =>
    h.handle(`/v1/books/${id}/status`, {
      method: 'POST',
      headers: h.pipelineHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    });
  const chaptersOf = async (h: H, id: string) =>
    (
      await (
        await h.handle(`/v1/books/${id}`, { headers: await h.authHeaders() })
      ).json<{ chapters: { n: number; status: string }[] }>()
    ).chapters.map((c) => `${c.n}:${c.status}`);

  it('caly obieg: started -> rozdzial 1 -> manifest -> rozdzial 2 -> manifest (ready, import_done)', async () => {
    const h = await harness();
    const id = uniqBook();
    const { job } = await (await postBook(h, { book_id: id })).json<{ job: { job_id: string } }>();
    expect(
      (await status(h, id, { state: 'started', chapters_total: 2, text_hash: TEXT_HASH })).status,
    ).toBe(200);

    // PUT bez tokenu odrzucony
    const c1 = chapterBody(1);
    const denied = await h.handle(`/v1/books/${id}/chapters/1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: c1,
    });
    expect(denied.status).toBe(401);
    expect(await baseEnv.BUCKET.head(`books/${id}/chapters/01.json`)).toBeNull();

    const d1 = await sha(c1);
    const size1 = new TextEncoder().encode(c1).byteLength;
    const up = await putChapter(h, id, 1, c1, {
      'x-content-sha256': d1,
      'x-schema-version': '2.0',
      'x-text-hash': TEXT_HASH,
    });
    expect(up.status).toBe(201);
    expect(await up.json()).toEqual({
      book_id: id,
      chapter: 1,
      status: 'uploaded',
      sha256: d1,
      size: size1,
    });
    expect(await (await baseEnv.BUCKET.get(`books/${id}/chapters/01.json`))!.text()).toBe(c1);
    expect(await chaptersOf(h, id)).toEqual(['1:uploaded', '2:pending']);

    // manifest z rozdzialem 1 ready, 2 pending -> importing, zdarzenie chapter_ready, brak import_done
    const m1 = await putManifest(h, id, manifestFor(id, 2, { 1: { sha256: d1, size: size1 } }));
    expect(m1.status).toBe(201);
    expect(await m1.json()).toMatchObject({
      status: 'importing',
      chapters_ready: 1,
      chapters_total: 2,
    });
    expect(await chaptersOf(h, id)).toEqual(['1:ready', '2:pending']);
    expect((await eventsFor(id)).map((e) => e.type)).toEqual([
      'import_started',
      'import_chapter_ready',
    ]);
    expect(JSON.parse((await eventsFor(id))[1]!.payload)).toMatchObject({
      chapter: 1,
      chapters_total: 2,
      sentence_count: 1,
      job_id: job.job_id,
    });

    // powtorzenie tego samego manifestu nie dubluje zdarzen
    expect(
      (await putManifest(h, id, manifestFor(id, 2, { 1: { sha256: d1, size: size1 } }))).status,
    ).toBe(201);
    expect((await eventsFor(id)).map((e) => e.type)).toEqual([
      'import_started',
      'import_chapter_ready',
    ]);

    // rozdzial 2 + manifest kompletny -> ready, job done, import_done
    const c2 = chapterBody(2);
    const d2 = await sha(c2);
    const size2 = new TextEncoder().encode(c2).byteLength;
    expect((await putChapter(h, id, 2, c2)).status).toBe(201);
    const full = manifestFor(id, 2, {
      1: { sha256: d1, size: size1 },
      2: { sha256: d2, size: size2 },
    });
    const m2 = await putManifest(h, id, full, {
      'x-content-sha256': await sha(JSON.stringify(full)),
    });
    expect(await m2.json()).toMatchObject({
      status: 'ready',
      chapters_ready: 2,
      chapters_total: 2,
    });
    expect(
      (await baseEnv.DB.prepare('SELECT status FROM book_jobs WHERE job_id = ?')
        .bind(job.job_id)
        .first<{ status: string }>())!.status,
    ).toBe('done');
    const types = (await eventsFor(id)).map((e) => e.type);
    expect(types).toEqual([
      'import_started',
      'import_chapter_ready',
      'import_chapter_ready',
      'import_done',
    ]);
    const done = JSON.parse((await eventsFor(id)).at(-1)!.payload);
    expect(done).toMatchObject({
      chapter_count: 2,
      sentence_count: 2,
      schema_version: '2.0',
      text_hash: TEXT_HASH,
    });
    expect(done.package_sha256).toMatch(SHA_RE);
    expect(await chaptersOf(h, id)).toEqual(['1:ready', '2:ready']);
    const row = await baseEnv.DB.prepare(
      'SELECT status, chapters_ready, chapters_total, text_hash, schema_version, title FROM books WHERE book_id = ?',
    )
      .bind(id)
      .first();
    expect(row).toEqual({
      status: 'ready',
      chapters_ready: 2,
      chapters_total: 2,
      text_hash: TEXT_HASH,
      schema_version: '2.0',
      title: 'Anne of Green Gables',
    });

    // odczyt przez uzytkownika: manifest i rozdzial, ETag i 304; token pipeline'u nie otwiera odczytu
    const gm = await h.handle(`/v1/books/${id}/manifest`, { headers: await h.authHeaders() });
    expect(gm.status).toBe(200);
    expect(gm.headers.get('etag')).toBe(`"${done.package_sha256}"`);
    expect(await gm.text()).toBe(JSON.stringify(full));
    expect(
      (
        await h.handle(`/v1/books/${id}/manifest`, {
          headers: await h.authHeaders({ 'if-none-match': `"${done.package_sha256}"` }),
        })
      ).status,
    ).toBe(304);
    const gc = await h.handle(`/v1/books/${id}/chapters/2`, { headers: await h.authHeaders() });
    expect(gc.status).toBe(200);
    expect(gc.headers.get('etag')).toBe(`"${d2}"`);
    expect(await gc.text()).toBe(c2);
    expect(
      (
        await h.handle(`/v1/books/${id}/chapters/2`, {
          headers: await h.authHeaders({ 'if-none-match': `"${d2}"` }),
        })
      ).status,
    ).toBe(304);
    expect(
      (await h.handle(`/v1/books/${id}/chapters/1`, { headers: h.pipelineHeaders() })).status,
    ).toBe(401);
    expect(
      (await h.handle(`/v1/books/${id}/chapters/9`, { headers: await h.authHeaders() })).status,
    ).toBe(404);
    expect(
      (await h.handle(`/v1/books/${id}/chapters/0`, { headers: await h.authHeaders() })).status,
    ).toBe(400);
    expect(
      (await h.handle(`/v1/books/${id}/chapters/abc`, { headers: await h.authHeaders() })).status,
    ).toBe(400);
  });

  it("podmiana tresci rozdzialu po 'ready' -> 'uploaded' do czasu nowego manifestu, potem znowu chapter_ready", async () => {
    const h = await harness();
    const id = uniqBook();
    await postBook(h, { book_id: id });
    const a = chapterBody(1);
    const da = await sha(a);
    await putChapter(h, id, 1, a);
    await putManifest(
      h,
      id,
      manifestFor(id, 1, { 1: { sha256: da, size: new TextEncoder().encode(a).byteLength } }),
    );
    expect(await chaptersOf(h, id)).toEqual(['1:ready']);
    const b = chapterBody(1, { sentences: [{ x: 1 }] });
    const db = await sha(b);
    await putChapter(h, id, 1, b);
    expect(await chaptersOf(h, id)).toEqual(['1:uploaded']);
    await putManifest(
      h,
      id,
      manifestFor(id, 1, { 1: { sha256: db, size: new TextEncoder().encode(b).byteLength } }),
    );
    expect(await chaptersOf(h, id)).toEqual(['1:ready']);
    expect((await eventsFor(id)).filter((e) => e.type === 'import_chapter_ready')).toHaveLength(2);
  });

  it('manifest: 409 gdy wymienia nieobecny rozdzial albo inny sha256/rozmiar; 400 gdy niezgodny z kontraktem', async () => {
    const h = await harness();
    const id = uniqBook();
    await postBook(h, { book_id: id });
    const c = chapterBody(1);
    const d = await sha(c);
    const size = new TextEncoder().encode(c).byteLength;
    await putChapter(h, id, 1, c);

    const missing = await putManifest(
      h,
      id,
      manifestFor(id, 2, { 1: { sha256: d, size }, 2: { sha256: d, size } }),
    );
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({
      error: 'chapter_mismatch',
      details: [{ chapter: 2, reason: 'not_uploaded' }],
    });
    const wrongSha = await putManifest(
      h,
      id,
      manifestFor(id, 1, { 1: { sha256: 'b'.repeat(64), size } }),
    );
    expect(await wrongSha.json()).toMatchObject({
      error: 'chapter_mismatch',
      details: [{ chapter: 1, reason: 'sha256_differs' }],
    });
    const wrongSize = await putManifest(
      h,
      id,
      manifestFor(id, 1, { 1: { sha256: d, size: size + 1 } }),
    );
    expect(await wrongSize.json()).toMatchObject({
      details: [{ chapter: 1, reason: 'size_differs' }],
    });
    expect(await baseEnv.BUCKET.head(`books/${id}/manifest.json`)).toBeNull();

    for (const bad of [
      manifestFor(id, 1, {}, { schema_version: '1.0' }),
      manifestFor(id, 1, {}, { chapters: [] }),
      manifestFor(
        id,
        2,
        {},
        { chapters: [{ n: 1, title: 't', status: 'ready', sentence_count: null, package: null }] },
      ), // ready bez package (spojnosc)
      manifestFor('gutenberg:999999991', 1, {}), // book_id inny niz w sciezce
    ]) {
      const r = await putManifest(h, id, bad);
      expect(r.status, JSON.stringify(bad).slice(0, 80)).toBe(400);
      expect(await r.json()).toMatchObject({ error: 'validation_failed' });
    }
    expect(
      (await baseEnv.DB.prepare('SELECT status FROM books WHERE book_id = ?')
        .bind(id)
        .first<{ status: string }>())!.status,
    ).toBe('queued');
  });

  it('rozdzial: odrzuca nieznana ksiazke, zly typ, pusty, nie-obiekt, zla sume, za duzy, zly text hash, numer poza zakresem', async () => {
    const h = await harness();
    const id = uniqBook();
    await postBook(h, { book_id: id });
    await status(h, id, { state: 'started', chapters_total: 3, text_hash: TEXT_HASH });
    const body = chapterBody(1);
    expect((await putChapter(h, 'gutenberg:999999999', 1, body)).status).toBe(404);
    expect((await putChapter(h, id, 1, body, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await putChapter(h, id, 1, '')).status).toBe(400);
    expect((await putChapter(h, id, 1, '[1,2]')).status).toBe(400);
    expect((await putChapter(h, id, 1, body, { 'x-content-sha256': '0'.repeat(64) })).status).toBe(
      422,
    );
    expect(
      (await putChapter(h, id, 1, chapterBody(1, { pad: 'x'.repeat(1_100_000) }))).status,
    ).toBe(413); // limit testowy 1 MiB
    expect((await putChapter(h, id, 1, body, { 'x-text-hash': 'nie-hash' })).status).toBe(400);
    const other = await putChapter(h, id, 1, body, { 'x-text-hash': 'c'.repeat(64) });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: 'text_hash_mismatch' });
    expect((await putChapter(h, id, 4, body)).status).toBe(400); // chapters_total = 3
    expect(
      (
        await h.handle(`/v1/books/${id}/chapters/0`, {
          method: 'PUT',
          headers: h.pipelineHeaders({ 'content-type': 'application/json' }),
          body,
        })
      ).status,
    ).toBe(400);
    expect(await baseEnv.BUCKET.head(`books/${id}/chapters/01.json`)).toBeNull();
  });

  it('GET manifestu / rozdzialu przed wgraniem -> 404; stare trasy /package nie istnieja', async () => {
    const h = await harness();
    const id = uniqBook();
    await postBook(h, { book_id: id });
    expect(
      (await h.handle(`/v1/books/${id}/manifest`, { headers: await h.authHeaders() })).status,
    ).toBe(404);
    expect(
      (await h.handle(`/v1/books/${id}/chapters/1`, { headers: await h.authHeaders() })).status,
    ).toBe(404);
    expect(
      (await h.handle(`/v1/books/${id}/package`, { headers: await h.authHeaders() })).status,
    ).toBe(404);
    expect(
      (
        await h.handle(`/v1/books/${id}/package?partial=1`, {
          method: 'PUT',
          headers: h.pipelineHeaders({ 'content-type': 'application/json' }),
          body: '{}',
        })
      ).status,
    ).toBe(404);
  });
});

describe("POST /v1/books/:id/status (postep z pipeline'u)", () => {
  const post = (h: Awaited<ReturnType<typeof harness>>, id: string, body: unknown) =>
    h.handle(`/v1/books/${id}/status`, {
      method: 'POST',
      headers: h.pipelineHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify(body),
    });

  it('started -> error (zdarzenie import_error w dzienniku, idempotentne po event_id)', async () => {
    const h = await harness();
    const id = uniqBook();
    const { job } = await (await postBook(h, { book_id: id })).json<{ job: { job_id: string } }>();

    const s = await post(h, id, {
      state: 'started',
      title: 'Anne of Green Gables',
      author: 'L. M. Montgomery',
      chapters_total: 38,
    });
    expect(s.status).toBe(200);
    expect((await s.json<{ book: Record<string, unknown> }>()).book).toMatchObject({
      status: 'importing',
      title: 'Anne of Green Gables',
      chapters_total: 38,
    });
    expect(
      (await baseEnv.DB.prepare('SELECT status FROM book_jobs WHERE job_id = ?')
        .bind(job.job_id)
        .first<{ status: string }>())!.status,
    ).toBe('running');

    const ev = uuidv7();
    for (let i = 0; i < 2; i++) {
      const err = await post(h, id, { state: 'error', message: 'Claude API 529', event_id: ev });
      expect((await err.json<{ book: Record<string, unknown> }>()).book).toMatchObject({
        status: 'error',
        status_detail: 'Claude API 529',
      });
    }
    expect(
      (await baseEnv.DB.prepare('SELECT status FROM book_jobs WHERE job_id = ?')
        .bind(job.job_id)
        .first<{ status: string }>())!.status,
    ).toBe('error');
    expect((await eventsFor(id)).map((e) => e.type)).toEqual(['import_started', 'import_error']);

    // zdarzenia dostepne dla urzadzen przez synchronizacje
    const feed = await (
      await h.handle('/v1/events?limit=500', { headers: await h.authHeaders() })
    ).json<{ events: { type: string; book_id: string }[] }>();
    expect(feed.events.some((e) => e.book_id === id && e.type === 'import_error')).toBe(true);
  });

  it('waliduje wejscie i istnienie ksiazki; chapter_ready nie jest juz stanem', async () => {
    const h = await harness();
    const id = uniqBook();
    await postBook(h, { book_id: id });
    expect((await post(h, id, { state: 'nieznany' })).status).toBe(400);
    expect((await post(h, id, { state: 'chapter_ready', chapter: 1 })).status).toBe(400);
    expect((await post(h, id, { state: 'started', text_hash: 'x' })).status).toBe(400);
    expect((await post(h, id, { state: 'started', chapters_total: 0 })).status).toBe(400);
    expect((await post(h, id, { state: 'error', event_id: 'nie-uuid' })).status).toBe(400);
    expect((await post(h, 'gutenberg:999999999', { state: 'started' })).status).toBe(404);
  });
});

describe('limit Content-Length', () => {
  it('jawny Content-Length wiekszy niz limit -> 413 bez czytania body', async () => {
    const h = await harness();
    const id = uniqBook();
    await postBook(h, { book_id: id });
    const res = await h.handle(`/v1/books/${id}/chapters/1`, {
      method: 'PUT',
      headers: h.pipelineHeaders({
        'content-type': 'application/json',
        'content-length': '99999999',
      }),
      body: '{}',
    });
    expect([413, 400]).toContain(res.status);
  });
});
