import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';

// Migracje stosowane raz na plik testowy (magazyn jest izolowany per plik).
await applyD1Migrations(
  env.DB,
  (env as unknown as { TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1] }).TEST_MIGRATIONS,
);
