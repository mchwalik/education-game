import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// Izolacja crossOrigin (COOP/COEP) włącza SharedArrayBuffer => WASM wielowątkowy.
// Wyłącz: LAB_ISOLATED=0 (do porównania wydajności jednowątkowej).
const isolated = process.env.LAB_ISOLATED !== '0';
const headers = isolated
  ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }
  : {};

export default defineConfig({
  base: './',
  resolve: {
    alias: {
      '@eg/tts': fileURLToPath(new URL('../../packages/tts/src/index.ts', import.meta.url)),
    },
  },
  server: { headers, host: true },
  preview: { headers, host: true },
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000 },
  optimizeDeps: { exclude: ['@huggingface/transformers'] },
});
