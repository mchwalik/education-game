/**
 * Publiczne typy @eg/tts. Kształty po stronie przeglądarki (fazy, stan, `SentenceInput`, `WordTiming`,
 * `SentenceAudio`…) są zdefiniowane w `@eg/contracts` (src/tts.ts) — tu tylko je re-eksportujemy, żeby
 * reszta pakietu i aplikacje miały jedno źródło prawdy. Konfiguracja silnika (`TtsConfig`) zostaje tutaj.
 */
import type { Backend, Dtype } from '@eg/contracts';

export type {
  Backend,
  Dtype,
  ModelProgress,
  PrefetchOptions,
  Priority,
  SentenceAudio,
  SentenceAudioInfo,
  SentenceInput,
  SpeakOptions,
  SynthStats,
  TtsEngine,
  TtsPhase,
  TtsState,
  WordAlignment,
  WordAvailability,
  WordTiming,
} from '@eg/contracts';

export interface TtsConfig {
  /** domyślnie `onnx-community/Kokoro-82M-v1.0-ONNX-timestamped` */
  modelId?: string;
  /** host z wagami (HF lub mirror) */
  modelHost?: string;
  /** domyślnie `af_heart` */
  voice?: string;
  speed?: number;
  /** wymuszenie backendu; domyślnie auto (WebGPU jeśli dostępne, inaczej WASM) */
  backend?: Backend | 'auto';
  /** wymuszenie kwantyzacji; domyślnie auto (webgpu: fp32, wasm: q8) */
  dtype?: Dtype | 'auto';
  /** liczba wątków WASM (wymaga crossOriginIsolated, inaczej 1) */
  numThreads?: number;
  /** próg pewności, poniżej którego nie oferujemy odsłuchu wyrazu */
  confidenceThreshold?: number;
  /** skąd brać dane misaki-js (słowniki, tagger); domyślnie jsDelivr */
  misakiDataUrl?: string;
  /** baza dla plików wasm ONNX Runtime (domyślnie jsDelivr wg Transformers.js) */
  wasmPaths?: string;
  /** słownik wymowy: słowo (małe litery) -> fonemy Kokoro */
  pronunciations?: Record<string, string>;
  /** maks. rozmiar cache audio w bajtach (LRU) */
  cacheMaxBytes?: number;
  /** wersja słownika/reguł – zmiana unieważnia cache */
  lexiconVersion?: string;
}

export interface ResolvedTtsConfig extends Required<
  Omit<TtsConfig, 'wasmPaths' | 'pronunciations' | 'misakiDataUrl'>
> {
  wasmPaths?: string;
  pronunciations: Record<string, string>;
  misakiDataUrl: string;
}
