// Głos wysokiej jakości (src/voice.js + eg-core.js): pobranie z ATRAPY (mały „model” i atrapa workera Kokoro przez
// route()), pasek postępu, wybór silnika (Kokoro vs głos systemowy), zapas speechSynthesis (niepobrany / błąd silnika /
// przekroczony czas), odsłuch 🔊 w Czytaniu, tryb samolotowy, usunięcie. Prawdziwy model: tests/voice-real.mjs (ręcznie).
import { test, expect } from '@playwright/test';
import { makeFixtures, mockApi } from './fixtures.mjs';

const MODEL_BYTES = 3 * 1048576 + 12345;
const HF = 'https://huggingface.co';
const MODEL_ID = 'eg-test/Kokoro-fake';

/* atrapa workera: ten sam protokół RPC co @eg/tts (init / synth / dispose) — sinus 0,25 s */
function fakeWorker({ initError = false, synthDelayMs = 30 } = {}) {
  return `
self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') {
    if (${initError}) return self.postMessage({ id: m.id, type: 'error', message: 'atrapa: init nie powiódł się' });
    return setTimeout(() => self.postMessage({ id: m.id, type: 'init-ok', info: { backend: 'wasm', dtype: 'q8', numThreads: 1, crossOriginIsolated: false, loadMs: 5, breakdown: {}, notes: [m.cfg.modelId, m.cfg.misakiDataUrl] } }), 20);
  }
  if (m.type === 'synth') {
    setTimeout(() => {
      const sr = 24000, n = sr / 4, pcm = new Int16Array(n);
      for (let i = 0; i < n; i++) pcm[i] = Math.round(Math.sin(i / 8) * 3000);
      self.postMessage({ id: m.id, type: 'synth-ok', result: { pcm, sampleRate: sr, durationSec: 0.25, words: [], phonemes: '', stats: { rtf: 0.4, g2pMs: 1, inferMs: 1, totalMs: 100, segments: 1, modelTokens: 3 } } }, [pcm.buffer]);
    }, ${synthDelayMs});
  }
  if (m.type === 'dispose') self.postMessage({ id: m.id, type: 'dispose-ok' });
};`;
}

function manifest() {
  const files = [
    {
      name: 'silnik',
      key: '/voice/test/kokoro-worker.js?v=1',
      url: '/voice/test/kokoro-worker.js?v=1',
      size: 0,
      type: 'text/javascript',
    },
    {
      name: 'onnx/model_quantized.onnx',
      key: `${HF}/${MODEL_ID}/resolve/main/onnx/model_quantized.onnx`,
      url: `${HF}/${MODEL_ID}/resolve/abc123/onnx/model_quantized.onnx`,
      size: MODEL_BYTES,
      type: 'application/octet-stream',
    },
    {
      name: 'tokenizer.json',
      key: `${HF}/${MODEL_ID}/resolve/main/tokenizer.json`,
      url: `${HF}/${MODEL_ID}/resolve/abc123/tokenizer.json`,
      size: 2,
      type: 'application/json',
    },
  ];
  return files;
}

/* atrapy: speechSynthesis (rejestruje wypowiedzi) + lista plików głosu */
async function setup(context, { worker = fakeWorker(), slowModelMs = 0 } = {}) {
  const hits = { model: 0, worker: 0, other: 0 };
  const workerSrc = worker;
  const files = manifest();
  files[0].size = Buffer.byteLength(workerSrc);
  const total = files.reduce((s, f) => s + f.size, 0);
  const man = {
    version: 'test-1',
    source: 'huggingface',
    modelId: MODEL_ID,
    modelHost: HF,
    revision: 'abc123',
    dtype: 'q8',
    voice: 'af_heart',
    worker: files[0].key,
    ortMjs: '/voice/test/ort.mjs',
    ortWasm: '/voice/test/ort.wasm',
    misakiPath: '/voice/test/misaki/',
    files,
    total,
  };
  await context.addInitScript((m) => {
    window.__EG_VOICE_MANIFEST__ = m;
    window.__spoken = [];
    const voice = {
      lang: 'en-GB',
      name: 'Atrapa GB',
      voiceURI: 'fake-gb',
      localService: true,
      default: true,
    };
    window.SpeechSynthesisUtterance = function (t) {
      this.text = t;
    };
    const synth = {
      paused: false,
      speaking: false,
      getVoices: () => [voice],
      addEventListener() {},
      removeEventListener() {},
      cancel() {},
      resume() {},
      pause() {},
      speak(u) {
        window.__spoken.push(u.text);
        setTimeout(() => u.onend && u.onend({}), 30);
      },
    };
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, get: () => synth });
  }, man);
  await context.route('**/voice/test/kokoro-worker.js*', (r) => {
    hits.worker++;
    return r.fulfill({ status: 200, contentType: 'text/javascript', body: workerSrc });
  });
  await context.route(`${HF}/${MODEL_ID}/**`, async (r) => {
    const u = r.request().url();
    if (u.endsWith('model_quantized.onnx')) {
      hits.model++;
      if (slowModelMs) await new Promise((res) => setTimeout(res, slowModelMs));
      return r.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        body: Buffer.alloc(MODEL_BYTES, 7),
        headers: { 'access-control-allow-origin': '*' },
      });
    }
    hits.other++;
    return r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: '{}',
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  return { hits, man };
}

async function screenFrame(page, name) {
  await expect
    .poll(() => page.frames().some((f) => f.url().includes(`/screens/${name}.html`)), {
      timeout: 15000,
    })
    .toBe(true);
  return page.frameLocator('#frame');
}
const vstate = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.EG.voice.state)));

test('Kolekcja: pobranie głosu z atrapy (pasek postępu) → odsłuch Kokoro (też 🔊 w Czytaniu i offline) → usunięcie', async ({
  page,
  context,
}) => {
  await mockApi(context, makeFixtures());
  const { hits, man } = await setup(context, { slowModelMs: 1500 });
  await page.goto('/?screen=kolekcja');
  const ko = await screenFrame(page, 'kolekcja');
  const get = ko.locator('#egHqGet');
  await expect(get).toBeVisible({ timeout: 20000 });
  await expect(get).toHaveText(
    `Pobierz głos wysokiej jakości (~${Math.round(man.total / 1048576)} MB)`,
  );
  // model NIE jest pobierany bez prośby (brak precache)
  expect(hits.model + hits.worker).toBe(0);
  await page.screenshot({ path: 'test-results/20-glos-przed-pobraniem.png' });

  await get.click();
  await expect(ko.locator('#egHqProg')).toBeVisible();
  await expect(ko.locator('#egHqPct')).toContainText('Pobieram:');
  await page.screenshot({ path: 'test-results/21-glos-pobieranie.png' });
  await expect(ko.locator('#egHqDone')).toBeVisible({ timeout: 20000 });
  await expect(ko.locator('#egHqMsg')).toContainText('działa bez internetu');
  expect(hits.model).toBe(1);
  const keys = await page.evaluate(async () =>
    (await (await caches.open('eg-tts-assets')).keys()).map((r) => r.url),
  );
  expect(keys).toHaveLength(3);
  expect(keys.some((k) => k.endsWith('/resolve/main/onnx/model_quantized.onnx'))).toBe(true);
  // service worker nie dubluje pakietu głosu w swoim cache
  const swHas = await page.evaluate(async () => {
    for (const k of await caches.keys()) {
      if (k === 'eg-tts-assets') continue;
      const c = await caches.open(k);
      if ((await c.keys()).some((r) => /voice\/test|model_quantized/.test(r.url))) return k;
    }
    return null;
  });
  expect(swHas).toBeNull();

  // odsłuch: Kokoro (atrapa workera), bez głosu systemowego
  await ko.locator('#egHqTest').click();
  await expect.poll(() => vstate(page).then((s) => s.engine)).toBe('ready');
  expect(
    await page.evaluate(() =>
      window.EG.speak('Hello there.', { language: 'en' }).then(() => window.EG.ttsEngine()),
    ),
  ).toBe('kokoro');
  expect(await page.evaluate(() => window.__spoken)).toEqual([]);
  await expect(ko.locator('#egHqMsg')).toContainText('Ostatnie generowanie: 0,4×');
  await page.screenshot({ path: 'test-results/22-glos-pobrany.png' });

  // 🔊 zdania w Czytaniu
  await page.evaluate(() => window.EG.nav('czytanie', { book: 45 }));
  const cz = await screenFrame(page, 'czytanie');
  await expect(cz.locator('.spk').first()).toBeVisible({ timeout: 20000 });
  await page.evaluate(() => {
    window.__spoken = [];
  });
  await cz.locator('.spk').first().click();
  await expect.poll(() => page.evaluate(() => window.EG.ttsEngine())).toBe('kokoro');
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => window.__spoken)).toEqual([]);

  // tryb samolotowy: po ponownym otwarciu aplikacji głos działa z cache (worker z adresu blob:)
  await context.setOffline(true);
  await page.reload();
  await page.waitForFunction(
    () => window.EG && window.EG.voice && window.EG.voice.state.status === 'installed',
    null,
    { timeout: 20000 },
  );
  expect(
    await page.evaluate(() =>
      window.EG.speak('Green Gables.', { language: 'en' }).then(() => window.EG.ttsEngine()),
    ),
  ).toBe('kokoro');
  await context.setOffline(false);

  // usunięcie
  await page.evaluate(() => window.EG.nav('kolekcja'));
  const ko2 = await screenFrame(page, 'kolekcja');
  page.once('dialog', (d) => d.accept());
  await ko2.locator('#egHqDel').click();
  await expect(ko2.locator('#egHqGet')).toBeVisible();
  expect(await page.evaluate(async () => (await caches.keys()).includes('eg-tts-assets'))).toBe(
    false,
  );
  expect(
    await page.evaluate(() =>
      window.EG.speak('Bye.', { language: 'en' }).then(() => window.EG.ttsEngine()),
    ),
  ).toBe('system');
});

test('zapas: głos niepobrany → speechSynthesis', async ({ page, context }) => {
  await mockApi(context, makeFixtures());
  const { hits } = await setup(context);
  await page.goto('/');
  await page.waitForFunction(
    () => window.EG && window.EG.voice && window.EG.voice.state.status === 'none',
  );
  const r = await page.evaluate(() =>
    window.EG.speak('Matthew Cuthbert', { language: 'en' }).then(() => [
      window.EG.ttsEngine(),
      window.__spoken,
    ]),
  );
  expect(r).toEqual(['system', ['Matthew Cuthbert']]);
  expect(hits.model + hits.worker).toBe(0);
});

test('zapas: silnik nie startuje (błąd workera) → speechSynthesis i komunikat w Kolekcji', async ({
  page,
  context,
}) => {
  await mockApi(context, makeFixtures());
  await setup(context, { worker: fakeWorker({ initError: true }) });
  await page.goto('/?screen=kolekcja');
  const ko = await screenFrame(page, 'kolekcja');
  await expect(ko.locator('#egHqGet')).toBeVisible({ timeout: 20000 });
  await page.evaluate(() => window.EG.voice.download());
  const r = await page.evaluate(() =>
    window.EG.speak('Avonlea', { language: 'en' }).then(() => [
      window.EG.ttsEngine(),
      window.__spoken,
    ]),
  );
  expect(r).toEqual(['system', ['Avonlea']]);
  expect((await vstate(page)).engine).toBe('failed');
  await expect(ko.locator('#egHqMsg')).toContainText('nie uruchomił się');
  // kolejne odsłuchy od razu głosem systemowym (bez ponownych prób w tej sesji)
  expect(await page.evaluate(() => window.EG.voice.active())).toBe(false);
});

test('zapas: Kokoro nie zdąży (limit czasu) → speechSynthesis; gotowe nagranie zostaje na kolejny raz', async ({
  page,
  context,
}) => {
  await mockApi(context, makeFixtures());
  await setup(context, { worker: fakeWorker({ synthDelayMs: 1200 }) });
  await page.goto('/');
  await page.waitForFunction(
    () => window.EG && window.EG.voice && window.EG.voice.state.status === 'none',
  );
  await page.evaluate(() => window.EG.voice.download());
  const r1 = await page.evaluate(() =>
    window.EG.speak('Slow sentence.', { language: 'en', deadlineMs: 300 }).then(() => [
      window.EG.ttsEngine(),
      window.__spoken,
    ]),
  );
  expect(r1).toEqual(['system', ['Slow sentence.']]);
  await page.waitForTimeout(1800);
  const r2 = await page.evaluate(() =>
    window.EG.speak('Slow sentence.', { language: 'en', deadlineMs: 300 }).then(() =>
      window.EG.ttsEngine(),
    ),
  );
  expect(r2).toBe('kokoro');
});

test('wyłączony głos wysokiej jakości → głos systemowy; ponowne włączenie → Kokoro', async ({
  page,
  context,
}) => {
  await mockApi(context, makeFixtures());
  await setup(context);
  await page.goto('/?screen=kolekcja');
  const ko = await screenFrame(page, 'kolekcja');
  await expect(ko.locator('#egHqGet')).toBeVisible({ timeout: 20000 });
  await ko.locator('#egHqGet').click();
  await expect(ko.locator('#egHqUse')).toBeChecked({ timeout: 20000 });
  await ko.locator('#egHqUse').uncheck();
  await expect(ko.locator('#egHqMsg')).toContainText('wyłączony');
  expect(
    await page.evaluate(() =>
      window.EG.speak('One.', { language: 'en' }).then(() => window.EG.ttsEngine()),
    ),
  ).toBe('system');
  await ko.locator('#egHqUse').check();
  expect(
    await page.evaluate(() =>
      window.EG.speak('Two.', { language: 'en', deadlineMs: 15000 }).then(() =>
        window.EG.ttsEngine(),
      ),
    ),
  ).toBe('kokoro');
});
