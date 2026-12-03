// Zrzuty ekranu do Google Play: PWA z dist/ (serwer tests/serve.mjs, port 4180) + atrapa API z testów.
// Uruchom: EG_SKIP_CATALOG=1 npm run build -w apps/play; (cd apps/play && node tests/serve.mjs &); node docs/play-assets/make-screenshots.mjs
import { chromium } from '@playwright/test';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixtures, mockApi } from '../../apps/play/tests/fixtures.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), 'screenshots');
mkdirSync(OUT, { recursive: true });
const BASE = process.env.BASE_URL || 'http://localhost:4180';
const chrome = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const browser = await chromium.launch(
  existsSync(chrome) ? { executablePath: chrome } : { channel: 'chrome' },
);
const context = await browser.newContext({
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: 2.625,
  isMobile: true,
  hasTouch: true,
  locale: 'pl-PL',
});
const page = await context.newPage();
const books = makeFixtures();
await mockApi(context, books);
const frame = () => page.frameLocator('#frame');
const shot = (name) => page.screenshot({ path: join(OUT, name + '.png') });
const inFrame = (n) => page.frames().find((f) => f.url().includes(`/screens/${n}.html`));
const waitScreen = async (n) => {
  for (let i = 0; i < 100 && !inFrame(n); i++) await page.waitForTimeout(150);
  await page.waitForTimeout(600);
};

// 1. Biblioteka
await page.goto(BASE + '/');
await frame().locator('article.card[data-card="45"]').waitFor({ timeout: 20000 });
await page.waitForTimeout(1500);
await shot('01-biblioteka');

// 2. Czytanie + chmurka słowa
await frame().locator('[data-open="45"]').click();
await waitScreen('czytanie');
const cz = frame();
await cz.locator('#page .tok').first().waitFor({ timeout: 20000 });
await page.waitForTimeout(800);
const toks = cz.locator('#page .tok:not(.func):not(.pn)');
const n = await toks.count();
// dodaj ~10 słów do kolekcji (prawdziwy przepływ: dotknięcie -> chmurka -> „Dodaj do kolekcji”)
let added = 0;
for (let i = 0; i < n && added < 10; i += 3) {
  const t = toks.nth(i);
  await t.scrollIntoViewIfNeeded();
  await t.click();
  const b = cz.locator('button.save', { hasText: 'Dodaj do kolekcji' });
  if (await b.isVisible().catch(() => false)) {
    await b.click();
    added++;
  }
}
console.log('dodano słów:', added);
await page.evaluate(() => window.scrollTo(0, 0));
await cz.locator('#page').evaluate((e) => e.scrollIntoView());
const t0 = toks.nth(Number(process.env.WORD_IDX || 10));
await page.waitForTimeout(5500);
await t0.click();
await cz.locator('#toast').evaluate((e) => e.classList.remove('on'));
await page.waitForTimeout(600);
await shot('02-czytanie');

// 3. Utrwalanie: Luka, Krzyżówka, Pary
await page.evaluate(() => window.EG.nav('utrwalanie'));
await waitScreen('utrwalanie');
const ut = frame();
await ut.locator('#game').waitFor({ timeout: 20000 });
for (let k = 0; k < 8; k++) {
  const opt = ut.locator('#g1opts button[data-act="pick"]').nth(k % 4);
  await opt.waitFor({ timeout: 15000 });
  await opt.click();
  await ut.locator('#verdict').waitFor({ timeout: 10000 });
  if (!/Nie tym razem/.test(await ut.locator('#verdict').innerText())) break; // chcemy zrzut z dobrą odpowiedzią
  await ut.locator('#btn-next').click();
  await page.waitForTimeout(700);
}
await page.waitForTimeout(600);
await shot('03-gra-luka');
await ut.locator('#tab-5').click();
await page.waitForTimeout(1200);
await shot('04-gra-krzyzowka');
await ut.locator('#tab-6').click();
await page.waitForTimeout(1200);
await shot('05-gra-pary');

// 4. Kolekcja
await page.evaluate(() => window.EG.nav('kolekcja'));
await waitScreen('kolekcja');
await frame().locator('#list li').first().waitFor({ timeout: 15000 });
await page.waitForTimeout(600);
await shot('06-kolekcja');
await frame().locator('#egBackup').scrollIntoViewIfNeeded();
await page.waitForTimeout(400);
await shot('07-kolekcja-kopia');

// 5. Offline i internet
await page.evaluate(() => window.EG.nav('kolekcja'));
await waitScreen('kolekcja');
await frame().locator('a[href^="/screens/info.html"]').click();
await waitScreen('info');
await page.waitForTimeout(800);
await shot('08-offline-i-internet');

await browser.close();
