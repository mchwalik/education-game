import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));
  return {
    plugins: [
      cloudflareTest({
        main: './src/index.ts',
        miniflare: {
          compatibilityDate: '2026-12-01',
          d1Databases: ['DB'],
          r2Buckets: ['BUCKET'],
          // WARTOSCI TESTOWE - nie sa prawdziwymi sekretami.
          bindings: {
            TEST_MIGRATIONS: migrations,
            PIPELINE_TOKEN: 'test-pipeline-token-0123456789',
            GITHUB_DISPATCH_TOKEN: 'test-github-token',
            GITHUB_REPO: 'octo/eg-test',
            ACCESS_AUD: 'test-aud-tag',
            ACCESS_TEAM_DOMAIN: 'testteam.cloudflareaccess.com',
            ALLOWED_EMAILS: 'marcin@example.test',
            AUDIO_SERVICE_CLIENT_ID: 'audio-svc.access',
            APP_ORIGIN: 'https://app.example.test',
            MAX_EVENTS_PER_BATCH: '50',
            MAX_PACKAGE_BYTES: '1048576',
            MAX_AUDIO_BYTES: '65536',
          },
        },
      }),
    ],
    test: {
      setupFiles: ['./test/setup.ts'],
    },
  };
});
