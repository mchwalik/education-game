import type { InitInfo, SynthRequest, SynthResult } from '../engine';
import type { ModelProgress, ResolvedTtsConfig } from '../types';

export type ToWorker =
  | { id: number; type: 'init'; cfg: ResolvedTtsConfig }
  | { id: number; type: 'synth'; req: SynthRequest }
  | { id: number; type: 'dispose' };

export type FromWorker =
  | { type: 'progress'; progress: ModelProgress }
  | { id: number; type: 'init-ok'; info: InitInfo }
  | { id: number; type: 'synth-ok'; result: SynthResult }
  | { id: number; type: 'dispose-ok' }
  | { id: number; type: 'error'; message: string };
