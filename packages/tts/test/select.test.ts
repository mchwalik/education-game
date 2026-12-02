import { describe, expect, it } from 'vitest';
import { chooseRuntime } from '../src/select';

const env = { hasWebGpu: false, crossOriginIsolated: false, hardwareConcurrency: 8 };

describe('chooseRuntime', () => {
  it('WebGPU -> webgpu + fp32 (zalecenie README kokoro-js)', () => {
    expect(chooseRuntime({ ...env, hasWebGpu: true })).toEqual({
      backend: 'webgpu',
      dtype: 'fp32',
      numThreads: 1,
    });
  });
  it('bez WebGPU -> wasm + q8', () => {
    expect(chooseRuntime(env)).toMatchObject({ backend: 'wasm', dtype: 'q8' });
  });
  it('bez crossOriginIsolated wątki WASM = 1', () => {
    expect(chooseRuntime(env).numThreads).toBe(1);
    expect(chooseRuntime({ ...env, crossOriginIsolated: true }).numThreads).toBeGreaterThan(1);
  });
  it('wątki ograniczone liczbą rdzeni i prośbą', () => {
    expect(
      chooseRuntime(
        { ...env, crossOriginIsolated: true, hardwareConcurrency: 2 },
        { numThreads: 8 },
      ).numThreads,
    ).toBe(2);
    expect(chooseRuntime({ ...env, crossOriginIsolated: true }, { numThreads: 3 }).numThreads).toBe(
      3,
    );
  });
  it('wymuszenie webgpu bez WebGPU spada na wasm', () => {
    expect(chooseRuntime(env, { backend: 'webgpu' }).backend).toBe('wasm');
  });
  it('wymuszona kwantyzacja ma pierwszeństwo', () => {
    expect(chooseRuntime(env, { dtype: 'q4' }).dtype).toBe('q4');
    expect(chooseRuntime({ ...env, hasWebGpu: true }, { dtype: 'fp16' }).dtype).toBe('fp16');
  });
});
