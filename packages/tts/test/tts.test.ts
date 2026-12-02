import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { IdbAudioCache, MemoryAudioCache } from '../src/cache';
import { MockEngine } from '../src/mock-engine';
import type { AudioOutput } from '../src/player';
import { CancelledError } from '../src/queue';
import { Tts } from '../src/tts';
import type { SentenceInput, TtsState } from '../src/types';

class FakeOutput implements AudioOutput {
  plays: { dur: number; start: number; end: number }[] = [];
  stops = 0;
  private resolveCur?: (r: 'ended' | 'stopped') => void;
  constructor(private hold = false) {}
  async play(pcm: Int16Array, sr: number, start = 0, end = Infinity) {
    this.plays.push({ dur: pcm.length / sr, start, end });
    if (!this.hold) return 'ended' as const;
    return new Promise<'ended' | 'stopped'>((r) => (this.resolveCur = r));
  }
  stop() {
    this.stops++;
    this.resolveCur?.('stopped');
    this.resolveCur = undefined;
  }
}

const S = (n: number, text = 'The quick brown fox jumps.'): SentenceInput => ({
  id: `g45:c01:s${String(n).padStart(4, '0')}`,
  text,
});

function setup(opts: { hold?: boolean; delayMs?: number; failIds?: string[] } = {}) {
  const engine = new MockEngine({ delayMs: opts.delayMs, failIds: opts.failIds });
  const output = new FakeOutput(opts.hold);
  const cache = new MemoryAudioCache();
  const tts = new Tts({ voice: 'af_heart' }, { engine, cache, output });
  return { engine, output, cache, tts };
}

describe('Tts – podstawy', () => {
  it('domyślny głos to af_heart', () => {
    expect(setup().tts.state.voice).toBe('af_heart');
  });

  it('speakSentence ładuje model raz, generuje, odtwarza i zapisuje w cache', async () => {
    const { engine, output, tts, cache } = setup();
    const s = S(1);
    const a = (await tts.speakSentence(s.id, s.text))!;
    expect(engine.initCalls).toBe(1);
    expect(engine.calls).toEqual([s.id]);
    expect(output.plays).toHaveLength(1);
    expect(a.words.length).toBe(5);
    expect((await cache.stats()).count).toBe(1);
    // drugi raz: z cache/pamięci, bez ponownej syntezy ani inicjalizacji
    await tts.speakSentence(s.id, s.text);
    expect(engine.calls).toEqual([s.id]);
    expect(engine.initCalls).toBe(1);
    expect(output.plays).toHaveLength(2);
  });

  it('stan: idle -> loading-model -> ready, z postępem pobierania', async () => {
    const { tts } = setup();
    const phases: string[] = [];
    const progress: number[] = [];
    tts.subscribe((s: TtsState) => {
      if (phases.at(-1) !== s.phase) phases.push(s.phase);
      const p = s.progress['model.onnx'];
      if (p) progress.push(p.loaded);
    });
    expect(tts.state.phase).toBe('idle');
    await tts.load();
    expect(phases[0]).toBe('loading-model');
    expect(phases.at(-1)).toBe('ready');
    expect(progress.slice(0, 2)).toEqual([50, 100]);
    expect(tts.state.progress['model.onnx']?.loaded).toBe(100);
    expect(tts.state.backend).toBe('wasm');
    expect(tts.state.dtype).toBe('q8');
    expect(tts.state.loadMs).toBe(1);
  });

  it('błąd modelu ustawia stan error i pozwala spróbować ponownie', async () => {
    const engine = new MockEngine();
    const spy = vi.spyOn(engine, 'init').mockRejectedValueOnce(new Error('sieć'));
    const tts = new Tts({}, { engine });
    await expect(tts.load()).rejects.toThrow('sieć');
    expect(tts.state.phase).toBe('error');
    expect(tts.state.error).toBe('sieć');
    await tts.load();
    expect(tts.state.phase).toBe('ready');
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('Tts – speakWord', () => {
  it('odtwarza wycinek audio zdania wg znaczników słowa', async () => {
    const { tts, output } = setup();
    const s = S(2);
    const a = (await tts.speakSentence(s.id, s.text))!;
    expect(await tts.speakWord(s.id, 1)).toBe(true);
    const w = a.words.find((x) => x.tokenIndex === 1)!;
    const last = output.plays.at(-1)!;
    expect(last.start).toBeLessThanOrEqual(w.start);
    expect(last.end).toBeGreaterThanOrEqual(w.end);
    expect(last.end - last.start).toBeLessThan(w.end - w.start + 0.1);
    expect(last.dur).toBeCloseTo(a.durationSec, 6); // ten sam bufor zdania
  });

  it('poniżej progu pewności nie odtwarza i zgłasza low-confidence', async () => {
    const engine = new MockEngine();
    const orig = engine.synth.bind(engine);
    engine.synth = async (req) => {
      const r = await orig(req);
      r.words[1]!.confidence = 0.3; // symulacja słowa o niepewnych znacznikach
      return r;
    };
    const output = new FakeOutput();
    const tts = new Tts({}, { engine, output });
    const s: SentenceInput = { id: 'g45:c01:s0003', text: 'alpha beta gamma' };
    await tts.speakSentence(s.id, s.text);
    const av = await tts.wordAvailability(s.id, 1);
    expect(av.available).toBe(false);
    expect(av.reason).toBe('low-confidence');
    const before = output.plays.length;
    expect(await tts.speakWord(s.id, 1)).toBe(false);
    expect(output.plays.length).toBe(before);
  });

  it('próg konfigurowalny', async () => {
    const engine = new MockEngine();
    const tts = new Tts({ confidenceThreshold: 0.1 }, { engine, output: new FakeOutput() });
    const s: SentenceInput = { id: 'x', text: 'I a x' };
    await tts.speakSentence(s.id, s.text);
    expect((await tts.wordAvailability(s.id, 1)).available).toBe(true);
  });

  it('token bez znaczników (interpunkcja) i nieznane zdanie', async () => {
    const { tts } = setup();
    const s: SentenceInput = { id: 'p', text: 'Hello -- there', tokens: ['Hello', '--', 'there'] };
    await tts.speakSentence(s.id, s.text, { tokens: s.tokens });
    expect((await tts.wordAvailability(s.id, 1)).reason).toBe('no-timing');
    await expect(tts.speakWord('nie-ma', 0)).rejects.toThrow(/nie było wcześniej podane/);
    expect((await tts.wordAvailability('nie-ma', 0)).reason).toBe('not-generated');
  });

  it('speakWord generuje zdanie, jeśli znane z prefetch, ale jeszcze nie gotowe', async () => {
    const { tts, engine } = setup();
    const s = S(4);
    tts.prefetch([s]);
    expect(await tts.speakWord(s.id, 0)).toBe(true);
    expect(engine.calls).toEqual([s.id]);
  });
});

describe('Tts – prefetch i kolejka', () => {
  it('prefetch generuje w tle wg priorytetów: chapter przed next, zdanie z żądania „now” wyprzedza', async () => {
    const { tts, engine } = setup({ delayMs: 10 });
    await tts.load();
    const ch = [S(10), S(11)];
    const nx = [S(20), S(21)];
    tts.prefetch(nx, { priority: 'next' });
    tts.prefetch(ch, { priority: 'chapter' });
    await new Promise((r) => setTimeout(r, 2)); // pierwsze zadanie już trwa
    void tts.speakSentence(S(99).id, S(99).text);
    await tts.idle();
    await new Promise((r) => setTimeout(r, 30));
    const order = engine.calls;
    expect(order).toHaveLength(5);
    // pierwsze zaczęło się to, co kolejka dostała pierwsze (S20); potem: now, chapter, next
    expect(order).toEqual([S(20).id, S(99).id, S(10).id, S(11).id, S(21).id]);
  });

  it('prefetch pomija zdania już w cache i nie dubluje', async () => {
    const { tts, engine } = setup();
    await tts.speakSentence(S(1).id, S(1).text);
    tts.prefetch([S(1), S(2), S(2)]);
    await tts.idle();
    await new Promise((r) => setTimeout(r, 10));
    expect(engine.calls.filter((c) => c === S(1).id)).toHaveLength(1);
    expect(engine.calls.filter((c) => c === S(2).id)).toHaveLength(1);
  });

  it('cache trwały między instancjami: nowa sesja nie syntezuje ponownie', async () => {
    const cache = new IdbAudioCache('persist-test', 1e9);
    const e1 = new MockEngine();
    await new Tts({}, { engine: e1, cache, output: new FakeOutput() }).speakSentence(
      's',
      'Hello world',
    );
    const e2 = new MockEngine();
    const t2 = new Tts({}, { engine: e2, cache, output: new FakeOutput() });
    await t2.speakSentence('s', 'Hello world');
    expect(e1.calls).toEqual(['s']);
    expect(e2.calls).toEqual([]);
  });

  it('zmiana tekstu lub silnika (głos) unieważnia cache', async () => {
    const cache = new MemoryAudioCache();
    const e = new MockEngine();
    await new Tts({}, { engine: e, cache }).speakSentence('s', 'Hello world');
    await new Tts({}, { engine: e, cache }).speakSentence('s', 'Hello there');
    await new Tts({ voice: 'af_bella' }, { engine: e, cache }).speakSentence('s', 'Hello world');
    expect(e.calls).toHaveLength(3);
  });

  it('błąd syntezy jednego zdania nie blokuje reszty i nie wywala prefetchu', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { tts, engine, cache } = setup({ failIds: [S(31).id] });
    tts.prefetch([S(30), S(31), S(32)]);
    await tts.idle();
    await new Promise((r) => setTimeout(r, 10));
    expect(engine.calls).toEqual([S(30).id, S(31).id, S(32).id]); // 31 próbowane i nieudane
    expect((await cache.stats()).count).toBe(2);
    warn.mockRestore();
  });
});

describe('Tts – stop', () => {
  it('stop zatrzymuje odtwarzanie, anuluje oczekujące „now”, a prefetch trwa', async () => {
    const { tts, output, engine } = setup({ hold: true, delayMs: 15 });
    await tts.load();
    tts.prefetch([S(50), S(51)], { priority: 'next' });
    const p1 = tts.speakSentence(S(40).id, S(40).text);
    await new Promise((r) => setTimeout(r, 40)); // 40 jest już odtwarzane
    expect(tts.state.phase).toBe('playing');
    tts.stop();
    expect(output.stops).toBeGreaterThan(0);
    await p1;
    expect(tts.state.phase).not.toBe('playing');
    await tts.idle();
    await new Promise((r) => setTimeout(r, 10));
    expect(engine.calls).toContain(S(51).id);
  });

  it('nowe speakSentence przerywa poprzednie odtwarzanie, a stare żądanie nie gra', async () => {
    const { tts, output } = setup({ hold: true, delayMs: 5 });
    const p1 = tts.speakSentence(S(60).id, S(60).text);
    const p2 = tts.speakSentence(S(61).id, S(61).text);
    await new Promise((r) => setTimeout(r, 60));
    tts.stop();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeUndefined(); // wyparte przez nowsze żądanie
    expect(r2).toBeDefined();
    // zagrane mogło być tylko najnowsze
    expect(output.plays.length).toBe(1);
  });

  it('stop() w trakcie generowania kończy speakSentence wynikiem undefined (bez błędu)', async () => {
    const { tts, output } = setup({ delayMs: 30 });
    const p = tts.speakSentence(S(80).id, S(80).text);
    await new Promise((r) => setTimeout(r, 5));
    tts.stop();
    expect(await p).toBeUndefined();
    expect(output.plays).toHaveLength(0);
  });

  it('getAudio dla nieznanego zdania odrzuca błędem, nie anulowaniem', async () => {
    const { tts } = setup({ delayMs: 20 });
    await tts.load();
    tts.prefetch([S(70)], { priority: 'next' });
    const p = tts.getAudio(S(71).id).catch((e) => e);
    tts.getAudio(S(70).id, 'now').catch(() => undefined);
    // 71 nie jest zarejestrowane => błąd 'Nieznane zdanie' (nie anulowanie); sprawdzamy, że kolejka nie wisi
    const r = await p;
    expect(r).toBeInstanceOf(Error);
    expect(r).not.toBeInstanceOf(CancelledError);
  });
});
