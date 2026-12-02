export { Tts, type TtsDeps } from './tts';
export { createBrowserTts } from './browser';
export { resolveConfig, engineKey, DEFAULT_MODEL_ID, DEFAULT_VOICE } from './config';
export { chooseRuntime, type Environment, type Runtime, type Prefs } from './select';
export { MemoryAudioCache, IdbAudioCache, cacheKey, type AudioCache } from './cache';
export { PriorityQueue, CancelledError, PRIORITY_ORDER } from './queue';
export { WebAudioOutput, type AudioOutput } from './player';
export { MockEngine, type MockOptions } from './mock-engine';
export { WorkerEngine } from './worker/client';
export { serveEngine, type PortLike } from './worker/serve';
export { alignTokens, defaultTokens, core, type G2PToken, type WordSpan } from './align';
export {
  buildWordTimings,
  wordConfidence,
  wordSliceRange,
  roundFrames,
  PLAUSIBLE_MS_PER_PHONEME,
  MIN_WORD_MS,
} from './timings';
export { planSegments, boundaryStrength } from './segment';
export { hashText } from './hash';
export type { SynthEngine, SynthRequest, SynthResult, InitInfo } from './engine';
export * from './types';
