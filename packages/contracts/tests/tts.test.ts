import { describe, expect, it } from 'vitest';
import {
  AUDIO_META_SCHEMA_VERSION,
  TIMING_EPSILON_SEC,
  audioToMeta,
  metaToAudioInfo,
  validate,
  validateAudioMeta,
  wordTimingFromWire,
  wordTimingToWire,
  type AudioMeta,
  type SentenceAudioInfo,
  type WordTiming,
} from '../src/index.ts';

const words: WordTiming[] = [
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
    tokenIndex: 2,
    text: 'was',
    start: 0.3,
    end: 0.55,
    confidence: 0.6,
    alignment: 'isolated',
    phonemeCount: 3,
  },
  {
    tokenIndex: 3,
    text: 'here',
    start: 0.55,
    end: 0.9,
    confidence: 0.9,
    alignment: 'manual',
    phonemeCount: 3,
  },
];

const info = (over: Partial<SentenceAudioInfo> = {}): SentenceAudioInfo => ({
  sentenceId: 'g45:c04:s0072',
  textHash: `sha256:${'a'.repeat(64)}`,
  engineKey: 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped|q8|af_heart|1|0',
  sampleRate: 24000,
  durationSec: 0.9,
  words,
  phonemes: 'ʃi wʌz hɪɹ',
  createdAt: Date.UTC(2026, 11, 2, 12, 0, 0),
  ...over,
});

describe('TTS: konwertery przeglądarka ↔ sieć', () => {
  it('WordTiming w obie strony bez straty (sekundy, tylko zmiana nazw pól)', () => {
    for (const w of words) expect(wordTimingFromWire(wordTimingToWire(w))).toEqual(w);
    expect(wordTimingToWire(words[0]!)).toMatchObject({ token_index: 0, start: 0, end: 0.3 });
  });
  it('audioToMeta daje poprawne metadane, a metaToAudioInfo oddaje opis audio', () => {
    const meta = audioToMeta(info(), { voice: 'af_heart' });
    expect(meta.schema_version).toBe(AUDIO_META_SCHEMA_VERSION);
    expect(meta.format).toEqual({ mime: 'audio/wav', sample_rate: 24000, channels: 1 });
    expect(meta.generated_at).toBe('2026-12-02T12:00:00.000Z');
    const v = validateAudioMeta(meta);
    expect(v.ok, JSON.stringify(v)).toBe(true);
    expect(metaToAudioInfo(meta)).toEqual(info());
  });
  it('bez fonemów i znaczników (np. speechSynthesis) metadane są poprawne', () => {
    const meta = audioToMeta(info({ words: [], phonemes: '' }), { voice: 'x', mime: 'audio/ogg' });
    expect(meta.phonemes).toBeUndefined();
    expect(validateAudioMeta(meta).ok).toBe(true);
    expect(metaToAudioInfo(meta).phonemes).toBe('');
  });
  it('wynik przechodzi przez JSON (sieć) bez zmian', () => {
    const meta = audioToMeta(info(), { voice: 'af_heart' });
    expect(validateAudioMeta(JSON.parse(JSON.stringify(meta))).ok).toBe(true);
  });
});

type Loose = Record<string, unknown>;

describe('TTS: walidacja audio-meta', () => {
  const base = () => audioToMeta(info(), { voice: 'af_heart' });
  const word = (a: AudioMeta, i: number) => a.words[i]!;

  it('odrzuca pola w milisekundach i nieznane pola (stary kształt)', () => {
    const a = base();
    (word(a, 0) as Loose).start_ms = 0;
    expect(validate('audio-meta', a).ok).toBe(false);
    const b = base() as unknown as Loose;
    b.duration_ms = 1500;
    expect(validate('audio-meta', b).ok).toBe(false);
  });
  it('odrzuca zły hash, alignment, pewność i brak sample_rate', () => {
    const mutations: ((a: AudioMeta) => void)[] = [
      (a) => (a.text_hash = 'f'.repeat(64)),
      (a) => ((word(a, 0) as Loose).alignment = 'model'),
      (a) => (word(a, 0).confidence = -0.1),
      (a) => delete (a.format as Loose).sample_rate,
    ];
    for (const mutate of mutations) {
      const a = base();
      mutate(a);
      expect(validate('audio-meta', a).ok).toBe(false);
    }
  });
  it('tolerancja zaokrągleń: nakładanie i wyjście za duration_sec w granicach epsilon', () => {
    const a = base();
    word(a, 1).start = word(a, 0).end - TIMING_EPSILON_SEC / 2;
    a.duration_sec = word(a, 2).end - TIMING_EPSILON_SEC / 2;
    expect(validateAudioMeta(a).ok).toBe(true);
    word(a, 1).start = word(a, 0).end - TIMING_EPSILON_SEC * 4;
    expect(validateAudioMeta(a).ok).toBe(false);
  });
  it('end < start jest błędem spójności', () => {
    const a = base();
    word(a, 0).start = 0.2;
    word(a, 0).end = 0.1;
    expect(validateAudioMeta(a).ok).toBe(false);
  });
});
