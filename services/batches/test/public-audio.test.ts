import { beforeEach, describe, expect, it } from 'vitest';
import { clearCache } from '../src/github';
import { fakeMp3, REST, setup } from './helpers';

beforeEach(() => clearCache());

const DEV = 'a3bb189e-8bf9-4888-9912-ace4e6543002';
const IP = '203.0.113.9';
const SIZE = 500_000;
const CHUNK = 196_608;

function get(path: string, extra: Record<string, string> = {}) {
  return new Request(`${REST}/p/v1${path}`, {
    method: 'GET',
    headers: { 'cf-connecting-ip': IP, 'x-eg-device': DEV, ...extra },
  });
}

/** Gotowe audio batcha 1: asset w release audio-g<book> + metadane w books/<book>/audio/001.json. */
function ready(t: ReturnType<typeof setup>, size = SIZE) {
  const data = fakeMp3(size);
  t.gh.setRelease(t.book, { 1: data });
  t.gh.setAudioMeta(t.book, 1, size);
  return data;
}

describe('/p/v1/books/{num}/audio — publiczne metadane i bajty batcha', () => {
  it('meta: JSON z kontraktu, public max-age=300, ETag i 304 przy If-None-Match', async () => {
    const t = setup();
    ready(t);
    const r = await t.call(get(`/books/${t.book}/audio/1/meta`));
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await r.json()).toMatchObject({ n: 1, bytes: SIZE, format: 'mp3' });
    const etag = r.headers.get('etag');
    expect(etag).toBeTruthy();
    const again = await t.call(get(`/books/${t.book}/audio/1/meta`, { 'if-none-match': etag! }));
    expect(again.status).toBe(304);
  });

  it('bajty: pierwszy kawałek to 206 z Content-Range; kawałki złożone = cały plik MP3', async () => {
    const t = setup();
    const data = ready(t);
    const first = await t.call(get(`/books/${t.book}/audio/1`));
    expect(first.status).toBe(206);
    expect(first.headers.get('content-type')).toBe('audio/mpeg');
    expect(first.headers.get('content-range')).toBe(`bytes 0-${CHUNK - 1}/${SIZE}`);

    const parts: Uint8Array[] = [];
    let from = 0;
    while (from < SIZE) {
      const r = await t.call(get(`/books/${t.book}/audio/1?from=${from}`));
      expect([200, 206]).toContain(r.status);
      const part = new Uint8Array(await r.arrayBuffer());
      parts.push(part);
      from += part.length;
    }
    const whole = new Uint8Array(SIZE);
    let off = 0;
    for (const p of parts) {
      whole.set(p, off);
      off += p.length;
    }
    expect(whole).toEqual(data);
  });

  it('błędy: zły zakres = 400, brak gotowego audio = 409 audio_not_ready, POST = 405', async () => {
    const t = setup();
    ready(t);
    expect((await t.call(get(`/books/${t.book}/audio/1?from=-1`))).status).toBe(400);

    const post = await t.call(
      new Request(`${REST}/p/v1/books/${t.book}/audio/1`, {
        method: 'POST',
        headers: { 'cf-connecting-ip': IP, 'x-eg-device': DEV },
      }),
    );
    expect(post.status).toBe(405);

    const t2 = setup();
    const notReady = await t2.call(get(`/books/${t2.book}/audio/1/meta`));
    expect(notReady.status).toBe(409);
    expect(await notReady.json()).toMatchObject({ error: 'audio_not_ready' });
  });
});
