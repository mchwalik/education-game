// Uwagi głosowe (src/notes.js): przycisk 🎤 na każdym ekranie z poprawnym screen.id, wysłanie z dyktowaniem (atrapa
// SpeechRecognition) i zrzutem, kolejka offline (IndexedDB) i wysyłka po powrocie sieci / przy starcie, 403, ukrycie
// przycisku dla nie-właściciela. Atrapa /p/v1/notes przez route() (rejestrowana po mockApi, więc ma pierwszeństwo).
import { test, expect } from '@playwright/test';
import { makeFixtures, mockApi } from './fixtures.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DICTATED = 'Przycisk jest za mały';

async function mockNotes(context, opts = {}) {
  const st = {
    owner: opts.owner || { owner: false, claimed: false },
    mode: opts.mode || 'ok',
    notes: new Map(),
    posts: [],
    ownerCalls: 0,
  };
  await context.route('**/p/v1/notes**', async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const json = (status, body) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (p === '/p/v1/notes/owner' && req.method() === 'GET') {
      st.ownerCalls++;
      return json(200, st.owner);
    }
    if (p === '/p/v1/notes' && req.method() === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      st.posts.push({ body, device: req.headers()['x-eg-device'] });
      if (st.mode === 'forbidden') return json(403, { error: 'not_owner' });
      if (st.mode === 'down') return json(503, { error: 'unavailable' });
      const prev = st.notes.get(body.id);
      if (prev) return json(200, { ok: true, id: body.id, number: prev });
      const number = 'U-P' + String(st.notes.size + 1).padStart(3, '0');
      st.notes.set(body.id, number);
      if (st.mode === 'ackLost') return json(503, { error: 'unavailable' }); // zapisane, odpowiedź zgubiona
      return json(201, { ok: true, id: body.id, number });
    }
    return route.fallback();
  });
  return st;
}

/* atrapa Web Speech API: po start() jeden wynik końcowy, stop() -> onend */
async function mockSpeech(context) {
  await context.addInitScript((text) => {
    class FakeSR {
      constructor() {
        window.__sr = this;
      }
      start() {
        window.__srLang = this.lang;
        window.__srContinuous = this.continuous;
        setTimeout(() => {
          const res = [{ transcript: text }];
          res.isFinal = true;
          if (this.onresult) this.onresult({ resultIndex: 0, results: [res] });
        }, 50);
      }
      stop() {
        setTimeout(() => this.onend && this.onend(), 10);
      }
      abort() {
        this.stop();
      }
    }
    window.SpeechRecognition = FakeSR;
    window.webkitSpeechRecognition = FakeSR;
  }, DICTATED);
}

async function setup(page, context, opts) {
  const books = makeFixtures();
  await mockApi(context, books);
  const notes = await mockNotes(context, opts);
  await mockSpeech(context);
  return notes;
}
const frameOf = (page, name) => page.frames().find((f) => f.url().includes(name));
async function waitScreen(page, name) {
  await expect.poll(() => !!frameOf(page, name), { timeout: 15000 }).toBe(true);
  return frameOf(page, name);
}
async function openNote(page) {
  await expect(page.locator('#fbFab')).toBeVisible({ timeout: 15000 });
  await page.locator('#fbFab').click();
  await expect(page.locator('#fbNote.open')).toBeVisible({ timeout: 20000 });
  return page.locator('#fbNote').getAttribute('data-screen-id');
}
async function cancelNote(page) {
  await page.locator('#fbCancel').click();
  await expect(page.locator('#fbNote.open')).toHaveCount(0);
}
async function screenIdNow(page) {
  const id = await openNote(page);
  await cancelNote(page);
  return id;
}

test('uwagi: przycisk 🎤 na każdym ekranie i poprawny screen.id', async ({ page, context }) => {
  await setup(page, context);
  await page.goto('/');
  const bib = page.frameLocator('#frame');
  await expect(bib.locator('article.card[data-card="45"]')).toBeVisible({ timeout: 20000 });
  expect(await screenIdNow(page)).toBe('biblioteka');

  const bf = await waitScreen(page, '/screens/biblioteka.html');
  await bf.evaluate(() => window.go('dodaj'));
  expect(await screenIdNow(page)).toBe('biblioteka.dodaj');
  await bf.evaluate(() => window.go('biblioteka'));

  await page.evaluate(() => window.EG.nav('czytanie'));
  await waitScreen(page, '/screens/czytanie.html');
  await expect(page.frameLocator('#frame').locator('#page .tok').first()).toBeVisible({
    timeout: 20000,
  });
  expect(await screenIdNow(page)).toBe('czytanie');

  await page.evaluate(() => window.EG.nav('utrwalanie'));
  await waitScreen(page, '/screens/utrwalanie.html');
  const ut = page.frameLocator('#frame');
  await expect(ut.locator('#game')).toBeVisible({ timeout: 20000 });
  const games = ['luka', 'rozsypanka', 'definicja', 'podstawienie', 'krzyzowka', 'pary'];
  for (let g = 1; g <= 6; g++) {
    await ut.locator('#tab-' + g).click();
    await expect(ut.locator('#game')).toHaveAttribute('data-game', String(g), { timeout: 10000 });
    expect(await screenIdNow(page)).toBe('utrwalanie.' + games[g - 1]);
  }

  await page.evaluate(() => window.EG.nav('kolekcja'));
  await waitScreen(page, '/screens/kolekcja.html');
  const ko = page.frameLocator('#frame');
  await expect(ko.locator('#egBackup')).toBeVisible({ timeout: 15000 });
  expect(await screenIdNow(page)).toBe('kolekcja');
  await ko.locator('#egBackup').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  expect(await screenIdNow(page)).toBe('kolekcja.ustawienia');

  await page.evaluate(() => window.EG.__navImpl('info'));
  await waitScreen(page, '/screens/info.html');
  await expect(page.frameLocator('#frame').locator('h1')).toHaveText('Offline i internet');
  expect(await screenIdNow(page)).toBe('info');

  await page.evaluate(() => {
    document.getElementById('frame').src = '/privacy.html';
  });
  await waitScreen(page, '/privacy.html');
  expect(await screenIdNow(page)).toBe('prywatnosc');
});

test('uwagi: dyktowanie, zrzut i wysłanie z Czytania — numer w potwierdzeniu', async ({
  page,
  context,
}) => {
  const notes = await setup(page, context);
  await page.goto('/?screen=czytanie&book=45');
  await waitScreen(page, '/screens/czytanie.html');
  await expect(page.frameLocator('#frame').locator('#page .tok').first()).toBeVisible({
    timeout: 20000,
  });
  expect(await openNote(page)).toBe('czytanie');
  await expect(page.locator('#fbCtxName')).toHaveText('Czytanie');
  await expect(page.locator('#fbShot')).toBeVisible(); // zrzut gotowy przed otwarciem okna
  await expect(page.locator('#fbTxt')).toHaveValue(DICTATED, { timeout: 5000 });
  expect(await page.evaluate(() => [window.__srLang, window.__srContinuous])).toEqual([
    'pl-PL',
    true,
  ]);
  await page.screenshot({ path: 'test-results/uwagi-okno.png' });
  await page.locator('#fbTxt').fill(DICTATED + ' — poprawione'); // poprawka przed wysłaniem
  await page.locator('#fbSend').click();
  await expect(page.locator('#fbToast')).toContainText('U-P001', { timeout: 10000 });
  await expect(page.locator('#fbNote.open')).toHaveCount(0);

  expect(notes.posts).toHaveLength(1);
  const { body, device } = notes.posts[0];
  expect(device).toMatch(UUID);
  expect(body.id).toMatch(UUID);
  expect(body.text).toBe(DICTATED + ' — poprawione');
  expect(body.screen).toEqual({ id: 'czytanie', name: 'Czytanie' });
  expect(body.context.bookId).toBe(45);
  expect(typeof body.context.sentenceIndex).toBe('number');
  expect(body.context.url).toContain('/screens/czytanie.html');
  expect(Buffer.byteLength(JSON.stringify(body.context))).toBeLessThanOrEqual(4096);
  expect(body.shot).toMatch(/^data:image\/jpeg;base64,/);
  expect(body.shot.length).toBeLessThanOrEqual(400 * 1024);
  expect(body.app_version).toContain('play');
  expect(Date.parse(body.created_at)).not.toBeNaN();

  await page.locator('#fbFab').click();
  await expect(page.locator('#fbNote.open')).toBeVisible({ timeout: 20000 });
  await page.locator('#fbListBtn').click();
  await expect(page.locator('#fbItems')).toContainText('U-P001');
});

test('uwagi: offline — kolejka w IndexedDB, licznik, wysyłka po powrocie sieci', async ({
  page,
  context,
}) => {
  const notes = await setup(page, context);
  await page.goto('/');
  await expect(page.frameLocator('#frame').locator('article.card[data-card="45"]')).toBeVisible({
    timeout: 20000,
  });
  await expect(page.locator('#fbFab')).toBeVisible({ timeout: 15000 });
  await page.screenshot({ path: 'test-results/uwagi-przycisk.png' });
  await context.setOffline(true);
  expect(await openNote(page)).toBe('biblioteka');
  await expect(page.locator('#fbTxt')).toHaveValue(DICTATED, { timeout: 5000 });
  await page.locator('#fbSend').click();
  await expect(page.locator('#fbToast')).toContainText('oczekuje: 1', { timeout: 10000 });
  await expect(page.locator('#fbCnt')).toHaveText('1');
  expect(notes.posts).toHaveLength(0);
  const queued = await page.evaluate(() => window.EGNotes.store.all().then((a) => a.length));
  expect(queued).toBe(1);
  await page.locator('#fbFab').click();
  await expect(page.locator('#fbPend')).toHaveText('oczekuje: 1', { timeout: 20000 });
  await cancelNote(page);

  await context.setOffline(false);
  await expect(page.locator('#fbToast')).toContainText('U-P001', { timeout: 15000 });
  await expect(page.locator('#fbCnt')).toBeHidden();
  expect(notes.posts).toHaveLength(1);
  expect(notes.posts[0].body.screen.id).toBe('biblioteka');
  expect(await page.evaluate(() => window.EGNotes.store.all().then((a) => a.length))).toBe(0);
});

test('uwagi: serwer niedostępny — wysyłka przy starcie, ten sam id (idempotencja)', async ({
  page,
  context,
}) => {
  const notes = await setup(page, context, { mode: 'ackLost' });
  await page.goto('/?screen=kolekcja');
  await waitScreen(page, '/screens/kolekcja.html');
  expect(await openNote(page)).toBe('kolekcja');
  await expect(page.locator('#fbTxt')).toHaveValue(DICTATED, { timeout: 5000 });
  await page.locator('#fbSend').click();
  await expect(page.locator('#fbToast')).toContainText('oczekuje: 1', { timeout: 10000 });
  expect(notes.posts).toHaveLength(1);

  notes.mode = 'ok';
  await page.reload();
  await expect.poll(() => notes.posts.length, { timeout: 15000 }).toBe(2);
  expect(notes.posts[1].body.id).toBe(notes.posts[0].body.id);
  expect(notes.notes.size).toBe(1);
  await expect(page.locator('#fbToast')).toContainText('U-P001', { timeout: 10000 });
  await expect
    .poll(() => page.evaluate(() => window.EGNotes.store.all().then((a) => a.length)))
    .toBe(0);
});

test('uwagi: 403 not_owner — jasny komunikat, tekst zostaje', async ({ page, context }) => {
  const notes = await setup(page, context, { mode: 'forbidden' });
  await page.goto('/');
  expect(await openNote(page)).toBe('biblioteka');
  await expect(page.locator('#fbTxt')).toHaveValue(DICTATED, { timeout: 5000 });
  await page.locator('#fbSend').click();
  await expect(page.locator('#fbWarn')).toContainText('nie jest urządzeniem właściciela', {
    timeout: 10000,
  });
  await expect(page.locator('#fbNote.open')).toBeVisible();
  await expect(page.locator('#fbTxt')).toHaveValue(DICTATED);
  expect(notes.posts).toHaveLength(1);
  expect(await page.evaluate(() => window.EGNotes.store.all().then((a) => a.length))).toBe(0);
});

test('uwagi: przycisk ukryty, gdy właściciel jest już inny (claimed, nie owner)', async ({
  page,
  context,
}) => {
  const notes = await setup(page, context, { owner: { owner: false, claimed: true } });
  await page.goto('/');
  await expect(page.frameLocator('#frame').locator('article.card[data-card="45"]')).toBeVisible({
    timeout: 20000,
  });
  await expect.poll(() => notes.ownerCalls, { timeout: 10000 }).toBeGreaterThan(0);
  await page.waitForTimeout(300);
  await expect(page.locator('#fbFab')).toBeHidden();
});
