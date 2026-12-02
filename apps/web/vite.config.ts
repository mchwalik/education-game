import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/**
 * Tylko testy e2e (EG_E2E_API_STUB=1): atrapa API pod tym samym originem co PWA — `/v1/ping` zwraca JSON
 * z licznikiem trafień. Pozwala sprawdzić, że service worker nie cache'uje `/v1/*` i nie podstawia HTML.
 */
function e2eApiStub(): Plugin {
  let hits = 0;
  return {
    name: 'eg-e2e-api-stub',
    configurePreviewServer(server) {
      server.middlewares.use('/v1/ping', (_req, res) => {
        hits++;
        res.setHeader('content-type', 'application/json');
        res.setHeader('cache-control', 'no-store'); // jak API: odpowiedź zawsze z sieci
        res.end(JSON.stringify({ ok: true, hits }));
      });
    },
  };
}

export default defineConfig({
  build: { outDir: 'dist', sourcemap: true },
  preview: { port: 4173, strictPort: true },
  plugins: process.env.EG_E2E_API_STUB ? [e2eApiStub()] : [],
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
