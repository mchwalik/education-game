import {
  ENDPOINTS,
  EVENT_TYPES as CONTRACT_EVENT_TYPES,
  validate,
  type SchemaName,
} from '@eg/contracts';
import { describe, expect, it } from 'vitest';
import { baseEnv, harness, jsonBody, newEvent } from './helpers';
import { BOOK_ID_RE, EVENT_TYPES, SENTENCE_ID_RE } from '../src/validate';
import { uuidv7 } from '../src/http';

/** Zgodnosc ksztaltow HTTP API z @eg/contracts: kazda odpowiedz musi przechodzic schemat z rejestru kontraktow. */
async function expectSchema(res: Response, schema: SchemaName, status: number) {
  expect(res.status).toBe(status);
  const body = await res.json();
  const r = validate(schema, body);
  expect(r.ok, `${schema}: ${JSON.stringify(r.issues)} dla ${JSON.stringify(body)}`).toBe(true);
  return body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const book = () => `gutenberg:${Math.floor(1e8 + Math.random() * 9e8)}`;
const JSON_CT = { 'content-type': 'application/json' };

describe('lista typow zdarzen i identyfikatory pochodza z @eg/contracts', () => {
  it('EVENT_TYPES w API === EVENT_TYPES w kontraktach; brak answer_*', () => {
    expect([...EVENT_TYPES]).toEqual([...CONTRACT_EVENT_TYPES]);
    expect(EVENT_TYPES).toHaveLength(12);
    expect(EVENT_TYPES.some((t) => t.startsWith('answer_'))).toBe(false);
  });
  it('wzorce book_id / sentence_id', () => {
    expect(BOOK_ID_RE.test('gutenberg:45')).toBe(true);
    expect(BOOK_ID_RE.test('isbn:45')).toBe(false);
    expect(SENTENCE_ID_RE.test('g45:c04:s0072')).toBe(true);
    expect(SENTENCE_ID_RE.test('c1s01')).toBe(false);
  });
  it('usuniete typy answer_* sa odrzucane przez POST /v1/events', async () => {
    const h = await harness();
    const headers = await h.authHeaders(JSON_CT);
    for (const type of ['answer_accepted', 'answer_removed']) {
      const res = await h.handle('/v1/events', {
        ...jsonBody({ events: [newEvent({ type, device_id: 'dev-conf' })] }),
        headers,
      });
      expect(res.status).toBe(400);
    }
  });
});

describe('ksztalty odpowiedzi API = schematy z kontraktow', () => {
  it('GET /v1/health, bledy plaskie', async () => {
    const h = await harness();
    await expectSchema(await h.handle('/v1/health'), 'api.health.response', 200);
    const e = await expectSchema(await h.handle('/v1/nie-ma'), 'api.error', 404);
    expect(typeof e.error).toBe('string');
  });

  it('POST/GET /v1/events (w tym book_id null, device_id server, seq)', async () => {
    const h = await harness();
    const headers = await h.authHeaders(JSON_CT);
    const dev = `dev-conf-${uuidv7().slice(-8)}`;
    const events = [
      newEvent({ device_id: dev }),
      newEvent({ device_id: dev, book_id: null, type: 'hint_used', payload: { game: 1 } }),
    ];
    const posted = await expectSchema(
      await h.handle('/v1/events', { ...jsonBody({ events }), headers }),
      'api.post-events.response',
      200,
    );
    expect(posted.accepted).toBe(2);
    const dup = await expectSchema(
      await h.handle('/v1/events', { ...jsonBody({ events }), headers }),
      'api.post-events.response',
      200,
    );
    expect(dup).toMatchObject({ accepted: 0, duplicates: 2 });

    const got = await expectSchema(
      await h.handle('/v1/events?since=0&limit=500', { headers: await h.authHeaders() }),
      'api.get-events.response',
      200,
    );
    expect(got.events.some((e: { book_id: unknown }) => e.book_id === null)).toBe(true);

    // zadanie wysylane przez klienta tez spelnia schemat zadania z kontraktow
    expect(validate('api.post-events.request', { events }).ok).toBe(true);
    // 400 z lista bledow: plaski blad + details zgodne z api.validation-details
    const bad = await expectSchema(
      await h.handle('/v1/events', { ...jsonBody({ events: [newEvent({ type: 'x' })] }), headers }),
      'api.error',
      400,
    );
    expect(bad.error).toBe('validation_failed');
    expect(validate('api.validation-details', bad.details).ok).toBe(true);
  });

  it("ksiazki: POST /v1/books (202, 200, 502), GET, status pipeline'u, PUT paczki (201)", async () => {
    const h = await harness();
    const id = book();
    const user = await h.authHeaders(JSON_CT);
    const post = (body: unknown, env = baseEnv) =>
      h.handle('/v1/books', { method: 'POST', headers: user, body: JSON.stringify(body), env });

    const created = await expectSchema(
      await post({ book_id: id, title: 'T', author: 'A' }),
      'api.post-books.response',
      202,
    );
    expect(created.dispatched).toBe(true);
    const again = await expectSchema(await post({ book_id: id }), 'api.post-books.response', 200);
    expect(again).toMatchObject({ dispatched: false, job: null });
    expect(validate('api.post-books.request', { book_id: id, title: 'T', reimport: true }).ok).toBe(
      true,
    );

    await expectSchema(
      await h.handle('/v1/books', { headers: await h.authHeaders() }),
      'api.get-books.response',
      200,
    );
    await expectSchema(
      await h.handle(`/v1/books/${id}`, { headers: await h.authHeaders() }),
      'api.get-book.response',
      200,
    );

    const statusReq = {
      state: 'started',
      chapters_total: 2,
      text_hash: 'a'.repeat(64),
      schema_version: '2.0',
    };
    expect(validate('api.post-book-status.request', statusReq).ok).toBe(true);
    const st = await h.handle(`/v1/books/${id}/status`, {
      method: 'POST',
      headers: h.pipelineHeaders(JSON_CT),
      body: JSON.stringify(statusReq),
    });
    await expectSchema(st, 'api.post-book-status.response', 200);

    const chapter = JSON.stringify({ any: 'json' });
    const putCh = await h.handle(`/v1/books/${id}/chapters/1`, {
      method: 'PUT',
      headers: h.pipelineHeaders(JSON_CT),
      body: chapter,
    });
    const up = await expectSchema(putCh, 'api.put-chapter.response', 201);
    const manifest = {
      schema_version: '2.0',
      book: {
        book_id: id,
        title: 'T',
        author: 'A',
        source: { type: 'gutenberg', id: Number(id.split(':')[1]) },
        text_hash: 'a'.repeat(64),
      },
      chapters: [
        {
          n: 1,
          title: 'I',
          status: 'ready',
          sentence_count: 1,
          package: { sha256: up.sha256, size: up.size, schema_version: '2.0' },
        },
        { n: 2, title: 'II', status: 'pending', sentence_count: null, package: null },
      ],
      provenance: {
        pipeline_version: '0',
        model: { name: 'm', version: '' },
        prompt_version: 'p',
        generated_at: '2026-12-02T10:00:00Z',
      },
    };
    expect(validate('book-manifest', manifest).ok).toBe(true);
    const putM = (m: unknown) =>
      h.handle(`/v1/books/${id}/manifest`, {
        method: 'PUT',
        headers: h.pipelineHeaders(JSON_CT),
        body: JSON.stringify(m),
      });
    const partial = await expectSchema(await putM(manifest), 'api.put-manifest.response', 201);
    expect(partial.status).toBe('importing');
    await expectSchema(
      await h.handle(`/v1/books/${id}`, { headers: await h.authHeaders() }),
      'api.get-book.response',
      200,
    );
    const m2 = structuredClone(manifest);
    m2.chapters[1] = { ...m2.chapters[0]!, n: 2, title: 'II' };
    await h.handle(`/v1/books/${id}/chapters/2`, {
      method: 'PUT',
      headers: h.pipelineHeaders(JSON_CT),
      body: chapter,
    });
    const full = await expectSchema(await putM(m2), 'api.put-manifest.response', 201);
    expect(full.status).toBe('ready');

    // zdarzenia serwerowe (device_id server) przechodza kopertowa walidacje kontraktow
    const feed = await expectSchema(
      await h.handle('/v1/events?since=0&limit=500', { headers: await h.authHeaders() }),
      'api.get-events.response',
      200,
    );
    const mine = feed.events.filter((e: { book_id: string }) => e.book_id === id);
    expect(mine.map((e: { type: string }) => e.type)).toEqual([
      'import_started',
      'import_chapter_ready',
      'import_chapter_ready',
      'import_done',
    ]);
    for (const e of mine) {
      expect(e.device_id).toBe('server');
      const rest = { ...e };
      delete rest.seq;
      expect(validate('event', rest).ok, JSON.stringify(rest)).toBe(true);
    }

    // 502: brak konfiguracji dispatchu
    const nodisp = book();
    await expectSchema(
      await post({ book_id: nodisp }, {
        ...baseEnv,
        GITHUB_REPO: '',
        GITHUB_DISPATCH_TOKEN: '',
      } as typeof baseEnv),
      'api.dispatch-failed',
      502,
    );
  });

  it('zdarzenia import_error / import_chapter_ready bez job_id i liczby rozdzialow nadal spelniaja kontrakt', async () => {
    const h = await harness();
    const id = book();
    await h.handle('/v1/books', {
      method: 'POST',
      headers: await h.authHeaders(JSON_CT),
      body: JSON.stringify({ book_id: id }),
    });
    const st = (body: unknown) =>
      h.handle(`/v1/books/${id}/status`, {
        method: 'POST',
        headers: h.pipelineHeaders(JSON_CT),
        body: JSON.stringify(body),
      });
    expect((await st({ state: 'error', message: 'boom' })).status).toBe(200);
    const feed = await (
      await h.handle('/v1/events?since=0&limit=500', { headers: await h.authHeaders() })
    ).json<{ events: { book_id: string; type: string; seq: number }[] }>();
    const err = feed.events.find((e) => e.book_id === id && e.type === 'import_error')!;
    const rest: Record<string, unknown> = { ...err };
    delete rest.seq;
    expect(validate('event', rest).ok, JSON.stringify(rest)).toBe(true);
  });

  it('audio: PUT 201 {sentence_id,size,sha256}', async () => {
    const h = await harness();
    const res = await h.handle('/v1/audio/g45:c04:s0072', {
      method: 'PUT',
      headers: await h.authHeaders({ 'content-type': 'audio/mpeg' }),
      body: new Uint8Array(64),
    });
    await expectSchema(res, 'api.put-audio.response', 201);
  });
});

describe('rejestr ENDPOINTS opisuje trasy, ktore API faktycznie ma', () => {
  it("zadna trasa z rejestru nie konczy sie 404 'brak sciezki' ani 405", async () => {
    const h = await harness();
    for (const e of ENDPOINTS) {
      const path = e.path
        .replace(':id', 'gutenberg:999999997')
        .replace(':n', '1')
        .replace(':sentence_id', 'g45:c04:s0072');
      const headers =
        e.auth === 'pipeline'
          ? h.pipelineHeaders(JSON_CT)
          : e.auth === 'access'
            ? await h.authHeaders(JSON_CT)
            : JSON_CT;
      const res = await h.handle(path, {
        method: e.method,
        headers,
        body: e.method === 'GET' ? undefined : '{}',
      });
      const body = await res
        .clone()
        .json<{ error?: string; message?: string }>()
        .catch(() => ({}) as { error?: string; message?: string });
      const routeMissing =
        res.status === 405 || (res.status === 404 && body.message === 'Nie ma takiej sciezki.');
      expect(routeMissing, `${e.method} ${e.path} -> ${res.status}`).toBe(false);
    }
  });
});
