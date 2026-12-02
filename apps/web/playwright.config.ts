import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

// Lokalnie: systemowy Chrome (CHROME_PATH lub /usr/bin/google-chrome); w CI: kanał "chrome".
const localChrome = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const useLocal = existsSync(localChrome);

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: 'http://localhost:4173',
    ...(useLocal ? { launchOptions: { executablePath: localChrome } } : { channel: 'chrome' }),
  },
  webServer: {
    command: 'npm run build && EG_E2E_API_STUB=1 npm run preview',
    url: 'http://localhost:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
