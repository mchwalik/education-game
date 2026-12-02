import { IdbAudioCache } from './cache';
import { resolveConfig } from './config';
import { WebAudioOutput } from './player';
import { Tts } from './tts';
import type { TtsConfig } from './types';
import { WorkerEngine } from './worker/client';

/**
 * Składa TTS dla przeglądarki: Kokoro w Web Workerze (UI się nie blokuje), cache audio w IndexedDB,
 * odtwarzanie przez Web Audio. Bundler (Vite) rozpoznaje `new Worker(new URL(...))`.
 */
export function createBrowserTts(config: TtsConfig = {}): Tts {
  const cfg = resolveConfig(config);
  const worker = new Worker(new URL('./worker/worker.ts', import.meta.url), { type: 'module' });
  const engine = new WorkerEngine(worker, () => worker.terminate());
  return new Tts(config, {
    engine,
    cache: new IdbAudioCache('eg-tts', cfg.cacheMaxBytes),
    output: new WebAudioOutput(),
  });
}
