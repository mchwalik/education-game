import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { IdbAudioCache, MemoryAudioCache, audioBytes, cacheKey } from '../src/cache';
import { hashText } from '../src/hash';
import type { SentenceAudio } from '../src/types';

function audio(id: string, samples = 1000): SentenceAudio {
  return {
    sentenceId: id,
    textHash: 'h',
    engineKey: 'e',
    sampleRate: 24000,
    pcm: new Int16Array(samples).fill(7),
    durationSec: samples / 24000,
    words: [
      {
        tokenIndex: 0,
        text: 'a',
        start: 0,
        end: 0.01,
        confidence: 1,
        alignment: 'exact',
        phonemeCount: 1,
      },
    ],
    phonemes: 'a',
    stats: { g2pMs: 0, inferMs: 0, totalMs: 0, segments: 1, modelTokens: 3, rtf: 0 },
    createdAt: 1,
  };
}

describe('cacheKey / hashText', () => {
  it('klucz zawiera silnik, id i hash tekstu', () => {
    expect(cacheKey('g45:c01:s0001', 'sha:abc', 'm|q8|af_heart')).toBe(
      'm|q8|af_heart#g45:c01:s0001#sha:abc',
    );
  });
  it('hash jest deterministyczny i zależy od tekstu', async () => {
    expect(await hashText('a')).toBe(await hashText('a'));
    expect(await hashText('a')).not.toBe(await hashText('b'));
  });
});

describe.each([
  ['MemoryAudioCache', (max: number) => new MemoryAudioCache(max)],
  ['IdbAudioCache', (max: number) => new IdbAudioCache('t-' + Math.random(), max)],
])('%s', (_name, make) => {
  it('put/get/has/delete/clear', async () => {
    const c = make(1e9);
    expect(await c.has('k')).toBe(false);
    await c.put('k', audio('s1'));
    expect(await c.has('k')).toBe(true);
    const got = await c.get('k');
    expect(got?.sentenceId).toBe('s1');
    expect(got?.pcm[0]).toBe(7);
    expect(got?.words[0]?.text).toBe('a');
    expect((await c.stats()).count).toBe(1);
    await c.delete('k');
    expect(await c.get('k')).toBeUndefined();
    await c.put('a', audio('a'));
    await c.put('b', audio('b'));
    await c.clear();
    expect((await c.stats()).count).toBe(0);
  });

  it('eksmisja LRU po przekroczeniu limitu bajtów', async () => {
    const one = audioBytes(audio('x'));
    const c = make(one * 2 + 10);
    await c.put('1', audio('1'));
    await new Promise((r) => setTimeout(r, 3));
    await c.put('2', audio('2'));
    await new Promise((r) => setTimeout(r, 3));
    await c.get('1'); // odśwież '1' => najstarsze jest '2'
    await new Promise((r) => setTimeout(r, 10));
    await c.put('3', audio('3'));
    expect(await c.has('2')).toBe(false);
    expect(await c.has('1')).toBe(true);
    expect(await c.has('3')).toBe(true);
  });
});
