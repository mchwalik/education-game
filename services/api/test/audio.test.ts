import { audioToMeta, validate, type AudioMeta } from '@eg/contracts';
import { describe, expect, it } from 'vitest';
import { baseEnv, envWith, harness, signToken } from './helpers';

const sid = () => `g${Math.floor(Math.random() * 90000) + 10000}:c04:s0072`;

describe('audio (plan awaryjny TTS)', () => {
  it('PUT i GET - te same bajty, typ i ETag; 304 przy If-None-Match', async () => {
    const h = await harness();
    const id = sid();
    const bytes = new Uint8Array(2048).map((_, i) => (i * 7) % 256);
    const put = await h.handle(`/v1/audio/${id}`, {
      method: 'PUT',
      headers: await h.authHeaders({
        'content-type': 'audio/mpeg',
        'x-audio-voice': 'af_heart',
        'x-audio-model': 'kokoro-82m',
      }),
      body: bytes,
    });
    expect(put.status).toBe(201);
    const meta = await put.json<{ size: number; sha256: string }>();
    expect(meta.size).toBe(2048);

    const got = await h.handle(`/v1/audio/${id}`, { headers: await h.authHeaders() });
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('audio/mpeg');
    expect(got.headers.get('etag')).toBe(`"${meta.sha256}"`);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);

    const head = await baseEnv.BUCKET.head(`audio/${id}`);
    expect(head?.customMetadata).toMatchObject({ voice: 'af_heart', model: 'kokoro-82m' });

    const cond = await h.handle(`/v1/audio/${id}`, {
      headers: await h.authHeaders({ 'if-none-match': `"${meta.sha256}"` }),
    });
    expect(cond.status).toBe(304);
  });

  it('odrzuca: brak typu audio, pusty plik, za duzy, zly sentence_id; 404 gdy brak', async () => {
    const h = await harness();
    const id = sid();
    const put = async (body: BodyInit, type = 'audio/ogg', path = `/v1/audio/${id}`) =>
      h.handle(path, {
        method: 'PUT',
        headers: await h.authHeaders({ 'content-type': type }),
        body,
      });
    expect((await put('x', 'text/plain')).status).toBe(415);
    expect((await put('')).status).toBe(400);
    expect((await put(new Uint8Array(70_000))).status).toBe(413); // limit testowy 64 KiB
    expect((await put('x', 'audio/ogg', '/v1/audio/zly-id')).status).toBe(400);
    expect(
      (await h.handle('/v1/audio/g99999:c01:s0001', { headers: await h.authHeaders() })).status,
    ).toBe(404);
    expect((await h.handle(`/v1/audio/${id}`, { headers: await h.authHeaders() })).status).toBe(
      404,
    );
  });
});

const metaFor = (sentenceId: string, over: Partial<AudioMeta> = {}): AudioMeta => ({
  ...audioToMeta(
    {
      sentenceId,
      textHash: `sha256:${'b'.repeat(64)}`,
      engineKey: 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped|q8|af_heart|1|0',
      sampleRate: 24000,
      durationSec: 0.9,
      words: [
        {
          tokenIndex: 0,
          text: 'She',
          start: 0,
          end: 0.3,
          confidence: 0.98,
          alignment: 'exact',
          phonemeCount: 3,
        },
        {
          tokenIndex: 1,
          text: 'was',
          start: 0.3,
          end: 0.55,
          confidence: 0.9,
          alignment: 'exact',
          phonemeCount: 3,
        },
        {
          tokenIndex: 2,
          text: 'here',
          start: 0.55,
          end: 0.9,
          confidence: 0.4,
          alignment: 'isolated',
          phonemeCount: 3,
        },
      ],
      phonemes: 'ʃi wʌz hɪɹ',
      createdAt: Date.UTC(2026, 11, 2, 12, 0, 0),
    },
    { voice: 'af_heart' },
  ),
  ...over,
});

describe('audio meta (znaczniki slow, plan awaryjny TTS)', () => {
  const putMeta = async (
    h: Awaited<ReturnType<typeof harness>>,
    id: string,
    body: BodyInit,
    type = 'application/json',
    path = `/v1/audio/${id}/meta`,
  ) =>
    h.handle(path, { method: 'PUT', headers: await h.authHeaders({ 'content-type': type }), body });

  it('PUT i GET - te same dane, ETag, 304; odpowiedz zgodna ze schematem kontraktu', async () => {
    const h = await harness();
    const id = sid();
    const meta = metaFor(id);
    const put = await putMeta(h, id, JSON.stringify(meta));
    expect(put.status).toBe(201);
    const ack = await put.json<{ sentence_id: string; size: number; sha256: string }>();
    expect(validate('api.put-audio.response', ack).ok).toBe(true);
    expect(ack.sentence_id).toBe(id);

    const got = await h.handle(`/v1/audio/${id}/meta`, { headers: await h.authHeaders() });
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toContain('application/json');
    expect(got.headers.get('etag')).toBe(`"${ack.sha256}"`);
    const body = await got.json<AudioMeta>();
    expect(validate('audio-meta', body).ok).toBe(true);
    expect(body).toEqual(meta);

    const cond = await h.handle(`/v1/audio/${id}/meta`, {
      headers: await h.authHeaders({ 'if-none-match': `"${ack.sha256}"` }),
    });
    expect(cond.status).toBe(304);
  });

  it('meta i audio sa niezalezne (inne klucze R2), kolejnosc dowolna', async () => {
    const h = await harness();
    const id = sid();
    expect((await putMeta(h, id, JSON.stringify(metaFor(id)))).status).toBe(201);
    expect((await h.handle(`/v1/audio/${id}`, { headers: await h.authHeaders() })).status).toBe(
      404,
    );
    const bytes = new Uint8Array(512).fill(7);
    const put = await h.handle(`/v1/audio/${id}`, {
      method: 'PUT',
      headers: await h.authHeaders({ 'content-type': 'audio/wav' }),
      body: bytes,
    });
    expect(put.status).toBe(201);
    const got = await h.handle(`/v1/audio/${id}`, { headers: await h.authHeaders() });
    expect(got.headers.get('content-type')).toBe('audio/wav');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
    expect(
      (await h.handle(`/v1/audio/${id}/meta`, { headers: await h.authHeaders() })).status,
    ).toBe(200);
  });

  it('dopuszcza puste znaczniki (silnik bez timestampow)', async () => {
    const h = await harness();
    const id = sid();
    expect((await putMeta(h, id, JSON.stringify(metaFor(id, { words: [] })))).status).toBe(201);
  });

  it('odrzuca: zly typ, pusty, zly JSON, za duzy, zly sentence_id, 404 gdy brak', async () => {
    const h = await harness();
    const id = sid();
    const good = JSON.stringify(metaFor(id));
    expect((await putMeta(h, id, good, 'text/plain')).status).toBe(415);
    expect((await putMeta(h, id, '')).status).toBe(400);
    expect((await putMeta(h, id, '{nie json')).status).toBe(400);
    expect((await putMeta(h, id, 'x'.repeat(300 * 1024))).status).toBe(413);
    expect((await putMeta(h, id, good, 'application/json', '/v1/audio/zly-id/meta')).status).toBe(
      400,
    );
    expect(
      (await h.handle(`/v1/audio/${id}/meta`, { headers: await h.authHeaders() })).status,
    ).toBe(404);
  });

  it('walidacja schematem: 400 validation_failed ze sciezka pola', async () => {
    const h = await harness();
    const id = sid();
    const bad: Record<string, unknown>[] = [
      { ...metaFor(id), words: [{ ...metaFor(id).words[0]!, confidence: 1.5 }] },
      { ...metaFor(id), words: [{ ...metaFor(id).words[0]!, start_ms: 0 }] },
      { ...metaFor(id), duration_ms: 900 },
      { ...metaFor(id), text_hash: 'b'.repeat(64) },
      { ...metaFor(id), format: { mime: 'audio/wav', channels: 1 } },
    ];
    for (const b of bad) {
      const res = await putMeta(h, id, JSON.stringify(b));
      expect(res.status, JSON.stringify(b)).toBe(400);
      const err = await res.json<{
        error: string;
        details: { field: string; message: string }[];
      }>();
      expect(err.error).toBe('validation_failed');
      expect(err.details.length).toBeGreaterThan(0);
    }
    expect(
      (await h.handle(`/v1/audio/${id}/meta`, { headers: await h.authHeaders() })).status,
    ).toBe(404);
  });

  it('walidacja spojnosci: nakladajace sie znaczniki i wyjscie poza duration_sec', async () => {
    const h = await harness();
    const id = sid();
    const m = metaFor(id);
    const overlap = { ...m, words: [m.words[0]!, { ...m.words[1]!, start: 0.1 }, m.words[2]!] };
    const r1 = await putMeta(h, id, JSON.stringify(overlap));
    expect(r1.status).toBe(400);
    expect(JSON.stringify(await r1.json())).toContain('timing_order');
    expect((await putMeta(h, id, JSON.stringify({ ...m, duration_sec: 0.5 }))).status).toBe(400);
  });

  it('bez tokenu 401 (bramka uzytkownika)', async () => {
    const h = await harness();
    const id = sid();
    expect((await h.handle(`/v1/audio/${id}/meta`)).status).toBe(401);
    expect(
      (
        await h.handle(`/v1/audio/${id}/meta`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(401);
  });

  it('sentence_id w tresci musi zgadzac sie ze sciezka', async () => {
    const h = await harness();
    const id = sid();
    const res = await putMeta(h, id, JSON.stringify(metaFor('g45:c04:s0001')));
    expect(res.status).toBe(400);
    expect((await res.json<{ details: { field: string }[] }>()).details[0]!.field).toBe(
      'sentence_id',
    );
  });
});

describe('audio: bramka wgrywania (service token)', () => {
  const putReq = (
    h: Awaited<ReturnType<typeof harness>>,
    id: string,
    headers: Record<string, string>,
    path = `/v1/audio/${id}`,
  ) =>
    h.handle(path, {
      method: 'PUT',
      headers: { 'content-type': 'audio/wav', ...headers },
      body: new Uint8Array([1, 2, 3, 4]),
    });

  it('service token z Client ID z AUDIO_SERVICE_CLIENT_ID wgrywa audio i meta, ale nie czyta ani nie tyka reszty API', async () => {
    const h = await harness();
    const id = sid();
    const svc = await signToken(h.key, { email: null, commonName: 'audio-svc.access' });
    const hdr = { 'cf-access-jwt-assertion': svc };
    expect((await putReq(h, id, hdr)).status).toBe(201);
    // pozostale trasy uzytkownika zostaja zamkniete dla service tokenu
    expect((await h.handle(`/v1/audio/${id}`, { headers: hdr })).status).toBe(401);
    expect((await h.handle('/v1/books', { headers: hdr })).status).toBe(401);
    expect(
      (await h.handle('/v1/events', { method: 'POST', headers: hdr, body: '{}' })).status,
    ).toBe(401);
    // trasy pipeline'u wymagaja Bearera, nie service tokenu audio
    expect(
      (
        await h.handle('/v1/books/gutenberg:45/status', {
          method: 'POST',
          headers: hdr,
          body: '{}',
        })
      ).status,
    ).toBe(401);
    // meta: sciezka tez objeta ta sama bramka (tu 400 = przeszlo bramke, zla tresc)
    const meta = await h.handle(`/v1/audio/${id}/meta`, {
      method: 'PUT',
      headers: { ...hdr, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(meta.status).toBe(400);
  });

  it('inny service token (np. pipeline) i brak AUDIO_SERVICE_CLIENT_ID -> 401', async () => {
    const h = await harness();
    const id = sid();
    const other = await signToken(h.key, { email: null, commonName: 'pipeline-svc.access' });
    expect((await putReq(h, id, { 'cf-access-jwt-assertion': other })).status).toBe(401);
    const svc = await signToken(h.key, { email: null, commonName: 'audio-svc.access' });
    const res = await h.handle(`/v1/audio/${id}`, {
      method: 'PUT',
      headers: { 'cf-access-jwt-assertion': svc, 'content-type': 'audio/wav' },
      body: new Uint8Array([1]),
      env: envWith({ AUDIO_SERVICE_CLIENT_ID: undefined }),
    });
    expect(res.status).toBe(401);
  });

  it('service token ze zlym podpisem/audience nie przechodzi; uzytkownik spoza listy -> 403', async () => {
    const h = await harness();
    const id = sid();
    const badAud = await signToken(h.key, {
      email: null,
      commonName: 'audio-svc.access',
      aud: 'inna',
    });
    expect((await putReq(h, id, { 'cf-access-jwt-assertion': badAud })).status).toBe(401);
    const stranger = await signToken(h.key, { email: 'obcy@example.test' });
    expect((await putReq(h, id, { 'cf-access-jwt-assertion': stranger })).status).toBe(403);
    // zwykly uzytkownik z listy nadal moze
    expect((await putReq(h, id, await h.authHeaders())).status).toBe(201);
  });
});
