import type { InitInfo, SynthEngine, SynthRequest, SynthResult } from './engine';
import { defaultTokens, core } from './align';
import { wordConfidence } from './timings';
import type { ModelProgress, ResolvedTtsConfig, WordTiming } from './types';

export interface MockOptions {
  /** opóźnienie syntezy (ms) */
  delayMs?: number;
  /** id zdań, dla których synteza ma się nie udać */
  failIds?: string[];
  /** sekundy audio na znak tekstu */
  secPerChar?: number;
}

/** Atrapa modelu do testów i trybu demo: sinus o długości zależnej od tekstu + równomierne znaczniki słów. */
export class MockEngine implements SynthEngine {
  calls: string[] = [];
  initCalls = 0;
  disposed = false;
  constructor(private opt: MockOptions = {}) {}

  async init(cfg: ResolvedTtsConfig, onProgress: (p: ModelProgress) => void): Promise<InitInfo> {
    this.initCalls++;
    onProgress({ file: 'model.onnx', loaded: 50, total: 100 });
    onProgress({ file: 'model.onnx', loaded: 100, total: 100 });
    return {
      backend: 'wasm',
      dtype: cfg.dtype === 'auto' ? 'q8' : cfg.dtype,
      numThreads: 1,
      crossOriginIsolated: false,
      loadMs: 1,
      breakdown: { model: 1, g2p: 0, voice: 0 },
      notes: [],
    };
  }

  async synth(req: SynthRequest): Promise<SynthResult> {
    if (this.opt.delayMs) await new Promise((r) => setTimeout(r, this.opt.delayMs));
    this.calls.push(req.input.id);
    if (this.opt.failIds?.includes(req.input.id))
      throw new Error(`Mock: błąd syntezy ${req.input.id}`);
    const sr = 24000;
    const tokens = req.input.tokens ?? defaultTokens(req.input.text);
    const secPer = this.opt.secPerChar ?? 0.06;
    let t = 0.1;
    const words: WordTiming[] = [];
    tokens.forEach((tok, i) => {
      const dur = Math.max(0.05, core(tok).length * secPer);
      if (core(tok)) {
        const w = {
          tokenIndex: i,
          text: tok,
          start: t,
          end: t + dur,
          alignment: 'exact' as const,
          phonemeCount: core(tok).length,
        };
        words.push({ ...w, confidence: wordConfidence(w) });
      }
      t += dur + 0.05;
    });
    const total = Math.ceil((t + 0.1) * sr);
    const pcm = new Int16Array(total);
    for (let i = 0; i < total; i++)
      pcm[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / sr) * 3000);
    return {
      pcm,
      sampleRate: sr,
      durationSec: total / sr,
      words,
      phonemes: tokens.join(' '),
      stats: {
        g2pMs: 0,
        inferMs: 1,
        totalMs: 1,
        segments: 1,
        modelTokens: tokens.length,
        rtf: 0.01,
      },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}
