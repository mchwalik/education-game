import type { InitInfo, SynthEngine, SynthRequest, SynthResult } from '../engine';
import type { ModelProgress, ResolvedTtsConfig } from '../types';
import type { FromWorker, ToWorker } from './protocol';
import type { PortLike } from './serve';

/** Strona okna: `SynthEngine` realizowany przez RPC do Web Workera (lub dowolnego `PortLike`). */
export class WorkerEngine implements SynthEngine {
  private seq = 0;
  private pending = new Map<
    number,
    { resolve: (v: FromWorker) => void; reject: (e: Error) => void }
  >();
  private onProgress?: (p: ModelProgress) => void;

  constructor(
    private port: PortLike,
    private terminate?: () => void,
  ) {
    port.addEventListener('message', (e: MessageEvent) => {
      const m = e.data as FromWorker;
      if (m.type === 'progress') return void this.onProgress?.(m.progress);
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.type === 'error') p.reject(new Error(m.message));
      else p.resolve(m);
    });
    port.start?.();
  }

  private call(msg: DistributiveOmit<ToWorker, 'id'>): Promise<FromWorker> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.port.postMessage({ ...msg, id });
    });
  }

  async init(cfg: ResolvedTtsConfig, onProgress: (p: ModelProgress) => void): Promise<InitInfo> {
    this.onProgress = onProgress;
    const r = await this.call({ type: 'init', cfg });
    if (r.type !== 'init-ok') throw new Error('Nieoczekiwana odpowiedź workera');
    return r.info;
  }

  async synth(req: SynthRequest): Promise<SynthResult> {
    const r = await this.call({ type: 'synth', req });
    if (r.type !== 'synth-ok') throw new Error('Nieoczekiwana odpowiedź workera');
    return r.result;
  }

  async dispose(): Promise<void> {
    await this.call({ type: 'dispose' }).catch(() => undefined);
    for (const p of this.pending.values()) p.reject(new Error('Worker zamknięty'));
    this.pending.clear();
    this.terminate?.();
  }
}

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
