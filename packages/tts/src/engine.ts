import type {
  ModelProgress,
  ResolvedTtsConfig,
  SentenceInput,
  SynthStats,
  WordTiming,
  Backend,
  Dtype,
} from './types';

export interface SynthRequest {
  input: SentenceInput;
  voice: string;
  speed: number;
}

export interface SynthResult {
  /** PCM 16-bit mono */
  pcm: Int16Array;
  sampleRate: number;
  durationSec: number;
  words: WordTiming[];
  phonemes: string;
  stats: SynthStats;
}

export interface InitInfo {
  backend: Backend;
  dtype: Dtype;
  numThreads: number;
  crossOriginIsolated: boolean;
  /** czas inicjalizacji (pobranie/odczyt modelu + sesja ONNX + G2P), ms */
  loadMs: number;
  /** rozbicie czasu ładowania (ms): model, g2p, voice */
  breakdown: Record<string, number>;
  /** szczegóły, np. powód awaryjnego przejścia z WebGPU na WASM */
  notes: string[];
}

/** Silnik syntezy: prawdziwy (Kokoro w workerze) albo atrapa w testach. */
export interface SynthEngine {
  init(cfg: ResolvedTtsConfig, onProgress: (p: ModelProgress) => void): Promise<InitInfo>;
  synth(req: SynthRequest): Promise<SynthResult>;
  dispose(): Promise<void>;
}
