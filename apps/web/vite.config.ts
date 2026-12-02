import { defineConfig } from 'vitest/config';

export default defineConfig({
  build: { outDir: 'dist', sourcemap: true },
  preview: { port: 4173, strictPort: true },
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
