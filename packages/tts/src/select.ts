import type { Backend, Dtype } from './types';

export interface Environment {
  hasWebGpu: boolean;
  crossOriginIsolated: boolean;
  hardwareConcurrency: number;
}

export interface Runtime {
  backend: Backend;
  dtype: Dtype;
  numThreads: number;
}

export interface Prefs {
  backend?: Backend | 'auto';
  dtype?: Dtype | 'auto';
  numThreads?: number;
}

/**
 * Wybór backendu i kwantyzacji.
 * Reguły (źródło: README kokoro-js — „If using webgpu, we recommend dtype=fp32”):
 *  - WebGPU dostępne -> webgpu + fp32,
 *  - w przeciwnym razie WASM + q8 (najmniejszy wariant, który działa na CPU; rozmiary: README modelu / pomiary).
 * Wątki WASM > 1 tylko przy crossOriginIsolated (SharedArrayBuffer).
 */
export function chooseRuntime(env: Environment, prefs: Prefs = {}): Runtime {
  const wantBackend = prefs.backend ?? 'auto';
  const backend: Backend =
    wantBackend === 'auto'
      ? env.hasWebGpu
        ? 'webgpu'
        : 'wasm'
      : wantBackend === 'webgpu' && !env.hasWebGpu
        ? 'wasm'
        : wantBackend;
  const wantDtype = prefs.dtype ?? 'auto';
  const dtype: Dtype = wantDtype === 'auto' ? (backend === 'webgpu' ? 'fp32' : 'q8') : wantDtype;
  const maxThreads = env.crossOriginIsolated ? Math.max(1, env.hardwareConcurrency) : 1;
  const wanted =
    prefs.numThreads && prefs.numThreads > 0
      ? prefs.numThreads
      : Math.max(1, Math.min(4, env.hardwareConcurrency - 1));
  const numThreads = backend === 'wasm' ? Math.max(1, Math.min(maxThreads, wanted)) : 1;
  return { backend, dtype, numThreads };
}
