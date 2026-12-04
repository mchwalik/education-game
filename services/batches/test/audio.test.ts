import { beforeEach, describe, expect, it } from 'vitest';
import { clearCache } from '../src/github';
import { clearAudioCache } from '../src/audio';
import { fakeMp3, makeManifest, progress, rpc, setup, type Status } from './helpers';

beforeEach(() => {
  clearCache();
  clearAudioCache();
});

const AUDIO_ON = { AUDIO_ENABLED: 'true' };
const CHUNK = 196_608;

type T = ReturnType<typeof setup>;

async function tool(t: T, name: string, args: Record<string, unknown>) {
  const res = await t.call(
    rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }),
  );
  expect(res.status).toBe(200);
  const j = (await res.json()) as {
    result: { isError: boolean; structuredContent: Record<string, unknown> };
  };
  return j.result;
}

function setManifest(t: T, statuses: Status[], audio: (string | undefined)[] = [], bytes = 0) {
  const m = makeManifest(t.book, statuses);
  m.batches.forEach((b, i) => {
    const a = audio[i];
    if (a !== undefined)
      Object.assign(b, { audio: a }, a === 'ready' && bytes ? { audio_bytes: bytes } : {});
  });
  t.gh.files.set(`books/${t.book}/manifest.json`, JSON.stringify(m));
  return m;
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const dispatchesOf = (t: T, wf: string) =>
  t.gh.dispatches().filter((c) => c.url.includes(`/workflows/${wf}/`));

describe('manifest z polem audio', () => {
  it('book_manifest przekazuje audio i audio_bytes bez zmian (stare batche bez pola też)', async () => {
    const t = setup(AUDIO_ON);
    setManifest(t, ['ready', 'ready', 'pending'], ['ready', undefined, 'pending'], 4321);
    const r = await tool(t, 'book_manifest', { book: t.book });
    expect(r.isError).toBe(false);
    const bs = (r.structuredContent.manifest as { batches: Record<string, unknown>[] }).batches;
    expect(bs[0]).toMatchObject({ n: 1, status: 'ready', audio: 'ready', audio_bytes: 4321 });
    expect(bs[1]).not.toHaveProperty('audio');
    expect(bs[2]).toMatchObject({ audio: 'pending' });
  });
});

describe('book_audio_meta', () => {
  it('zwraca zawartość JSON metadanych', async () => {
    const t = setup();
    setManifest(t, ['ready'], ['ready']);
    t.gh.setAudioMeta(t.book, 1, 5000);
    const r = await tool(t, 'book_audio_meta', { book: t.book, n: 1 });
    expect(r.isError).toBe(false);
    expect(r.structuredContent).toMatchObject({
      v: 1,
      n: 1,
      format: 'mp3',
      bytes: 5000,
      asset: 'b001.mp3',
      release: `audio-g${t.book}`,
      voice: 'af_heart',
    });
    expect((r.structuredContent.sentences as unknown[]).length).toBe(2);
  });

  it('brak metadanych -> audio_not_ready z aktualnym statusem z manifestu', async () => {
    const t = setup();
    setManifest(t, ['ready', 'ready', 'pending'], ['processing', undefined]);
    const a = await tool(t, 'book_audio_meta', { book: t.book, n: 1 });
    expect(a.isError).toBe(true);
    expect(a.structuredContent).toMatchObject({
      error: 'audio_not_ready',
      details: { status: 'processing', batch_status: 'ready' },
    });
    // stary batch bez pola audio = pending
    const b = await tool(t, 'book_audio_meta', { book: t.book, n: 2 });
    expect(b.structuredContent).toMatchObject({
      error: 'audio_not_ready',
      details: { status: 'pending' },
    });
    // batcha nie ma w manifeście
    const c = await tool(t, 'book_audio_meta', { book: t.book, n: 9 });
    expect(c.structuredContent).toMatchObject({
      error: 'audio_not_ready',
      details: { status: 'unknown' },
    });
  });

  it('metadane niezgodne z kontraktem -> audio_meta_invalid; zły numer batcha -> bad_batch', async () => {
    const t = setup();
    setManifest(t, ['ready']);
    t.gh.setAudioMeta(t.book, 1, 100, { release: 'audio-g999' });
    const r = await tool(t, 'book_audio_meta', { book: t.book, n: 1 });
    expect(r.structuredContent).toMatchObject({
      error: 'audio_meta_invalid',
      details: { field: 'release' },
    });
    const b = await tool(t, 'book_audio_meta', { book: t.book, n: 0 });
    expect(b.structuredContent).toMatchObject({ error: 'bad_batch' });
  });
});

describe('book_audio: zakresy bajtów', () => {
  const SIZE = 500_000;

  function ready(t: T, size = SIZE) {
    setManifest(t, ['ready'], ['ready'], size);
    const data = fakeMp3(size);
    const [a] = t.gh.setRelease(t.book, { 1: data });
    t.gh.setAudioMeta(t.book, 1, size);
    return { data, asset: a! };
  }

  it('kawałki po 196608 B składają się w cały plik; ETag stały; Range do CDN bez Authorization', async () => {
    const t = setup();
    const { data, asset } = ready(t);
    const parts: Uint8Array[] = [];
    let from = 0;
    const etags = new Set<unknown>();
    while (from < SIZE) {
      const r = await tool(t, 'book_audio', { book: t.book, n: 1, from });
      expect(r.isError).toBe(false);
      const s = r.structuredContent as {
        book: string;
        n: number;
        from: number;
        to: number;
        total: number;
        data_b64: string;
        etag: string;
      };
      expect(s).toMatchObject({ book: t.book, n: 1, from, total: SIZE });
      expect(s.to - s.from).toBe(Math.min(CHUNK, SIZE - from));
      expect(s.data_b64.length).toBeLessThanOrEqual(262_144);
      etags.add(s.etag);
      parts.push(b64decode(s.data_b64));
      from = s.to;
    }
    expect(etags).toEqual(new Set([`"ga${asset.id}-${SIZE}"`]));
    const all = new Uint8Array(SIZE);
    let o = 0;
    for (const p of parts) {
      all.set(p, o);
      o += p.length;
    }
    expect(all).toEqual(data);
    // API: token + Accept octet-stream + redirect manual; CDN: Range, bez Authorization
    const api = t.gh.calls.filter((c) => c.url.includes('/releases/assets/'));
    expect(api.length).toBe(1); // podpisany adres zapamiętany
    expect(api[0]!.headers).toMatchObject({
      authorization: 'Bearer test-gh-token',
      accept: 'application/octet-stream',
    });
    expect(t.gh.redirects).toContain(`manual /repos/octo/eg-test/releases/assets/${asset.id}`);
    const cdn = t.gh.calls.filter((c) => c.url.startsWith('https://cdn.example.test/'));
    expect(cdn.map((c) => c.headers.range)).toEqual([
      'bytes=0-196607',
      'bytes=196608-393215',
      'bytes=393216-499999',
    ]);
    expect(cdn.every((c) => !c.headers.authorization)).toBe(true);
  });

  it('granice: to przycinane do limitu i do końca; from=total -> pusto; złe zakresy -> bad_range', async () => {
    const t = setup();
    const { data } = ready(t);
    const a = await tool(t, 'book_audio', { book: t.book, n: 1, from: 10, to: 20 });
    expect(a.structuredContent).toMatchObject({ from: 10, to: 20, total: SIZE });
    expect(b64decode(a.structuredContent.data_b64 as string)).toEqual(data.slice(10, 20));
    const b = await tool(t, 'book_audio', { book: t.book, n: 1, from: 0, to: 10_000_000 });
    expect(b.structuredContent).toMatchObject({ from: 0, to: CHUNK });
    const c = await tool(t, 'book_audio', { book: t.book, n: 1, from: SIZE - 5, to: SIZE + 100 });
    expect(c.structuredContent).toMatchObject({ from: SIZE - 5, to: SIZE });
    expect(b64decode(c.structuredContent.data_b64 as string)).toEqual(data.slice(SIZE - 5));
    const d = await tool(t, 'book_audio', { book: t.book, n: 1, from: SIZE });
    expect(d.structuredContent).toMatchObject({ from: SIZE, to: SIZE, data_b64: '' });
    // domyślne from = 0
    const e = await tool(t, 'book_audio', { book: t.book, n: 1 });
    expect(e.structuredContent).toMatchObject({ from: 0, to: CHUNK });
    for (const args of [
      { from: SIZE + 1 },
      { from: -1 },
      { from: 1.5 },
      { from: 100, to: 100 },
      { from: 100, to: 50 },
      { from: '0' },
    ]) {
      const r = await tool(t, 'book_audio', { book: t.book, n: 1, ...args });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ error: 'bad_range' });
    }
  });

  it('audio niegotowe -> audio_not_ready; brak assetu w release -> audio_asset_missing', async () => {
    const t = setup();
    setManifest(t, ['ready', 'ready'], ['ready', 'pending']);
    const r = await tool(t, 'book_audio', { book: t.book, n: 2, from: 0 });
    expect(r.structuredContent).toMatchObject({
      error: 'audio_not_ready',
      details: { status: 'pending' },
    });
    t.gh.setAudioMeta(t.book, 1, 1000);
    t.gh.setRelease(t.book, {}); // release bez assetu
    const m = await tool(t, 'book_audio', { book: t.book, n: 1, from: 0 });
    expect(m.structuredContent).toMatchObject({ error: 'audio_asset_missing' });
  });

  it('CDN ignoruje Range (200 z całym plikiem) -> wycinek + kolejne kawałki z pamięci izolatu', async () => {
    const t = setup();
    const { data } = ready(t);
    t.gh.cdnIgnoresRange = true;
    const a = await tool(t, 'book_audio', { book: t.book, n: 1, from: 0 });
    expect(b64decode(a.structuredContent.data_b64 as string)).toEqual(data.slice(0, CHUNK));
    const b = await tool(t, 'book_audio', { book: t.book, n: 1, from: CHUNK });
    expect(b64decode(b.structuredContent.data_b64 as string)).toEqual(data.slice(CHUNK, 2 * CHUNK));
    expect(t.gh.calls.filter((c) => c.url.startsWith('https://cdn.example.test/')).length).toBe(1);
  });

  it('wygasły podpisany adres (403) -> nowy adres z API i sukces', async () => {
    const t = setup();
    const { data } = ready(t);
    t.gh.cdnExpired = 1;
    const a = await tool(t, 'book_audio', { book: t.book, n: 1, from: 5, to: 9 });
    expect(a.isError).toBe(false);
    expect(b64decode(a.structuredContent.data_b64 as string)).toEqual(data.slice(5, 9));
    expect(t.gh.calls.filter((c) => c.url.includes('/releases/assets/')).length).toBe(2);
  });

  it('regeneracja: nowy asset -> nowy ETag; metadane starsze niż asset -> audio_stale', async () => {
    const t = setup({ AUDIO_META_CACHE_SECONDS: '0' });
    ready(t, 1000);
    const a = await tool(t, 'book_audio', { book: t.book, n: 1, from: 0 });
    const e1 = a.structuredContent.etag;
    // nowa wersja: asset z innym id i rozmiarem, metadane zaktualizowane
    t.gh.setRelease(t.book, { 1: fakeMp3(1200, 3) }, 900);
    t.gh.setAudioMeta(t.book, 1, 1200);
    const b = await tool(t, 'book_audio', { book: t.book, n: 1, from: 0 });
    expect(b.structuredContent).toMatchObject({ total: 1200, etag: '"ga900-1200"' });
    expect(b.structuredContent.etag).not.toBe(e1);
    // asset podmieniony, a metadane jeszcze stare
    t.gh.setRelease(t.book, { 1: fakeMp3(1300, 5) }, 950);
    const c = await tool(t, 'book_audio', { book: t.book, n: 1, from: 0 });
    expect(c.structuredContent).toMatchObject({
      error: 'audio_stale',
      details: { asset_bytes: 1300, meta_bytes: 1200 },
    });
  });
});

describe('tryb „cała książka” (offline, 04.12.2026)', () => {
  const audioInputs = (t: T) =>
    dispatchesOf(t, 'audio.yml').map((c) => (c.body as { inputs: Record<string, string> }).inputs);
  const W = {
    ...AUDIO_ON,
    LOOKAHEAD: '3',
    RUN_CHECK_SECONDS: '0',
    MAX_AUDIO_IN_FLIGHT: '2',
    MAX_AUDIO_BATCHES_PER_CALL: '4',
  };

  it('okno czytelnika pierwsze, reszta książki po zwolnieniu miejsc (MAX_AUDIO_IN_FLIGHT), od czytelnika w przód, potem wstecz', async () => {
    const t = setup({ ...W, MAX_AUDIO_BATCHES_PER_CALL: '5' });
    t.gh.dispatchStatus = 200;
    setManifest(t, Array<Status>(10).fill('ready'));
    const sid = `g${t.book}:c03:s0001`; // k = 3 -> okno 3..6
    const j1 = (await (await t.call(progress(t.book, sid))).json()) as {
      audio: Record<string, unknown>;
    };
    // okno 3-6 bez limitu równoległości (4 w locie), więc na resztę miejsc brak (limit 2)
    expect(j1.audio).toMatchObject({
      requested: [3, 4, 5, 6],
      whole_book: { queued: [7, 8, 9, 10, 2, 1], limited: 'in_flight' },
    });
    expect(audioInputs(t)).toEqual([{ book: t.book, batches: '3-6', from_sid: sid }]);
    // run okna skończony, audio 3-6 gotowe -> miejsca wolne: 2 kolejne batche w przód
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'success' });
    setManifest(t, Array<Status>(10).fill('ready'), [
      undefined,
      undefined,
      'ready',
      'ready',
      'ready',
      'ready',
    ]);
    t.clock.tick(60_000);
    const j2 = (await (await t.call(progress(t.book, sid))).json()) as {
      audio: Record<string, unknown>;
    };
    expect(j2.audio).toMatchObject({
      requested: [7, 8],
      whole_book: { queued: [9, 10, 2, 1], limited: 'in_flight' },
    });
    expect(audioInputs(t).at(-1)).toEqual({ book: t.book, batches: '7-8' });
  });

  it('cron dokańcza książkę bez aplikacji; po całości przestaje ją odwiedzać', async () => {
    const t = setup(W);
    t.gh.dispatchStatus = 200;
    setManifest(t, Array<Status>(6).fill('ready'), Array(6).fill('ready').fill(undefined, 4));
    // k = 1, okno 1..4 gotowe -> tryb „cała książka”: 5, 6
    const j = (await (await t.call(progress(t.book, `g${t.book}:c01:s0001`))).json()) as {
      audio: Record<string, unknown>;
    };
    expect(j.audio).toMatchObject({ requested: [5, 6], whole_book: { queued: [] } });
    // run wciąż trwa -> cron nic nie zleca (blokada), nie kasuje książki
    t.clock.tick(300_000);
    expect(await t.cron()).toEqual([{ book: t.book, requested: [] }]);
    // run zakończony, audio gotowe -> cron sprząta i przestaje odwiedzać książkę
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'success' });
    setManifest(t, Array<Status>(6).fill('ready'), Array(6).fill('ready'));
    t.clock.tick(300_000);
    expect(await t.cron()).toEqual([{ book: t.book, requested: [] }]);
    t.clock.tick(300_000);
    expect((await t.cron()).filter((x) => x.book === t.book)).toEqual([]);
  });

  it('cron zleca kolejne batche, gdy zwolnią się miejsca; tekstu nie zleca', async () => {
    const t = setup(W);
    t.gh.dispatchStatus = 200;
    // batche 1-8 gotowe tekstowo, 9 pending (tekst), audio 1-2 gotowe
    setManifest(t, [...Array<Status>(8).fill('ready'), 'pending'], ['ready', 'ready']);
    await t.call(progress(t.book, `g${t.book}:c01:s0001`)); // okno 1..4: audio 3-4 + tekst? (9 poza oknem)
    expect(audioInputs(t)).toEqual([{ book: t.book, batches: '3-4' }]);
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'success' });
    setManifest(
      t,
      [...Array<Status>(8).fill('ready'), 'pending'],
      ['ready', 'ready', 'ready', 'ready'],
    );
    t.clock.tick(300_000);
    expect(await t.cron()).toEqual([{ book: t.book, requested: [5, 6] }]);
    expect(t.gh.dispatches().filter((c) => c.url.includes('/book.yml/'))).toHaveLength(0);
  });

  it('AUDIO_WHOLE_BOOK=false: tylko okno czytelnika', async () => {
    const t = setup({ ...W, AUDIO_WHOLE_BOOK: 'false' });
    setManifest(t, Array<Status>(10).fill('ready'));
    const j = (await (await t.call(progress(t.book, `g${t.book}:c03:s0001`))).json()) as {
      audio: Record<string, unknown>;
    };
    expect(j.audio).toMatchObject({ requested: [3, 4, 5, 6] });
    expect(j.audio).not.toHaveProperty('whole_book');
    expect(await t.cron()).toEqual([]);
  });
});

describe('zlecanie audio', () => {
  it('book.yml dostaje input audio=true; licznik audio niezależny od limitu USD', async () => {
    const t = setup(AUDIO_ON);
    setManifest(t, ['ready', 'pending', 'pending', 'pending']);
    const r = await t.call(progress(t.book, `g${t.book}:c01:s0010`));
    const j = (await r.json()) as Record<string, unknown>;
    expect(j).toMatchObject({
      requested: [2, 3],
      usage: { batches: 2, audio_batches: 3 }, // 2 z tekstem + 1 uzupełnienie (batch 1)
      audio: { with_text: [2, 3] },
    });
    const d = dispatchesOf(t, 'book.yml');
    expect(d.length).toBe(1);
    expect(d[0]!.body).toMatchObject({
      inputs: { batches: '2-3', mock: 'false', audio: 'true' },
    });
    // batch 1 (gotowy tekstowo, bez audio) uzupełnia audio.yml
    const a = dispatchesOf(t, 'audio.yml');
    expect(a.map((c) => c.body)).toEqual([
      // szybki start: czytelnik jest w batchu 1 (tekst gotowy) -> from_sid
      {
        ref: 'main',
        inputs: { book: t.book, batches: '1', from_sid: `g${t.book}:c01:s0010` },
        return_run_details: true,
      },
    ]);
  });

  it('book.yml bez wejścia audio (422) -> ponowienie bez audio, limit audio zwrócony', async () => {
    const t = setup(AUDIO_ON);
    t.gh.rejectAudioInput = true;
    setManifest(t, ['ready', 'pending'], ['ready']);
    const r = await t.call(progress(t.book, `g${t.book}:c01:s0010`));
    const j = (await r.json()) as Record<string, unknown>;
    expect(j).toMatchObject({
      requested: [2],
      usage: { audio_batches: 0 },
      audio: { with_text: [] },
    });
    const d = dispatchesOf(t, 'book.yml');
    expect(d.length).toBe(2);
    expect(d[1]!.body).toMatchObject({ inputs: { batches: '2' } });
    expect((d[1]!.body as { inputs: object }).inputs).not.toHaveProperty('audio');
  });

  it('uzupełnianie: okno k…k+LOOKAHEAD, bez ready/processing, idempotentne, dzienny limit audio', async () => {
    const t = setup({ ...AUDIO_ON, MAX_AUDIO_BATCHES_PER_DAY: '2', LOOKAHEAD: '3' });
    t.gh.dispatchStatus = 200;
    setManifest(
      t,
      ['ready', 'ready', 'ready', 'ready', 'ready', 'ready'],
      [undefined, undefined, 'processing', 'failed', undefined, 'ready'],
    );
    // k = 2 -> okno audio 2..5: 2 (brak), 3 processing (pomijany), 4 failed, 5 (brak)
    const r1 = await t.call(progress(t.book, `g${t.book}:c02:s0010`));
    const j1 = (await r1.json()) as { audio: Record<string, unknown>; requested: number[] };
    expect(j1.requested).toEqual([]);
    expect(j1.audio).toMatchObject({ requested: [2, 4], deferred: [5], limited: 'daily_audio' });
    expect(dispatchesOf(t, 'audio.yml').map((c) => (c.body as { inputs: unknown }).inputs)).toEqual(
      [
        { book: t.book, batches: '2', from_sid: `g${t.book}:c02:s0010` }, // batch czytelnika: szybki start
        { book: t.book, batches: '4' },
      ],
    );
    // powtórzenie: nic nowego (blokada), limit wyczerpany
    const r2 = await t.call(progress(t.book, `g${t.book}:c02:s0010`));
    const j2 = (await r2.json()) as { audio: Record<string, unknown> };
    expect(j2.audio).toMatchObject({ requested: [], in_progress: [2, 4], deferred: [5] });
    expect(dispatchesOf(t, 'audio.yml').length).toBe(2);
    // book_status pokazuje licznik audio
    const st = await tool(t, 'book_audio_status', { book: t.book });
    expect(st.structuredContent).toMatchObject({
      enabled: true,
      audio_ready: 1,
      batches_total: 6,
      worker: { in_flight: [2, 4], failed: [] },
      usage: { audio_batches: 2, max_audio_batches_per_day: 2 },
    });
    expect((st.structuredContent.batches as unknown[])[0]).toEqual({
      n: 1,
      status: 'ready',
      audio: 'pending',
    });
  });

  it('run audio zakończony bez audio -> ponowienie, po MAX_ATTEMPTS failed; gotowe -> czyszczenie', async () => {
    const t = setup({
      ...AUDIO_ON,
      RUN_CHECK_SECONDS: '0',
      LOOKAHEAD: '1',
      AUDIO_WHOLE_BOOK: 'false',
    });
    t.gh.dispatchStatus = 200;
    setManifest(t, ['ready', 'ready', 'ready']);
    const sid = `g${t.book}:c02:s0001`;
    await t.call(progress(t.book, sid)); // audio 2-3 -> run 1001
    expect(dispatchesOf(t, 'audio.yml').length).toBe(1);
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'failure' });
    t.clock.tick(1000);
    const r2 = (await (await t.call(progress(t.book, sid))).json()) as {
      audio: { requested: number[] };
    };
    expect(r2.audio.requested).toEqual([2, 3]); // ponowienie (próba 2)
    t.gh.runs.set('1002', { status: 'completed', conclusion: 'failure' });
    t.clock.tick(1000);
    const r3 = (await (await t.call(progress(t.book, sid))).json()) as {
      audio: { requested: number[]; failed_batches: number[] };
    };
    expect(r3.audio).toMatchObject({ requested: [], failed_batches: [2, 3] });
    expect(dispatchesOf(t, 'audio.yml').length).toBe(2);
  });

  it('brak audio.yml (404) nie psuje odpowiedzi tekstowej', async () => {
    const t = setup(AUDIO_ON);
    t.gh.missingWorkflows.add('audio.yml');
    setManifest(t, ['ready', 'pending']);
    const r = await t.call(progress(t.book, `g${t.book}:c01:s0010`));
    expect(r.status).toBe(202);
    const j = (await r.json()) as Record<string, unknown>;
    expect(j).toMatchObject({
      requested: [2],
      audio: { failed: [{ range: '1', error: 'github_http_404' }], requested: [] },
    });
  });

  it('AUDIO_ENABLED=false: book.yml bez wejścia audio, brak audio.yml, brak pola audio w odpowiedzi', async () => {
    const t = setup({ AUDIO_ENABLED: 'false' });
    setManifest(t, ['ready', 'pending']);
    const r = await t.call(progress(t.book, `g${t.book}:c01:s0010`));
    const j = (await r.json()) as Record<string, unknown>;
    expect(j).not.toHaveProperty('audio');
    const d = t.gh.dispatches();
    expect(d.length).toBe(1);
    expect((d[0]!.body as { inputs: object }).inputs).not.toHaveProperty('audio');
  });
});
