/// <reference lib="webworker" />
import { KokoroEngine } from '../engine/kokoro-engine';
import { serveEngine } from './serve';

// Punkt wejścia Web Workera: `new Worker(new URL('@eg/tts/worker', import.meta.url), { type: 'module' })`.
serveEngine(self as unknown as Parameters<typeof serveEngine>[0], new KokoroEngine());
