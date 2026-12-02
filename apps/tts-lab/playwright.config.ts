import { defineConfig } from '@playwright/test';
import fs from 'node:fs';

const chrome =
  process.env.CHROME_PATH ??
  (fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);
const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
const PORT = Number(process.env.LAB_PORT ?? 5199);

export default defineConfig({
  testDir: './tests',
  timeout: Number(process.env.LAB_TEST_TIMEOUT ?? 60_000),
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    headless: true,
    launchOptions: {
      ...(chrome ? { executablePath: chrome } : {}),
      ...(proxy ? { proxy: { server: proxy, bypass: '127.0.0.1,localhost' } } : {}),
      args: ['--no-sandbox'],
    },
  },
  webServer: {
    command: `npx vite --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: true,
    timeout: 60_000,
  },
});
