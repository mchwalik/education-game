/**
 * TTS: kształty po stronie przeglądarki (wzorzec = kod `packages/tts`) oraz sieciowe metadane audio.
 *
 * Dwa światy, jeden zestaw pojęć:
 *  - **przeglądarka** (`WordTiming`, `SentenceAudio`, `TtsState`, `TtsEngine`…): TypeScript w camelCase,
 *    czasy w sekundach — tak jak je produkuje silnik Kokoro; to zwykłe typy, bez schematu JSON;
 *  - **sieć / R2** (`AudioMeta`, schemat `audio-meta`): JSON w snake_case (konwencja całego API), czasy
 *    TEŻ w sekundach (bez przeliczania jednostek), plus konwertery `wordTimingToWire` / `audioToMeta`
 *    i odwrotne. Plan awaryjny (audio generowane na komputerze) wysyła ten sam kształt metadanych.
 */
import {
  Type,
  int,
  obj,
  opt,
  strEnum,
  IsoTimestamp,
  NonEmptyString,
  SchemaVersion,
  SentenceId,
  type Static,
} from './common.ts';

// ---------------------------------------------------------------------------------------------
// Przeglądarka: typy silnika (wzorzec: packages/tts)
// ---------------------------------------------------------------------------------------------

export type Backend = 'webgpu' | 'wasm';
/** Kwantyzacje wspierane przez kokoro-js / Transformers.js. */
export type Dtype = 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16';

/** Jak dopasowano token do fonemów: dokładnie / osobno (np. espeak) / ręcznie (`overrides`). */
export const WORD_ALIGNMENT_VALUES = ['exact', 'isolated', 'manual'] as const;
export type WordAlignment = (typeof WORD_ALIGNMENT_VALUES)[number];

/** Zdanie podawane do syntezy. */
export interface SentenceInput {
  /** `sentence_id`, np. `g45:c04:s0072`. */
  id: string;
  text: string;
  /** Powierzchniowe formy tokenów z paczki książki (`tokens[].t`). Bez tego: podział po białych znakach. */
  tokens?: string[];
  /**
   * Ręcznie podane fonemy całego zdania (alfabet Kokoro/misaki) — omija G2P. Pole istnieje wyłącznie w
   * kontrakcie TTS; paczka książki go nie ma (zob. raport integracji).
   */
  phonemes?: string;
  /** Ręczna wymowa pojedynczych tokenów: indeks tokenu → fonemy (np. homografy). */
  overrides?: Record<number, string>;
}

/** Znacznik czasu jednego słowa (czasy w SEKUNDACH od początku audio zdania). */
export interface WordTiming {
  /** Indeks tokenu w `tokens` zdania. */
  tokenIndex: number;
  text: string;
  start: number;
  end: number;
  /** 0..1 — heurystyka pewności (do progu „czy oferować odsłuch wyrazu”), nie prawdopodobieństwo. */
  confidence: number;
  alignment: WordAlignment;
  /** Liczba fonemów słowa. */
  phonemeCount: number;
}

export interface SynthStats {
  g2pMs: number;
  inferMs: number;
  totalMs: number;
  /** Liczba segmentów modelu (długie zdania są dzielone na klauzule). */
  segments: number;
  /** Liczba tokenów wejściowych modelu (łącznie). */
  modelTokens: number;
  /** `totalMs / 1000 / durationSec` (mniej = szybciej). */
  rtf: number;
}

/** Opis wygenerowanego audio zdania bez ciężkich danych (to, co niosą metadane sieciowe). */
export interface SentenceAudioInfo {
  sentenceId: string;
  /** Odcisk tekstu + `overrides` + `phonemes` (`sha256:<hex>`, awaryjnie `fnv:<hex>`) — wykrywa nieaktualne audio. */
  textHash: string;
  /** Klucz silnika (model, kwantyzacja, głos, tempo, wersja słownika); zmiana unieważnia cache. */
  engineKey: string;
  sampleRate: number;
  durationSec: number;
  words: WordTiming[];
  /** Fonemy zdania (alfabet Kokoro). */
  phonemes: string;
  /** Epoka ms (`Date.now()`). */
  createdAt: number;
}

/** Wygenerowane audio zdania: PCM 16-bit mono + znaczniki słów. */
export interface SentenceAudio extends SentenceAudioInfo {
  pcm: Int16Array;
  stats: SynthStats;
}

export interface ModelProgress {
  /** Nazwa pliku w pobieraniu. */
  file: string;
  loaded: number;
  total: number;
}

export type TtsPhase = 'idle' | 'loading-model' | 'ready' | 'generating' | 'playing' | 'error';

export interface TtsState {
  phase: TtsPhase;
  backend?: Backend;
  dtype?: Dtype;
  voice: string;
  /** Postęp pobierania modelu (po plikach). */
  progress: Record<string, ModelProgress>;
  loadMs?: number;
  /** Liczba zadań oczekujących w kolejce (bez trwającego). */
  queued: number;
  /** Id zdania aktualnie generowanego/odtwarzanego. */
  currentSentenceId?: string;
  error?: string;
}

export type Priority = 'now' | 'chapter' | 'next' | 'vocab';

export interface PrefetchOptions {
  /** `chapter` — bieżący rozdział, `next` — następny, `vocab` — zdania słówek z kolekcji. */
  priority?: Exclude<Priority, 'now'>;
}

export interface WordAvailability {
  /** Czy oferować przycisk odsłuchu wyrazu. */
  available: boolean;
  reason?: 'not-generated' | 'no-timing' | 'low-confidence' | 'bad-token';
  confidence?: number;
}

/** Opcjonalne dane zdania przy `speakSentence` (reszta pól `SentenceInput` to `id` i `text`). */
export type SpeakOptions = Pick<SentenceInput, 'tokens' | 'phonemes' | 'overrides'>;

/**
 * Interfejs silnika, który zna aplikacja i gry (implementuje go `Tts` z `@eg/tts`).
 * Plan awaryjny (audio z R2) ma ten sam interfejs — różni się tylko źródłem `SentenceAudio`.
 */
export interface TtsEngine {
  readonly state: TtsState;
  /** Subskrypcja zmian `state`; zwraca funkcję anulującą. */
  subscribe(listener: (state: TtsState) => void): () => void;
  /** Czyta zdanie; `undefined`, gdy żądanie anulowano (stop / nowe zdanie). */
  speakSentence(
    id: string,
    text: string,
    options?: SpeakOptions,
  ): Promise<SentenceAudio | undefined>;
  /** Odsłuch pojedynczego słowa = wycinek audio zdania; `false`, gdy pewność poniżej progu. */
  speakWord(sentenceId: string, tokenIndex: number): Promise<boolean>;
  wordAvailability(sentenceId: string, tokenIndex: number): Promise<WordAvailability>;
  /** Kolejkuje generowanie w tle; zwraca liczbę dodanych do kolejki. */
  prefetch(sentences: SentenceInput[], options?: PrefetchOptions): number;
  isReady(id: string, text?: string): Promise<boolean>;
  cancelPrefetch(): number;
  /** Zatrzymuje odtwarzanie i anuluje oczekujące żądania odczytu (prefetch trwa). */
  stop(): void;
  /** Odblokowanie AudioContext (wołać z handlera kliknięcia). */
  unlock(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Sieć / R2: metadane audio (schemat `audio-meta`, JSON snake_case, czasy w sekundach)
// ---------------------------------------------------------------------------------------------

export const AUDIO_META_SCHEMA_VERSION = '1.0';

/** Tolerancja (s) na zaokrąglenia przy kontroli znaczników: nakładanie i wyjście poza `duration_sec`. */
export const TIMING_EPSILON_SEC = 0.005;

export const AudioWordTiming = obj(
  {
    token_index: int({ minimum: 0, description: 'Indeks tokenu w `sentence.tokens`.' }),
    text: NonEmptyString,
    start: Type.Number({ minimum: 0, description: 'Sekundy od początku audio zdania.' }),
    end: Type.Number({ minimum: 0, description: 'Sekundy od początku audio zdania (≥ start).' }),
    confidence: Type.Number({
      minimum: 0,
      maximum: 1,
      description: 'Heurystyka pewności 0..1 (próg odsłuchu wyrazu), nie prawdopodobieństwo.',
    }),
    alignment: strEnum(WORD_ALIGNMENT_VALUES, {
      description:
        '`exact` = token dopasowany dokładnie do fonemów, `isolated` = osobno (np. espeak), ' +
        '`manual` = ręczna wymowa z `overrides`.',
    }),
    phoneme_count: opt(int({ minimum: 0, description: 'Liczba fonemów słowa.' })),
  },
  { title: 'AudioWordTiming' },
);

/** Hash tekstu zdania z silnika TTS: `sha256:<64 hex>` (awaryjnie `fnv:<16 hex>` bez `crypto.subtle`). */
export const TEXT_HASH_PATTERN = '^(sha256:[0-9a-f]{64}|fnv:[0-9a-f]{16})$';

/**
 * Metadane jednego pliku audio zdania (sidecar JSON obok audio w R2; `GET/PUT /v1/audio/:sentence_id/meta`).
 * Puste `words` = silnik nie podał znaczników (np. `speechSynthesis`).
 */
export const AudioMeta = obj(
  {
    schema_version: SchemaVersion,
    sentence_id: SentenceId,
    text_hash: Type.String({ pattern: TEXT_HASH_PATTERN }),
    engine_key: NonEmptyString,
    voice: NonEmptyString,
    format: obj({
      mime: Type.String({
        pattern: '^audio/[a-z0-9.+-]+$',
        description:
          'Typ pliku audio przesłanego `PUT /v1/audio/:sentence_id` (TTS produkuje PCM → `audio/wav`).',
      }),
      sample_rate: int({ minimum: 1 }),
      channels: int({ minimum: 1 }),
    }),
    duration_sec: Type.Number({ minimum: 0 }),
    words: Type.Array(AudioWordTiming),
    phonemes: opt(Type.String()),
    generated_at: IsoTimestamp,
  },
  { title: 'AudioMeta' },
);

export type AudioWordTiming = Static<typeof AudioWordTiming>;
export type AudioMeta = Static<typeof AudioMeta>;

// ---------------------------------------------------------------------------------------------
// Konwertery przeglądarka ↔ sieć (tylko nazwy pól; jednostki są te same)
// ---------------------------------------------------------------------------------------------

export function wordTimingToWire(w: WordTiming): AudioWordTiming {
  return {
    token_index: w.tokenIndex,
    text: w.text,
    start: w.start,
    end: w.end,
    confidence: w.confidence,
    alignment: w.alignment,
    phoneme_count: w.phonemeCount,
  };
}

export function wordTimingFromWire(w: AudioWordTiming): WordTiming {
  return {
    tokenIndex: w.token_index,
    text: w.text,
    start: w.start,
    end: w.end,
    confidence: w.confidence,
    alignment: w.alignment,
    // pole opcjonalne w sieci; brak = nieznana liczba fonemów (0 → `wordConfidence` da 0, więc klient
    // powinien używać zapisanego `confidence`, a nie przeliczać go)
    phonemeCount: w.phoneme_count ?? 0,
  };
}

export interface AudioToMetaOptions {
  /** Głos użyty przy syntezie (`SentenceAudio` go nie niesie; bierze się z konfiguracji silnika). */
  voice: string;
  /** Typ pliku wysyłanego jako audio; domyślnie `audio/wav` (PCM16 mono). */
  mime?: string;
  /** Kanały pliku; domyślnie 1 (Kokoro = mono). */
  channels?: number;
}

/** `SentenceAudio` (albo samo `SentenceAudioInfo`) → metadane do `PUT /v1/audio/:sentence_id/meta`. */
export function audioToMeta(audio: SentenceAudioInfo, options: AudioToMetaOptions): AudioMeta {
  const meta: AudioMeta = {
    schema_version: AUDIO_META_SCHEMA_VERSION,
    sentence_id: audio.sentenceId,
    text_hash: audio.textHash,
    engine_key: audio.engineKey,
    voice: options.voice,
    format: {
      mime: options.mime ?? 'audio/wav',
      sample_rate: audio.sampleRate,
      channels: options.channels ?? 1,
    },
    duration_sec: audio.durationSec,
    words: audio.words.map(wordTimingToWire),
    generated_at: new Date(audio.createdAt).toISOString(),
  };
  if (audio.phonemes) meta.phonemes = audio.phonemes;
  return meta;
}

/** Metadane z sieci → opis audio po stronie przeglądarki (PCM i statystyki dochodzą z pliku/silnika). */
export function metaToAudioInfo(meta: AudioMeta): SentenceAudioInfo {
  return {
    sentenceId: meta.sentence_id,
    textHash: meta.text_hash,
    engineKey: meta.engine_key,
    sampleRate: meta.format.sample_rate,
    durationSec: meta.duration_sec,
    words: meta.words.map(wordTimingFromWire),
    phonemes: meta.phonemes ?? '',
    createdAt: Date.parse(meta.generated_at),
  };
}
