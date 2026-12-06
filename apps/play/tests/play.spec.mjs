// Scenariusze PWA Play (atrapa /p/v1 przez route()): start -> Biblioteka -> Czytanie -> dodanie słowa -> gra;
// limit nowej lektury; tryb samolotowy (context.setOffline) -> ponowne otwarcie pobranej książki z IndexedDB;
// pobranie całej książki / usunięcie; kopia zapasowa (eksport/import).
import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { makeFixtures, mockApi } from './fixtures.mjs';

const SHOTS = 'test-results';
mkdirSync(SHOTS, { recursive: true });
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${name}.png` });
const frame = (page) => page.frameLocator('#frame');
async function screenFrame(page, name) {
  await expect
    .poll(() => page.frames().some((f) => f.url().includes(`/screens/${name}.html`)), {
      timeout: 15000,
    })
    .toBe(true);
  return page.frames().find((f) => f.url().includes(`/screens/${name}.html`));
}
function collectErrors(page) {
  const errs = [];
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (
      m.type() === 'error' &&
      !/Failed to load resource|net::ERR_INTERNET_DISCONNECTED|404|503/.test(m.text())
    )
      errs.push(m.text());
  });
  return errs;
}

test('start → Biblioteka → Czytanie → słowo do kolekcji → gra; potem offline z IndexedDB', async ({
  page,
  context,
}) => {
  const books = makeFixtures();
  const calls = await mockApi(context, books);
  const errs = collectErrors(page);

  // 1. start: Biblioteka z katalogu /p/v1/catalog
  await page.goto('/');
  const bib = frame(page);
  await expect(bib.locator('article.card[data-card="45"]')).toBeVisible({ timeout: 20000 });
  await expect(bib.locator('article.card[data-card="1342"]')).toBeVisible();
  await expect(bib.locator('article.card[data-card="45"] h2')).toHaveText('Anne of Green Gables');
  await expect(bib.locator('article.card[data-card="45"] .eg-offbox')).toContainText(
    'Nic nie jest jeszcze pobrane',
  );
  await shot(page, '01-biblioteka');
  const catalogCall = calls.find((c) => c.path === '/p/v1/catalog');
  expect(catalogCall.device).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );

  // 2. czytanie książki 45 (batche 1–2 gotowe)
  await bib.locator('article.card[data-card="45"] [data-open="45"]').click();
  await screenFrame(page, 'czytanie');
  const cz = frame(page);
  await expect(cz.locator('#page .tok').first()).toBeVisible({ timeout: 20000 });
  await expect(cz.locator('#bookTitle')).toHaveText('Anne of Green Gables');
  await shot(page, '02-czytanie');
  expect(calls.some((c) => c.path === '/p/v1/books/45/batches/1')).toBe(true);

  // 3. dodanie słowa do kolekcji (tap w słowo -> chmurka -> „Dodaj do kolekcji”)
  const tok = cz.locator('#page .tok:not(.func):not(.pn)').first();
  const word = (await tok.textContent()).trim();
  await tok.click();
  await expect(cz.locator('button.save', { hasText: 'Dodaj do kolekcji' })).toBeVisible();
  await shot(page, '03-chmurka-slowa');
  await cz.locator('button.save', { hasText: 'Dodaj do kolekcji' }).click();
  const saved = await page.evaluate(() =>
    JSON.parse(window.EG.storage.getItem('eg_saved_v1') || '[]'),
  );
  expect(saved.length).toBeGreaterThan(0);
  expect(saved[0].bookNum || saved[0].book).toBeTruthy();

  // części czytane trafiły do IndexedDB (batche 1–2 rozdziału 1)
  await expect
    .poll(() => page.evaluate(() => window.EG.offline.status(45).then((s) => s.parts)), {
      timeout: 10000,
    })
    .toBeGreaterThanOrEqual(2);

  // 4. gra (Utrwalanie → Luka): wybór odpowiedzi
  await page.evaluate(() => window.EG.nav('utrwalanie'));
  await screenFrame(page, 'utrwalanie');
  const ut = frame(page);
  await expect(ut.locator('#game')).toBeVisible({ timeout: 20000 });
  const opt = ut.locator('#g1opts button[data-act="pick"]').first();
  await expect(opt).toBeVisible({ timeout: 15000 });
  await opt.click();
  await expect(ut.locator('#verdict')).toBeVisible({ timeout: 10000 });
  await shot(page, '04-gra-luka');

  // 5. Kolekcja: słowo jest na liście; sekcje Play
  await page.evaluate(() => window.EG.nav('kolekcja'));
  await screenFrame(page, 'kolekcja');
  const ko = frame(page);
  await expect(ko.locator('#list li').first()).toBeVisible({ timeout: 15000 });
  await expect(ko.locator('#egBackup')).toBeVisible();
  await expect(ko.locator('#egStoreList li')).toHaveCount(1);
  await expect(ko.locator('a[href^="/screens/info.html"]')).toBeVisible();
  await expect(ko.locator('a[href^="/privacy.html"]')).toBeVisible();
  await ko.locator('#egBackup').scrollIntoViewIfNeeded();
  await shot(page, '05-kolekcja-kopia-offline');

  // service worker zainstalowany (powłoka offline agenta OFFLINE)
  await page.evaluate(
    () => navigator.serviceWorker && navigator.serviceWorker.ready.then(() => true),
  );
  await page.waitForTimeout(1500);

  // 6. tryb samolotowy: ponowne otwarcie aplikacji i czytania pobranej książki z IndexedDB
  await context.setOffline(true);
  const before = calls.length;
  await page.goto('/?screen=biblioteka');
  const bibOff = frame(page);
  await expect(bibOff.locator('#egOffNote')).toContainText('Brak internetu', { timeout: 20000 });
  await expect(bibOff.locator('article.card[data-card="45"]')).toBeVisible();
  await expect(bibOff.locator('article.card[data-card="1342"]')).toHaveCount(0); // niepobrana — niewidoczna offline
  await expect(bibOff.locator('#egOfflineBadge .eg-off')).toBeVisible();
  await shot(page, '06-biblioteka-offline');
  await bibOff.locator('[data-open="45"]').click();
  await screenFrame(page, 'czytanie');
  const czOff = frame(page);
  await expect(czOff.locator('#page .tok').first()).toBeVisible({ timeout: 20000 });
  await expect(czOff.locator('#page')).toContainText(word);
  await shot(page, '07-czytanie-offline');
  expect(
    calls.slice(before).filter((c) => c.path.startsWith('/p/v1/books/45/batches')).length,
  ).toBe(0);
  await context.setOffline(false);

  expect(errs, errs.join('\n')).toEqual([]);
});

test('nowa lektura: limit urządzenia — czytelny komunikat po polsku', async ({ page, context }) => {
  const books = makeFixtures();
  const calls = await mockApi(context, books);
  await page.goto('/');
  const bib = frame(page);
  await expect(bib.locator('article.card[data-card="45"]')).toBeVisible({ timeout: 20000 });
  await bib.locator('#addBtn').click();
  await bib.locator('#q').fill('moby');
  const hit = bib.locator('#hits button', { hasText: 'Moby Dick' }).first();
  await expect(hit).toBeVisible({ timeout: 20000 });
  // numer zależy od katalogu (mały wbudowany albo pełny katalog.json) — bierzemy go z klikniętej pozycji
  const moby = (await hit.getAttribute('data-add')) ?? (await hit.getAttribute('data-addnum'));
  expect(moby).toMatch(/^\d+$/);
  await hit.click();
  await expect(bib.locator('#toast')).toContainText('Dziś możesz dodać 1 nową lekturę', {
    timeout: 10000,
  });
  await shot(page, '08-limit-nowej-lektury');
  const post = calls.find((c) => c.method === 'POST' && c.path === `/p/v1/books/${moby}/progress`);
  expect(post).toBeTruthy();
  expect(JSON.parse(post.body)).toEqual({ sentence_id: null });
  // prośba czeka do jutra: karta z komunikatem limitu, brak ponowienia dziś
  await expect(bib.locator(`article.card[data-card="${moby}"] .note.wait`)).toContainText(
    'Dziś możesz dodać',
    { timeout: 10000 },
  );
  await shot(page, '09-prosba-czeka-na-limit');
});

test('koszt: samo otwarcie Biblioteki nie wysyła postępu dla cudzych książek z katalogu', async ({
  page,
  context,
}) => {
  const books = makeFixtures();
  const calls = await mockApi(context, books);
  await page.goto('/');
  const bib = frame(page);
  await expect(bib.locator('article.card[data-card="45"]')).toBeVisible({ timeout: 20000 });
  await expect(bib.locator('article.card[data-card="1342"]')).toBeVisible();
  // dajemy Bibliotece czas na obserwację manifestów i ewentualne (niechciane) zlecenia
  await page.waitForTimeout(4000);
  const progress = () =>
    calls.filter((c) => c.method === 'POST' && /\/p\/v1\/books\/\d+\/progress$/.test(c.path));
  expect(progress()).toEqual([]);
  expect(calls.some((c) => c.path === '/p/v1/books/1342/manifest')).toBe(true);

  // otwarcie lektury w Czytaniu = „moja” -> postęp dla niej już wolno wysyłać (batch 2 jest do zlecenia)
  await bib.locator('article.card[data-card="1342"] [data-open="1342"]').click();
  await screenFrame(page, 'czytanie');
  await expect(frame(page).locator('#page .tok').first()).toBeVisible({ timeout: 20000 });
  await expect.poll(() => progress().length, { timeout: 15000 }).toBeGreaterThan(0);
  expect(new Set(progress().map((c) => c.path))).toEqual(new Set(['/p/v1/books/1342/progress']));
});

test('pobierz całą książkę do offline, zajętość, usuń z telefonu', async ({ page, context }) => {
  const books = makeFixtures();
  await mockApi(context, books);
  await page.goto('/');
  const bib = frame(page);
  const btn = bib.locator('article.card[data-card="1342"] [data-egdl="1342"]');
  await expect(btn).toBeVisible({ timeout: 20000 });
  await btn.click();
  await expect(bib.locator('article.card[data-card="1342"] .eg-offbox')).toContainText(
    'W telefonie: cała gotowa część',
    { timeout: 15000 },
  );
  await shot(page, '10-pobrana-cala-ksiazka');
  const u = await page.evaluate(() => window.EG.offline.usage());
  expect(u.books.map((b) => b.num)).toContain(1342);
  expect(u.bytes).toBeGreaterThan(10000);
  page.once('dialog', (d) => d.accept());
  await bib.locator('article.card[data-card="1342"] [data-egrm="1342"]').click();
  await expect(bib.locator('article.card[data-card="1342"] .eg-offbox')).toContainText(
    'Nic nie jest jeszcze pobrane',
    { timeout: 10000 },
  );
  const st = await page.evaluate(() => window.EG.offline.status(1342));
  expect(st.parts).toBe(0);
});

test('kopia zapasowa: eksport i import (Kolekcja)', async ({ page, context }) => {
  const books = makeFixtures();
  await mockApi(context, books);
  await page.goto('/?screen=kolekcja');
  await screenFrame(page, 'kolekcja');
  const ko = frame(page);
  await expect(ko.locator('#egExport')).toBeVisible({ timeout: 20000 });
  await page.evaluate(() =>
    window.EG.storage.setItem(
      'eg_saved_v1',
      JSON.stringify([
        {
          key: 'brook',
          word: 'brook',
          gloss: 'strumyk',
          book: 'Anne of Green Gables',
          bookNum: 45,
          type: 'wyraz',
          addedAt: Date.now(),
        },
      ]),
    ),
  );
  const [dl] = await Promise.all([page.waitForEvent('download'), ko.locator('#egExport').click()]);
  expect(dl.suggestedFilename()).toMatch(/^education-game-kopia-\d{4}-\d{2}-\d{2}\.json$/);
  const path = `${SHOTS}/kopia-test.json`;
  await dl.saveAs(path);
  await expect(ko.locator('#egBackupMsg')).toContainText('Zapisano kopię');
  // wyczyść dane i wczytaj kopię
  await page.evaluate(() => {
    window.EG.storage.removeItem('eg_saved_v1');
    window.EG.storage.setItem('eg_tmp_x', '1');
  });
  page.once('dialog', (d) => d.accept());
  await ko.locator('#egImport').setInputFiles(path);
  await expect(ko.locator('#egBackupMsg')).toContainText('Wczytano kopię', { timeout: 10000 });
  await shot(page, '11-kopia-zapasowa');
  await page.waitForLoadState('load');
  await page.waitForTimeout(1500);
  const after = await page.evaluate(() => [
    window.EG.storage.getItem('eg_saved_v1'),
    window.EG.storage.getItem('eg_tmp_x'),
  ]);
  expect(JSON.parse(after[0])[0].word).toBe('brook');
  expect(after[1]).toBeNull();
});

test('odsłuch: speechSynthesis — gdy brak głosu angielskiego, komunikat z instrukcją', async ({
  page,
  context,
}) => {
  await mockApi(context, makeFixtures());
  await page.goto('/');
  await expect(frame(page).locator('article.card[data-card="45"]')).toBeVisible({ timeout: 20000 });
  const r = await page.evaluate(async () => {
    const voices = await window.EG.ttsVoices();
    try {
      await Promise.race([
        window.EG.speak('Hello', { language: 'en' }),
        new Promise((res) => setTimeout(res, 3000)),
      ]);
      return { voices: voices.length, err: null };
    } catch (e) {
      return { voices: voices.length, err: e.message };
    }
  });
  if (r.voices === 0) {
    expect(r.err).toBe('tts-no-voice');
    await expect(page.locator('#egTtsNotice')).toContainText('Brak angielskiego głosu');
    await shot(page, '12-brak-glosu-en');
  } else expect(r.err).toBeNull();
});
