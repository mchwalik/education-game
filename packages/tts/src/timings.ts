import type { WordTiming } from './types';

/** Granice „rozsądnego” czasu na fonem (ms) – używane tylko do obniżania pewności. Zob. README (pomiar). */
export const PLAUSIBLE_MS_PER_PHONEME: readonly [number, number] = [25, 300];
export const MIN_WORD_MS = 150;

export interface IdSpan {
  tokenIndex: number;
  text: string;
  /** zakres indeksów wejścia modelu [idFrom, idTo) (z uwzględnieniem tokenu pad na indeksie 0) */
  idFrom: number;
  idTo: number;
  phonemeCount: number;
  alignment: WordTiming['alignment'];
}

export interface TimingInput {
  /** wyjście `durations` modelu timestamped, jedna wartość na token wejścia (ramki; float) */
  durations: ArrayLike<number>;
  /** liczba próbek audio zwrócona przez model dla tego segmentu */
  samples: number;
  sampleRate: number;
  spans: IdSpan[];
  /** przesunięcie segmentu w zdaniu (s) */
  offsetSec?: number;
  /** ramki obcięte z początku audio segmentu (cisza wiodąca) */
  trimStartFrames?: number;
}

export const MIN_FRAMES = 1;

/** Ramki całkowite jak w modelu (Kokoro: round, min 1). Suma × hop = liczba próbek. */
export function roundFrames(durations: ArrayLike<number>): Int32Array {
  const out = new Int32Array(durations.length);
  for (let i = 0; i < durations.length; i++)
    out[i] = Math.max(MIN_FRAMES, Math.round(Number(durations[i])));
  return out;
}

/**
 * Zamienia długości tokenów (ramki) na czasy słów. Model zwraca długości przed zaokrągleniem;
 * po zaokrągleniu (min 1) suma ramek × 600 = liczba próbek (zmierzone, zob. README). Dla pewności
 * skalujemy tak, by suma ramek dokładnie odpowiadała długości audio.
 */
export function buildWordTimings(inp: TimingInput): WordTiming[] {
  const n = inp.durations.length;
  const frames = roundFrames(inp.durations);
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cum[i + 1] = (cum[i] ?? 0) + (frames[i] ?? 0);
  const total = cum[n] ?? 0;
  const secPerFrame = total > 0 ? inp.samples / total / inp.sampleRate : 0;
  const off = (inp.offsetSec ?? 0) - (inp.trimStartFrames ?? 0) * secPerFrame;
  const out: WordTiming[] = [];
  for (const s of inp.spans) {
    const a = Math.max(0, Math.min(n, s.idFrom));
    const b = Math.max(a, Math.min(n, s.idTo));
    const start = off + (cum[a] ?? 0) * secPerFrame;
    const end = off + (cum[b] ?? 0) * secPerFrame;
    out.push({
      tokenIndex: s.tokenIndex,
      text: s.text,
      start,
      end,
      confidence: wordConfidence({
        start,
        end,
        phonemeCount: s.phonemeCount,
        alignment: s.alignment,
      }),
      alignment: s.alignment,
      phonemeCount: s.phonemeCount,
    });
  }
  return out;
}

const ALIGN_FACTOR: Record<WordTiming['alignment'], number> = {
  exact: 1,
  manual: 0.85,
  isolated: 0.8,
};

/**
 * Heurystyka pewności (0..1): iloczyn czynników
 *  - sposób dopasowania tokenu do fonemów,
 *  - czy czas na fonem mieści się w PLAUSIBLE_MS_PER_PHONEME (inaczej x0.5),
 *  - czy słowo trwa co najmniej MIN_WORD_MS (inaczej x0.5).
 * To NIE jest prawdopodobieństwo – służy do progu „oferować odsłuch wyrazu czy nie”.
 */
export function wordConfidence(
  w: Pick<WordTiming, 'start' | 'end' | 'phonemeCount' | 'alignment'>,
): number {
  const ms = Math.round((w.end - w.start) * 1e5) / 100; // 0.01 ms (odporność na błędy zmiennoprzecinkowe)
  if (!(ms > 0) || w.phonemeCount <= 0) return 0;
  let c = ALIGN_FACTOR[w.alignment];
  const per = ms / w.phonemeCount;
  if (per < PLAUSIBLE_MS_PER_PHONEME[0] || per > PLAUSIBLE_MS_PER_PHONEME[1]) c *= 0.5;
  if (ms < MIN_WORD_MS) c *= 0.5;
  return Math.round(c * 1000) / 1000;
}

/** Zakres wycinka słowa z lekkim marginesem, ograniczonym do połowy przerwy do sąsiadów. */
export function wordSliceRange(
  words: WordTiming[],
  tokenIndex: number,
  durationSec: number,
  padSec = 0.03,
): [number, number] | null {
  const sorted = words.filter((w) => w.end > w.start).sort((a, b) => a.start - b.start);
  const i = sorted.findIndex((w) => w.tokenIndex === tokenIndex);
  if (i < 0) return null;
  const w = sorted[i]!;
  const prev = sorted[i - 1];
  const next = sorted[i + 1];
  const lo = prev ? (prev.end + w.start) / 2 : 0;
  const hi = next ? (w.end + next.start) / 2 : durationSec;
  return [Math.max(lo, w.start - padSec), Math.min(hi, w.end + padSec)];
}
