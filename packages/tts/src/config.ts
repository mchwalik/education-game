import type { ResolvedTtsConfig, TtsConfig } from './types';

export const DEFAULT_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped';
export const DEFAULT_VOICE = 'af_heart';
export const MISAKI_VERSION = '0.2.0';

export function resolveConfig(c: TtsConfig = {}): ResolvedTtsConfig {
  return {
    modelId: c.modelId ?? DEFAULT_MODEL_ID,
    modelHost: c.modelHost ?? 'https://huggingface.co',
    voice: c.voice ?? DEFAULT_VOICE,
    speed: c.speed ?? 1,
    backend: c.backend ?? 'auto',
    dtype: c.dtype ?? 'auto',
    numThreads: c.numThreads ?? 0,
    confidenceThreshold: c.confidenceThreshold ?? 0.7,
    misakiDataUrl:
      c.misakiDataUrl ?? `https://cdn.jsdelivr.net/npm/misaki-js@${MISAKI_VERSION}/data/`,
    wasmPaths: c.wasmPaths,
    pronunciations: c.pronunciations ?? {},
    cacheMaxBytes: c.cacheMaxBytes ?? 200 * 1024 * 1024,
    lexiconVersion: c.lexiconVersion ?? '0',
  };
}

/** Klucz silnika: zmiana któregokolwiek elementu unieważnia cache audio. */
export function engineKey(cfg: ResolvedTtsConfig, dtype: string): string {
  return [cfg.modelId, dtype, cfg.voice, cfg.speed, cfg.lexiconVersion].join('|');
}
