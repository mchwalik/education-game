// Testy EG.audio (atrapa konektora MCP). Uruchomienie z katalogu repo:
//   NODE_PATH=$(npm root -g) npx playwright test -c artifact-kokoro/test/playwright.config.cjs
const { defineConfig, devices } = require('playwright/test');
module.exports = defineConfig({
  testDir: __dirname,
  timeout: 60000,
  reporter: 'list',
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'pixel7', use: { ...devices['Pixel 7'] } },
    { name: 'iphone13', use: { ...devices['iPhone 13'] } },
  ],
});
