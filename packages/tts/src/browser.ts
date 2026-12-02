import { IdbAudioCache } from './cache';
import { resolveConfig } from './config';
import { WebAudioOutput } from './player';
import { AdaptiveTts } from './adaptive';
import { Tts } from './tts';
import type { TtsConfig } from './types';
import { WebSpeechTts, webSpeechSupported } from './web-speech';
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

/**
 * TTS z zapasem: Kokoro (znaczniki słów) → Web Speech (`speechSynthesis`, tylko zdanie), gdy Kokoro jest
 * niedostępne, za wolne (`KOKORO_MAX_RTF`) lub model się nie pobrał. Wybór silnika: `state.engine`.
 */
export function createAdaptiveBrowserTts(config: TtsConfig = {}): AdaptiveTts {
  let primary: Tts | undefined;
  try {
    if (typeof Worker !== 'undefined') primary = createBrowserTts(config);
  } catch {
    primary = undefined;
  }
  const fallback = webSpeechSupported() ? new WebSpeechTts() : undefined;
  return new AdaptiveTts(primary, fallback);
}
