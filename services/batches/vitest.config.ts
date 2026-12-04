import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: './src/index.ts',
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        compatibilityDate: '2026-12-01',
        // WARTOSCI TESTOWE - nie sa prawdziwymi sekretami.
        bindings: {
          GITHUB_TOKEN: 'test-gh-token',
          GITHUB_REPO: 'octo/eg-test',
          DISPATCH_MOCK: 'false',
          MCP_PATH_SECRET: 'test-mcp-path-secret-0123456789',
          REST_TOKEN: 'test-rest-token',
          ALLOWED_BOOKS: '45',
          OPEN_BOOKS: 'false',
          LOOKAHEAD: '2',
          ALLOWED_ORIGINS: 'https://app.example.test',
          MAX_BATCHES_PER_DAY: '6',
          MAX_DISPATCHES_PER_DAY: '5',
          MAX_USD_PER_DAY: '5',
          RATE_PER_IP_PER_MIN: '1000',
          RATE_GLOBAL_PER_MIN: '1000',
          // audio wyłączone w starych testach (book.yml bez inputu audio); test/audio.test.ts włącza je jawnie
          AUDIO_ENABLED: 'false',
        },
      },
    }),
  ],
});
