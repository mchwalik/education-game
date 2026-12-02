// Pomiar w prawdziwym Chrome (Playwright): pobranie modelu, ładowanie z cache, generowanie zdań, RTF, znaczniki słów.
// Użycie: node scripts/measure.mjs <nazwa> '<json konfiguracji>' [ids,po,przecinku] [--cold-only]
// Przykład: node scripts/measure.mjs q8-1t '{"backend":"wasm","dtype":"q8","threads":1}'
// Wyniki: measure-out/<nazwa>.json. To pomiar tego środowiska (sandbox), NIE telefonu.
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const name = process.argv[2];
const cfg = JSON.parse(process.argv[3] ?? '{}');
const ids =
  process.argv[4] && !process.argv[4].startsWith('--') ? process.argv[4].split(',') : undefined;
const coldOnly = process.argv.includes('--cold-only');
const gpuFlags = process.env.LAB_GPU === '1';
const isolated = process.env.LAB_ISOLATED !== '0';
const PORT = Number(process.env.LAB_PORT ?? 5199) + (isolated ? 0 : 1);
const outDir = path.join(here, '..', 'measure-out');
fs.mkdirSync(outDir, { recursive: true });

const server = spawn(
  'npx',
  ['vite', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
  {
    cwd: path.join(here, '..'),
    env: { ...process.env, LAB_ISOLATED: isolated ? '1' : '0' },
    stdio: 'ignore',
  },
);
await new Promise((r) => setTimeout(r, 4000));

const chrome = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy;
const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  ...(proxy ? { proxy: { server: proxy, bypass: '127.0.0.1,localhost' } } : {}),
  args: [
    '--no-sandbox',
    ...(gpuFlags
      ? [
          '--enable-unsafe-webgpu',
          '--enable-unsafe-swiftshader',
          '--use-angle=swiftshader',
          '--use-webgpu-adapter=swiftshader',
          '--enable-features=Vulkan',
        ]
      : []),
  ],
});
const context = await browser.newContext();
const result = {
  name,
  cfg,
  isolated,
  gpuFlags,
  ids,
  loadavg: os.loadavg(),
  cpus: os.cpus().length,
  chrome: browser.version(),
  when: new Date().toISOString(),
};

async function session(label, run) {
  const page = await context.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  page.on(
    'console',
    (m) =>
      ['error', 'warning'].includes(m.type()) &&
      errs.push(m.type() + ': ' + m.text().slice(0, 300)),
  );
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.evaluate((c) => window.__lab.configure(c), cfg);
  const t0 = Date.now();
  await page.evaluate(() => window.__lab.load());
  const wall = Date.now() - t0;
  const r = await page.evaluate(async () => (await window.__lab.results()).load);
  const state = await page.evaluate(() => document.getElementById('notes').textContent);
  const out = { label, wallMs: wall, load: r, notes: state, errors: errs.slice(0, 8) };
  if (run) await run(page, out);
  await page.close();
  return out;
}

result.cold = await session('cold', async (page, out) => {
  if (!out.load) return;
  out.run = await page.evaluate(async (ids) => {
    const t = performance.now();
    await window.__lab.runAll(ids);
    const wall = performance.now() - t;
    const res = await window.__lab.results();
    return { wallMs: wall, sentences: res.sentences };
  }, ids);
  out.homographs = undefined;
});
if (!coldOnly && result.cold.load) result.warm = await session('warm (cache przeglądarki)');

fs.writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(result, null, 1));
const l = result.cold.load;
console.log(
  name,
  l
    ? `backend=${l.backend} dtype=${l.dtype} thr=${l.numThreads} load=${l.loadMs}ms dl=${(l.downloadedBytes / 1048576).toFixed(1)}MB wall=${result.cold.wallMs}ms warmLoad=${result.warm?.load?.loadMs}ms`
    : 'LOAD FAILED: ' + result.cold.notes + ' ' + JSON.stringify(result.cold.errors),
);
const s = result.cold.run?.sentences?.filter((x) => x.audioSec);
if (s?.length) {
  const a = s.reduce((x, y) => x + y.audioSec, 0);
  const g = s.reduce((x, y) => x + y.genMs, 0) / 1000;
  console.log(
    `  ${s.length} zdań: audio ${a.toFixed(1)} s, gen ${g.toFixed(1)} s, RTF ${(g / a).toFixed(3)}`,
  );
}
await browser.close();
server.kill();
