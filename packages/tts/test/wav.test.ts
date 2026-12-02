import { describe, expect, it } from 'vitest';
import { MockEngine } from '../src/mock-engine';
import { audioUploadParts, encodeWav, WAV_HEADER_BYTES } from '../src/wav';
import type { SentenceAudio } from '../src/types';

const ascii = (b: Uint8Array, from: number, n: number) =>
  String.fromCharCode(...b.slice(from, from + n));

describe('encodeWav', () => {
  it('nagłówek kanoniczny: RIFF/WAVE/fmt/data, PCM16 mono 24 kHz', () => {
    const pcm = Int16Array.from([0, 1, -1, 32767, -32768]);
    const w = encodeWav(pcm, 24000);
    const v = new DataView(w.buffer);
    expect(w.length).toBe(WAV_HEADER_BYTES + 10);
    expect(ascii(w, 0, 4)).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(36 + 10);
    expect(ascii(w, 8, 8)).toBe('WAVEfmt ');
    expect(v.getUint32(16, true)).toBe(16);
    expect(v.getUint16(20, true)).toBe(1);
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(24, true)).toBe(24000);
    expect(v.getUint32(28, true)).toBe(48000);
    expect(v.getUint16(32, true)).toBe(2);
    expect(v.getUint16(34, true)).toBe(16);
    expect(ascii(w, 36, 4)).toBe('data');
    expect(v.getUint32(40, true)).toBe(10);
  });

  it('dane to PCM bez zmian (round-trip) i PCM będący widokiem bufora nie psuje wyniku', () => {
    const big = Int16Array.from([9, 9, 100, -200, 300, 9]);
    const view = big.subarray(2, 5);
    const w = encodeWav(view, 16000);
    const back = new Int16Array(3);
    const v = new DataView(w.buffer);
    for (let i = 0; i < 3; i++) back[i] = v.getInt16(WAV_HEADER_BYTES + i * 2, true);
    expect([...back]).toEqual([100, -200, 300]);
  });

  it('puste PCM daje sam nagłówek; zła częstotliwość/kanały to błąd', () => {
    expect(encodeWav(new Int16Array(0), 24000).length).toBe(WAV_HEADER_BYTES);
    expect(() => encodeWav(new Int16Array(1), 0)).toThrow();
    expect(() => encodeWav(new Int16Array(1), 24000, 0)).toThrow();
  });
});

describe('audioUploadParts', () => {
  async function audio(): Promise<SentenceAudio> {
    const r = await new MockEngine().synth({
      input: { id: 'g45:c01:s0001', text: 'Hello brave world.' },
      voice: 'af_heart',
      speed: 1,
    });
    return {
      sentenceId: 'g45:c01:s0001',
      textHash: 'fnv:0123456789abcdef',
      engineKey: 'k',
      sampleRate: r.sampleRate,
      pcm: r.pcm,
      durationSec: r.durationSec,
      words: r.words,
      phonemes: r.phonemes,
      stats: r.stats,
      createdAt: Date.UTC(2026, 11, 2),
    };
  }

  it('daje WAV zgodny z meta (częstotliwość, czas trwania, mime) i znaczniki słów', async () => {
    const a = await audio();
    const up = audioUploadParts(a, { voice: 'af_heart' });
    expect(up.mime).toBe('audio/wav');
    expect(up.meta.format).toEqual({ mime: 'audio/wav', sample_rate: 24000, channels: 1 });
    expect(up.meta.voice).toBe('af_heart');
    expect(up.meta.words).toHaveLength(a.words.length);
    expect(up.meta.generated_at).toBe('2026-12-02T00:00:00.000Z');
    expect(up.wav.length).toBe(WAV_HEADER_BYTES + a.pcm.length * 2);
    expect(
      Math.abs(up.meta.duration_sec - (up.wav.length - WAV_HEADER_BYTES) / 2 / 24000),
    ).toBeLessThan(1e-9);
  });

  it('odmawia zdania bez PCM (np. Web Speech)', async () => {
    const a = { ...(await audio()), pcm: new Int16Array(0) };
    expect(() => audioUploadParts(a, { voice: 'x' })).toThrow(/nie ma PCM/);
  });
});
