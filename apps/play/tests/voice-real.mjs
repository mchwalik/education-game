// Ręczny test z PRAWDZIWYM modelem Kokoro (~128 MB z sieci): pobranie pakietu, odsłuch zdania i słowa, ponownie
// w trybie samolotowym. Nie jest częścią `npm run test:e2e` (sieć, czas). Użycie (po `npm run build`):
//   node tests/voice-real.mjs            # w sandboxie z proxy: HTTPS_PROXY jest przekazywane do Chrome
// Wynik 03.12.2026 (sandbox 2 rdzenie, bez GPU, Chrome headless): pobranie 2–4 s, pierwszy odsłuch z uruchomieniem
// silnika ~10–11 s, słowo ~4 s (RTF ~3), offline po przeładowaniu ~10–13 s; cache `eg-tts-assets`: 14 wpisów.
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = 4199;
const server = spawn(process.execPath, [join(HERE, 'serve.mjs')], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
await new Promise((r) => setTimeout(r, 800));
const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
const chrome = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const browser = await chromium.launch({
  ...(existsSync(chrome) ? { executablePath: chrome } : { channel: 'chrome' }),
  ...(proxy ? { proxy: { server: proxy, bypass: '127.0.0.1,localhost' } } : {}),
});
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
const t = () => Date.now();
const log = (label, t0, v) => console.log(label, ((t() - t0) / 1000).toFixed(1) + ' s', v);
try {
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(
    () => window.EG && window.EG.voice && window.EG.voice.state.status !== 'checking',
  );
  let t0 = t();
  log(
    'pobranie',
    t0,
    await page.evaluate(() => window.EG.voice.download().then(() => window.EG.voice.state.status)),
  );
  t0 = t();
  await page.evaluate(() => window.EG.voice.speak('Hello there, Anne.', { deadlineMs: 300000 }));
  log(
    'zdanie (z uruchomieniem silnika)',
    t0,
    JSON.stringify(await page.evaluate(() => window.EG.voice.state)),
  );
  t0 = t();
  log(
    'słowo przez EG.speak',
    t0,
    await page.evaluate(() =>
      window.EG.speak('Marilla', { language: 'en', deadlineMs: 300000 }).then(() =>
        window.EG.ttsEngine(),
      ),
    ),
  );
  await page.context().setOffline(true);
  await page.reload();
  await page.waitForFunction(
    () => window.EG && window.EG.voice && window.EG.voice.state.status === 'installed',
    null,
    { timeout: 20000 },
  );
  t0 = t();
  log(
    'offline: zdanie',
    t0,
    await page.evaluate(() =>
      window.EG.voice
        .speak('Green Gables.', { deadlineMs: 300000 })
        .then(() => window.EG.voice.state.engine),
    ),
  );
  console.log(
    'cache:',
    await page.evaluate(async () => (await (await caches.open('eg-tts-assets')).keys()).length),
  );
} finally {
  await browser.close();
  server.kill();
}
