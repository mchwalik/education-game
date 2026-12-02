import { describe, expect, it } from 'vitest';
import { AdaptiveTts, KOKORO_MAX_RTF, type AdaptiveState } from '../src/adaptive';
import type { InitInfo, SynthEngine, SynthRequest } from '../src/engine';
import { MemoryAudioCache } from '../src/cache';
import { MockEngine } from '../src/mock-engine';
import { Tts } from '../src/tts';
import { WebSpeechTts, type SpeechSynthesisLike, type UtteranceLike } from '../src/web-speech';

/** Atrapa speechSynthesis: `speak` kończy się po `finish()`, `cancel` przerywa trwającą wypowiedź. */
class FakeSynth implements SpeechSynthesisLike {
  spoken: { text: string; lang: string; voice: unknown }[] = [];
  cancels = 0;
  private cur?: UtteranceLike;
  constructor(
    private voices = [
      { name: 'Polska', lang: 'pl-PL' },
      { name: 'Brit', lang: 'en-GB' },
      { name: 'Yank', lang: 'en-US' },
    ],
    private auto = true,
  ) {}
  getVoices() {
    return this.voices;
  }
  speak(u: UtteranceLike) {
    this.spoken.push({ text: u.text, lang: u.lang, voice: u.voice });
    this.cur = u;
    if (this.auto) queueMicrotask(() => this.finish());
  }
  finish() {
    const u = this.cur;
    this.cur = undefined;
    u?.onend?.();
  }
  fail(error: string) {
    const u = this.cur;
    this.cur = undefined;
    u?.onerror?.({ error });
  }
  cancel() {
    this.cancels++;
    const u = this.cur;
    this.cur = undefined;
    u?.onerror?.({ error: 'canceled' });
  }
}

const utt = (text: string): UtteranceLike => ({
  text,
  lang: '',
  rate: 1,
  voice: null,
  onend: null,
  onerror: null,
});
const speech = (synth: FakeSynth) => new WebSpeechTts({ synth, createUtterance: utt });

/** Silnik Kokoro o zadanym RTF (stats.rtf) albo z błędem ładowania. */
class RtfEngine extends MockEngine {
  constructor(
    private rtf: number,
    private failInit = false,
  ) {
    super();
  }
  override async init(...a: Parameters<MockEngine['init']>): Promise<InitInfo> {
    if (this.failInit) throw new Error('pobranie modelu nie powiodło się');
    return super.init(...a);
  }
  override async synth(req: SynthRequest) {
    const r = await super.synth(req);
    return { ...r, stats: { ...r.stats, rtf: this.rtf } };
  }
}
const kokoro = (engine: SynthEngine) => new Tts({}, { engine, cache: new MemoryAudioCache() });

describe('WebSpeechTts', () => {
  it('czyta zdanie głosem en-US (dokładny język przed en*), zwraca opis bez PCM i znaczników', async () => {
    const synth = new FakeSynth();
    const ws = speech(synth);
    const a = await ws.speakSentence('s1', 'Hello there.');
    expect(synth.spoken[0]).toMatchObject({
      text: 'Hello there.',
      lang: 'en-US',
      voice: { name: 'Yank' },
    });
    expect(a?.pcm.length).toBe(0);
    expect(a?.words).toEqual([]);
    expect(a?.engineKey.startsWith('web-speech|')).toBe(true);
    expect(ws.state.phase).toBe('ready');
  });

  it('bez głosu en-US bierze inny en*; bez żadnego en nie ustawia głosu', async () => {
    const s1 = new FakeSynth([{ name: 'Brit', lang: 'en-GB' }]);
    await speech(s1).speakSentence('s', 'x');
    expect(s1.spoken[0]!.voice).toMatchObject({ name: 'Brit' });
    const s2 = new FakeSynth([{ name: 'Polska', lang: 'pl-PL' }]);
    await speech(s2).speakSentence('s', 'x');
    expect(s2.spoken[0]!.voice).toBeNull();
  });

  it('słowo niedostępne: availability no-timing, speakWord false, prefetch 0', async () => {
    const ws = speech(new FakeSynth());
    expect(await ws.wordAvailability()).toEqual({ available: false, reason: 'no-timing' });
    expect(await ws.speakWord()).toBe(false);
    expect(ws.prefetch([{ id: 'a', text: 'b' }])).toBe(0);
  });

  it('stop i nowe zdanie przerywają poprzednie (undefined, bez błędu); błąd silnika odrzuca', async () => {
    const synth = new FakeSynth(undefined, false);
    const ws = speech(synth);
    const p1 = ws.speakSentence('a', 'one');
    const p2 = ws.speakSentence('b', 'two');
    expect(await p1).toBeUndefined();
    ws.stop();
    expect(await p2).toBeUndefined();
    expect(ws.state.phase).toBe('ready');
    const p3 = ws.speakSentence('c', 'three');
    synth.fail('synthesis-failed');
    await expect(p3).rejects.toThrow(/synthesis-failed/);
    expect(ws.state.error).toMatch(/synthesis-failed/);
  });
});

describe('AdaptiveTts', () => {
  it('Kokoro dość szybkie: zostaje na Kokoro, słowo dostępne, stan pokazuje silnik', async () => {
    const synth = new FakeSynth();
    const t = new AdaptiveTts(kokoro(new RtfEngine(0.5)), speech(synth));
    expect(t.state.engine).toBe('kokoro');
    for (let i = 0; i < 4; i++) await t.speakSentence(`s${i}`, `Sentence number ${i} here.`);
    expect(t.state.engine).toBe('kokoro');
    expect(t.state.fallbackReason).toBeUndefined();
    expect((await t.wordAvailability('s0', 0)).available).toBe(true);
    expect(synth.spoken).toHaveLength(0);
  });

  it('za wolne (średni RTF > próg po min. próbkach): kolejne zdania idą przez Web Speech; słowo niedostępne', async () => {
    const synth = new FakeSynth();
    const t = new AdaptiveTts(kokoro(new RtfEngine(KOKORO_MAX_RTF + 2)), speech(synth));
    const states: AdaptiveState[] = [];
    t.subscribe((s) => states.push(s));
    await t.speakSentence('s0', 'First one.');
    expect(t.state.engine).toBe('kokoro'); // jedna próbka to za mało
    await t.speakSentence('s1', 'Second one.');
    expect(t.state.engine).toBe('web-speech');
    expect(t.state.fallbackReason).toBe('too-slow');
    expect(states.some((s) => s.engine === 'web-speech' && s.fallbackReason === 'too-slow')).toBe(
      true,
    );
    const a = await t.speakSentence('s2', 'Third one.');
    expect(a?.pcm.length).toBe(0);
    expect(synth.spoken.map((x) => x.text)).toEqual(['Third one.']);
    expect(await t.wordAvailability('s2', 0)).toEqual({ available: false, reason: 'no-timing' });
    expect(await t.speakWord('s2', 0)).toBe(false);
    expect(t.prefetch([{ id: 'x', text: 'y' }])).toBe(0);
  });

  it('model się nie pobrał: to samo zdanie czytane zapasem, powód model-load-failed i komunikat błędu', async () => {
    const synth = new FakeSynth();
    const t = new AdaptiveTts(kokoro(new RtfEngine(0.1, true)), speech(synth));
    const a = await t.speakSentence('s0', 'Hello.');
    expect(a?.pcm.length).toBe(0);
    expect(synth.spoken.map((x) => x.text)).toEqual(['Hello.']);
    expect(t.state).toMatchObject({ engine: 'web-speech', fallbackReason: 'model-load-failed' });
    expect(t.state.primaryError).toMatch(/pobranie modelu/);
  });

  it('błąd syntezy pojedynczego zdania (model działa) nie przełącza silnika i jest zgłaszany', async () => {
    const eng = new MockEngine({ failIds: ['bad'] });
    const t = new AdaptiveTts(kokoro(eng), speech(new FakeSynth()));
    await expect(t.speakSentence('bad', 'Oops.')).rejects.toThrow();
    expect(t.state.engine).toBe('kokoro');
  });

  it('Kokoro niedostępne od startu: Web Speech z powodem kokoro-unavailable; brak obu: błąd', async () => {
    const t = new AdaptiveTts(undefined, speech(new FakeSynth()));
    expect(t.state).toMatchObject({ engine: 'web-speech', fallbackReason: 'kokoro-unavailable' });
    await t.speakSentence('a', 'Hi.');
    const none = new AdaptiveTts(undefined, undefined);
    expect(none.state.engine).toBe('none');
    await expect(none.speakSentence('a', 'Hi.')).rejects.toThrow(/Brak silnika/);
  });

  it('bez zapasu błąd ładowania modelu jest zgłaszany, silnik zostaje kokoro', async () => {
    const t = new AdaptiveTts(kokoro(new RtfEngine(0.1, true)), undefined);
    await expect(t.speakSentence('a', 'Hi.')).rejects.toThrow(/pobranie modelu/);
    expect(t.state.engine).toBe('kokoro');
  });

  it('setEngine: ręczny powrót do Kokoro czyści powód i okno RTF', async () => {
    const t = new AdaptiveTts(kokoro(new RtfEngine(0.2)), speech(new FakeSynth()));
    expect(t.setEngine('web-speech')).toBe(true);
    expect(t.state).toMatchObject({ engine: 'web-speech', fallbackReason: 'manual' });
    expect(t.setEngine('kokoro')).toBe(true);
    expect(t.state.engine).toBe('kokoro');
    expect(t.state.fallbackReason).toBeUndefined();
    expect(new AdaptiveTts(undefined, speech(new FakeSynth())).setEngine('kokoro')).toBe(false);
  });
});
