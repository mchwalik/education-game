import { describe, expect, it } from 'vitest';
import { buildWordTimings, roundFrames, wordConfidence, wordSliceRange } from '../src/timings';

describe('roundFrames', () => {
  it('zaokrągla i wymusza minimum 1 ramki (jak model)', () => {
    expect([...roundFrames([0.2, 1.4, 1.6, 14.86])]).toEqual([1, 1, 2, 15]);
  });
});

describe('buildWordTimings', () => {
  // ids: [pad, a, a, ' ', b, b, b, pad] ; ramki po 2 => hop = 600 próbek, 24 kHz => 25 ms/ramkę
  const durations = [4, 2, 2, 2, 2, 2, 2, 4];
  const samples = durations.reduce((s, x) => s + x, 0) * 600;
  it('liczy start/koniec słów z sumy ramek', () => {
    const w = buildWordTimings({
      durations,
      samples,
      sampleRate: 24000,
      spans: [
        { tokenIndex: 0, text: 'aa', idFrom: 1, idTo: 3, phonemeCount: 2, alignment: 'exact' },
        { tokenIndex: 1, text: 'bbb', idFrom: 4, idTo: 7, phonemeCount: 3, alignment: 'exact' },
      ],
    });
    expect(w[0]!.start).toBeCloseTo(4 * 0.025, 6);
    expect(w[0]!.end).toBeCloseTo(8 * 0.025, 6);
    expect(w[1]!.start).toBeCloseTo(10 * 0.025, 6);
    expect(w[1]!.end).toBeCloseTo(16 * 0.025, 6);
  });

  it('uwzględnia przesunięcie segmentu i obcięcie ciszy wiodącej', () => {
    const w = buildWordTimings({
      durations,
      samples,
      sampleRate: 24000,
      offsetSec: 1,
      trimStartFrames: 2,
      spans: [
        { tokenIndex: 0, text: 'aa', idFrom: 1, idTo: 3, phonemeCount: 2, alignment: 'exact' },
      ],
    });
    expect(w[0]!.start).toBeCloseTo(1 + (4 - 2) * 0.025, 6);
  });

  it('skaluje, gdy liczba próbek różni się od sumy ramek × 600', () => {
    const w = buildWordTimings({
      durations: [2, 2],
      samples: 4800, // 4 ramki × 600 = 2400 byłoby zgodne; 4800 wymusza skalowanie ×2
      sampleRate: 24000,
      spans: [
        { tokenIndex: 0, text: 'x', idFrom: 1, idTo: 2, phonemeCount: 1, alignment: 'exact' },
      ],
    });
    expect(w[0]!.end).toBeCloseTo(0.2, 6); // całe audio = 0.2 s, koniec ostatniego tokenu = koniec audio
  });
});

describe('wordConfidence', () => {
  const base = { start: 0, end: 0.3, phonemeCount: 4, alignment: 'exact' as const };
  it('pełna pewność dla sensownego, dokładnie dopasowanego słowa', () => {
    expect(wordConfidence(base)).toBe(1);
  });
  it('obniża za dopasowanie osobne/ręczne', () => {
    expect(wordConfidence({ ...base, alignment: 'isolated' })).toBe(0.8);
    expect(wordConfidence({ ...base, alignment: 'manual' })).toBe(0.85);
  });
  it('obniża za nierealny czas na fonem i za bardzo krótkie słowo', () => {
    expect(wordConfidence({ ...base, end: 0.02 })).toBe(0.25);
    expect(wordConfidence({ ...base, phonemeCount: 1, end: 0.6 })).toBe(0.5);
  });
  it('zero dla pustych słów', () => {
    expect(wordConfidence({ ...base, phonemeCount: 0 })).toBe(0);
    expect(wordConfidence({ ...base, end: 0 })).toBe(0);
  });
});

describe('wordSliceRange', () => {
  const words = [
    {
      tokenIndex: 0,
      text: 'a',
      start: 0.1,
      end: 0.3,
      confidence: 1,
      alignment: 'exact' as const,
      phonemeCount: 2,
    },
    {
      tokenIndex: 1,
      text: 'b',
      start: 0.4,
      end: 0.7,
      confidence: 1,
      alignment: 'exact' as const,
      phonemeCount: 2,
    },
  ];
  it('dodaje margines, ale nie wchodzi w sąsiada (do połowy przerwy)', () => {
    const [a, b] = wordSliceRange(words, 0, 1)!;
    expect(a).toBeCloseTo(0.07, 6);
    expect(b).toBeCloseTo(0.33, 6);
    const [c, d] = wordSliceRange(words, 1, 1, 0.5)!;
    expect(c).toBeCloseTo(0.35, 6); // połowa przerwy 0.3..0.4
    expect(d).toBeCloseTo(1, 6);
  });
  it('null dla nieznanego tokenu', () => {
    expect(wordSliceRange(words, 9, 1)).toBeNull();
  });
});
