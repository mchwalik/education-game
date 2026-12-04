import { beforeEach, describe, expect, it } from 'vitest';
import { clearCache } from '../src/github';
import { clearAudioCache } from '../src/audio';
import { DAY, makeManifest, progress, rpc, setup, type Status } from './helpers';

/**
 * „Czytaj dalej” (04.12.2026): audio batcha z pozycją czytelnika i następnego dla każdej książki —
 * book_progress z audio_only (aplikacja przy otwarciu Biblioteki) i cron Workera (resumeTick).
 */

beforeEach(() => {
  clearCache();
  clearAudioCache();
});

const R = {
  AUDIO_ENABLED: 'true',
  LOOKAHEAD: '3',
  RUN_CHECK_SECONDS: '0',
  MAX_AUDIO_IN_FLIGHT: '2',
  AUDIO_RESUME_BOOKS_PER_TICK: '50',
  AUDIO_RESUME_PER_TICK: '2',
};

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

function setManifest(t: T, statuses: Status[], audio: (string | undefined)[] = []) {
  const m = makeManifest(t.book, statuses);
  m.batches.forEach((b, i) => {
    if (audio[i] !== undefined) Object.assign(b, { audio: audio[i] });
  });
  t.gh.files.set(`books/${t.book}/manifest.json`, JSON.stringify(m));
}

const audioInputs = (t: T) =>
  t.gh
    .dispatches()
    .filter((c) => c.url.includes('/workflows/audio.yml/'))
    .map((c) => (c.body as { inputs: Record<string, string> }).inputs);
const textDispatches = (t: T) =>
  t.gh.dispatches().filter((c) => c.url.includes('/workflows/book.yml/'));
const mine = <X extends { book: string }>(t: T, xs: X[]) => xs.filter((x) => x.book === t.book);

describe('book_progress audio_only', () => {
  it('batch z pozycją + następny, szybki start od zdania; tekstu nie zleca; powtórka idempotentna', async () => {
    const t = setup(R);
    t.gh.dispatchStatus = 200;
    // tekst 1-5 gotowy, 6-8 pending (zwykły progress zleciłby tekst 6-8 — audio_only nie)
    setManifest(t, [...Array<Status>(5).fill('ready'), 'pending', 'pending', 'pending']);
    const sid = `g${t.book}:c05:s0120`;
    const r = await tool(t, 'book_progress', { book: t.book, sentence_id: sid, audio_only: true });
    expect(r.isError).toBe(false);
    expect(r.structuredContent).toMatchObject({
      audio_only: true,
      k: 5,
      sentence_id: sid,
      audio: { targets: [5, 6], ready: [], text_pending: [6], requested: [5] },
    });
    expect(audioInputs(t)).toEqual([{ book: t.book, batches: '5', from_sid: sid }]);
    expect(textDispatches(t)).toHaveLength(0);
    const r2 = await tool(t, 'book_progress', { book: t.book, sentence_id: sid, audio_only: true });
    expect(r2.structuredContent).toMatchObject({ audio: { requested: [], in_progress: [5] } });
    expect(audioInputs(t)).toHaveLength(1);
  });

  it('stare pełne audio (manifest processing, metadane bez gap_s) = grywalne; partial = brak', async () => {
    const t = setup(R);
    t.gh.dispatchStatus = 200;
    setManifest(t, Array<Status>(4).fill('ready'), [undefined, 'processing', 'processing']);
    t.gh.setAudioMeta(t.book, 2, 5000, { bitrate: 24000 }); // starszy format, bez gap_s/encoder_delay
    t.gh.setAudioMeta(t.book, 3, 900, { partial: true }); // tylko szybki start
    const sid = `g${t.book}:c02:s0010`;
    const r = await tool(t, 'book_progress', { book: t.book, sentence_id: sid, audio_only: true });
    expect(r.structuredContent).toMatchObject({
      k: 2,
      audio: { targets: [2, 3], ready: [2], requested: [3] },
    });
    // batch 3 to nie batch czytelnika -> bez from_sid
    expect(audioInputs(t)).toEqual([{ book: t.book, batches: '3' }]);
  });

  it('audio gotowe -> nic; bez zdania -> zapamiętana pozycja; zdanie spoza manifestu -> błąd', async () => {
    const t = setup(R);
    t.gh.dispatchStatus = 200;
    setManifest(t, Array<Status>(6).fill('ready'), [undefined, undefined, 'ready', 'ready']);
    const sid = `g${t.book}:c03:s0001`;
    const r = await tool(t, 'book_progress', { book: t.book, sentence_id: sid, audio_only: true });
    expect(r.structuredContent).toMatchObject({ k: 3, audio: { ready: [3, 4], requested: [] } });
    const r2 = await tool(t, 'book_progress', {
      book: t.book,
      sentence_id: null,
      audio_only: true,
    });
    expect(r2.structuredContent).toMatchObject({ k: 3, sentence_id: sid });
    const r3 = await tool(t, 'book_progress', {
      book: t.book,
      sentence_id: `g${t.book}:c40:s0001`,
      audio_only: true,
    });
    expect(r3.isError).toBe(true);
    expect(r3.structuredContent).toMatchObject({ error: 'unknown_sentence' });
    expect(audioInputs(t)).toHaveLength(0);
  });
});

describe('zwykły progress pamięta pozycję', () => {
  it('otwarcie lektury bez zdania: okno audio od zapamiętanej pozycji, nie od początku', async () => {
    const t = setup({ ...R, AUDIO_WHOLE_BOOK: 'false' });
    t.gh.dispatchStatus = 200;
    setManifest(t, Array<Status>(10).fill('ready'), Array(10).fill('ready').fill(undefined, 6));
    const sid = `g${t.book}:c07:s0100`;
    await t.call(progress(t.book, sid)); // audio 7-10 z szybkim startem
    expect(audioInputs(t)).toEqual([{ book: t.book, batches: '7-10', from_sid: sid }]);
    // nowa sesja: run poprzedni zakończony bez audio, aplikacja zgłasza otwarcie lektury bez zdania
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'failure' });
    t.clock.tick(2 * 3_600_000);
    const j = (await (await t.call(progress(t.book, null))).json()) as {
      audio: { requested: number[] };
    };
    expect(j.audio.requested).toEqual([7, 8, 9, 10]);
    expect(audioInputs(t).at(-1)).toEqual({ book: t.book, batches: '7-10', from_sid: sid });
  });
});

describe('cron „Czytaj dalej”', () => {
  it('pozycja sprzed 10 dni: cron dogrywa batch czytelnika (szybki start) i następny', async () => {
    const t = setup(R);
    t.gh.dispatchStatus = 200;
    setManifest(t, Array<Status>(8).fill('ready'), ['ready', 'ready']);
    const sid = `g${t.book}:c06:s0042`;
    await tool(t, 'book_progress', { book: t.book, sentence_id: sid, audio_only: true });
    expect(audioInputs(t)).toEqual([{ book: t.book, batches: '6-7', from_sid: sid }]);
    // run nieudany (audio niegotowe) -> po 10 dniach (wpis „cała książka” dawno wygasł) cron zleca ponownie
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'failure' });
    t.clock.tick(10 * DAY);
    const c = await t.cronAll();
    expect(mine(t, c.resume)).toEqual([
      { book: t.book, k: 6, targets: [6, 7], ready: [], requested: [6, 7] },
    ]);
    expect(audioInputs(t).at(-1)).toEqual({ book: t.book, batches: '6-7', from_sid: sid });
    expect(textDispatches(t)).toHaveLength(0);
  });

  it('książka tylko na gałęzi wyników (bez zgłoszonej pozycji) -> batche 1-2; gotowe -> bez sprawdzania do zmiany pozycji', async () => {
    const t = setup(R);
    t.gh.dispatchStatus = 200;
    setManifest(t, [...Array<Status>(5).fill('ready'), 'pending']);
    t.gh.files.set(
      'books',
      JSON.stringify([
        { name: t.book, type: 'dir' },
        { name: 'x', type: 'file' },
      ]),
    );
    const c1 = await t.cronAll();
    expect(mine(t, c1.resume)).toEqual([
      { book: t.book, k: 0, targets: [1, 2], ready: [], requested: [1, 2] },
    ]);
    expect(audioInputs(t)).toEqual([{ book: t.book, batches: '1-2' }]);
    // audio 1-2 gotowe -> ok; reszta książki (3-5) przechodzi do trybu „cała książka”
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'success' });
    setManifest(t, [...Array<Status>(5).fill('ready'), 'pending'], ['ready', 'ready']);
    t.clock.tick(300_000);
    const c2 = await t.cronAll();
    expect(mine(t, c2.resume)).toEqual([
      { book: t.book, k: 0, targets: [1, 2], ready: [1, 2], requested: [] },
    ]);
    expect(mine(t, c2.whole)).toEqual([{ book: t.book, requested: [3, 4] }]);
    // następny przebieg: książka z gotowym miejscem czytelnika pominięta (bez zapytań o manifest)
    t.clock.tick(300_000);
    const before = t.gh.calls.length;
    const c3 = await t.cronAll();
    expect(mine(t, c3.resume)).toEqual([]);
    expect(
      t.gh.calls.slice(before).filter((x) => x.url.includes(`/books/${t.book}/manifest.json`)),
    ).toHaveLength(mine(t, c3.whole).length ? 1 : 0);
    // nowa pozycja -> sprawdzenie od razu
    setManifest(
      t,
      [...Array<Status>(5).fill('ready'), 'pending'],
      ['ready', 'ready', 'processing', 'processing'],
    );
    await tool(t, 'book_progress', {
      book: t.book,
      sentence_id: `g${t.book}:c05:s0001`,
      audio_only: true,
    });
    expect(audioInputs(t).at(-1)).toEqual({
      book: t.book,
      batches: '5',
      from_sid: `g${t.book}:c05:s0001`,
    });
  });

  it('limit na przebieg i limit równoległości', async () => {
    const t = setup({ ...R, AUDIO_RESUME_PER_TICK: '1', AUDIO_RESUME_MAX_IN_FLIGHT: '1' });
    t.gh.dispatchStatus = 200;
    setManifest(t, Array<Status>(4).fill('ready'));
    t.gh.files.set('books', JSON.stringify([{ name: t.book, type: 'dir' }]));
    const c1 = await t.cronAll();
    expect(mine(t, c1.resume)[0]).toMatchObject({ requested: [1], limited: 'per_call' });
    t.clock.tick(300_000);
    const c2 = await t.cronAll();
    expect(mine(t, c2.resume)[0]).toMatchObject({
      requested: [],
      in_progress: [1],
      limited: 'in_flight',
    });
  });

  it('AUDIO_RESUME=false: cron bez „Czytaj dalej”', async () => {
    const t = setup({ ...R, AUDIO_RESUME: 'false' });
    setManifest(t, Array<Status>(4).fill('ready'));
    t.gh.files.set('books', JSON.stringify([{ name: t.book, type: 'dir' }]));
    expect((await t.cronAll()).resume).toEqual([]);
    expect(audioInputs(t)).toHaveLength(0);
  });
});

describe('nowa książka: pierwszy dźwięk', () => {
  it('bez manifestu: batch 1 osobnym runem book.yml z from_sid (szybki start audio), 2-3 osobno', async () => {
    const t = setup(R);
    t.gh.dispatchStatus = 200;
    const r = await t.call(progress(t.book, null));
    expect(await r.json()).toMatchObject({ bootstrap: true, requested: [1, 2, 3] });
    const ins = textDispatches(t).map((c) => (c.body as { inputs: Record<string, string> }).inputs);
    expect(ins).toEqual([
      expect.objectContaining({ batches: '1', audio: 'true', from_sid: `g${t.book}:c01:s0001` }),
      expect.objectContaining({ batches: '2-3', audio: 'true' }),
    ]);
    expect(ins[1]).not.toHaveProperty('from_sid');
  });

  it('book.yml bez wejścia from_sid (422) -> batch 1 ponowiony z audio, bez szybkiego startu', async () => {
    const t = setup(R);
    t.gh.dispatchStatus = 200;
    t.gh.rejectFromSidInput = true;
    const r = await t.call(progress(t.book, null));
    expect(await r.json()).toMatchObject({ bootstrap: true, requested: [1, 2, 3] });
    const ok = textDispatches(t)
      .map((c) => (c.body as { inputs: Record<string, string> }).inputs)
      .filter((x) => !('from_sid' in x));
    expect(ok.map((x) => x.batches)).toEqual(['1', '2-3']);
  });
});
