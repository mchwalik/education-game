import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

// Przeglądarka: CHROME_PATH, systemowy Chrome albo kanał "chrome" (w CI).
const localChrome = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const useLocal = existsSync(localChrome);
const PORT = 4180;

export default defineConfig({
  testDir: 'tests',
  testMatch: /.*\.spec\.mjs/,
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  outputDir: 'test-results/playwright',
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 412, height: 915 },
    locale: 'pl-PL',
    serviceWorkers: 'allow',
    ...(useLocal ? { launchOptions: { executablePath: localChrome } } : { channel: 'chrome' }),
  },
  webServer: {
    command: `PORT=${PORT} node tests/serve.mjs`,
    url: `http://localhost:${PORT}/index.html`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
