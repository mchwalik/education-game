// „Czytaj dalej” (04.12.2026): przy otwarciu Biblioteki EG.audio.warmResume() zgłasza pozycję czytelnika (audio_only)
// i pobiera do pamięci/IndexedDB nagrania pierwszych zdań od pozycji — „Czytaj dalej” gra od razu, także offline.
const { test, expect } = require('playwright/test');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'http://eg.test';

async function open(page, positions) {
  await page.clock.install();
  await page.route(ORIGIN + '/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/') return route.fulfill({ body: fs.readFileSync(path.join(__dirname, 'mock-resume.html')), contentType: 'text/html' });
    if (u.pathname === '/eg-core.js') return route.fulfill({ body: fs.readFileSync(path.join(ROOT, 'eg-core.js')), contentType: 'text/javascript' });
    if (u.pathname.endsWith('index.json')) return route.fulfill({ body: '{"books":[]}', contentType: 'application/json' });
    return route.fulfill({ status: 404, body: 'nf' });
  });
  if (positions) await page.addInitScript((p) => { if (!sessionStorage.getItem('seeded')) { Object.keys(p).forEach((k) => localStorage.setItem(k, p[k])); sessionStorage.setItem('seeded', '1'); } }, positions);
  await page.goto(ORIGIN + '/');
  await page.waitForFunction(() => window.EG && window.EG.audio && window.EG.audio.warmResume);
}
async function settle(page) { for (let i = 0; i < 6; i++) { await page.clock.runFor(50); await page.waitForTimeout(30); } }
const st = (page, sid) => page.evaluate((s) => EG.audio.status({ sid: s }), sid);
async function playState(page, sid) {
  return page.evaluate((s) => {
    let r = null;
    const b = document.getElementById('b');
    b.onclick = () => { r = EG.audio.play('t', { sid: s }); };
    b.click();
    EG.audio.stop();
    return r && r.state;
  }, sid);
}
const POS = {
  eg_current_book_v1: '45',
  eg_read_pos_45: 'g45:c01:s0080',
  eg_read_pos_16: 'g16:c01:s0005',
  eg_read_pos_1342: 'g1342:c01:s0010',
};

test('Biblioteka: pozycje wszystkich książek zgłoszone (audio_only), 40 zdań od pozycji w pamięci i IndexedDB', async ({ page }) => {
  await open(page, POS);
  const res = await page.evaluate(() => EG.audio.warmResume());
  await settle(page);
  const byBook = Object.fromEntries(res.map((r) => [r.book, r]));
  expect(byBook[45]).toMatchObject({ k: 2, state: 'ready' });
  expect(byBook[16]).toMatchObject({ k: 1, state: 'pending' });
  // bieżąca książka pierwsza
  expect(res[0].book).toBe(45);

  const args = await page.evaluate(() => __srv.args.filter((a) => a[0] === 'book_progress').map((a) => a[1]));
  // 45: batch 3 (k+1) bez audio -> audio_only z pozycją; 16: failed -> audio_only; 1342: odrzucone, tekst 2 pending -> BEZ zwykłego progress
  // (45: pozycja po migracji numerów zdań z 02.12 — ID_MAPS, s0080 -> s0079)
  expect(args).toContainEqual({ book: '45', sentence_id: 'g45:c01:s0079', audio_only: true });
  expect(args).toContainEqual({ book: '16', sentence_id: 'g16:c01:s0005', audio_only: true });
  expect(args).toContainEqual({ book: '1342', sentence_id: 'g1342:c01:s0010', audio_only: true });
  expect(args.filter((a) => !a.audio_only)).toEqual([]);

  // zdania od pozycji grają od razu (synchronicznie w geście), zdania przed pozycją nie są pobierane
  expect(await playState(page, 'g45:c01:s0080')).toBe('playing');
  expect(await playState(page, 'g45:c01:s0100')).toBe('playing');
  expect(await st(page, 'g45:c01:s0010')).toBe('loading');
  // 16: brak nagrania po porażce -> jasny stan „failed” (i ponowne zlecenie, z throttlingiem)
  expect(await st(page, 'g16:c01:s0005')).toBe('failed');

  // offline: nowa sesja bez konektora — „Czytaj dalej” z IndexedDB
  await page.evaluate(() => { window.claude = { use: () => null }; });
  await page.reload();
  await page.waitForFunction(() => window.EG && window.EG.audio);
  await page.evaluate(() => { window.claude = { use: () => null }; });
  const ok = await page.evaluate(() => EG.audio.prefetch(['g45:c01:s0080', 'g45:c01:s0095'], 45).then(() => [EG.audio.status({ sid: 'g45:c01:s0080' }), EG.audio.status({ sid: 'g45:c01:s0095' })]));
  if (await page.evaluate(() => EG.audio.__debug().idb)) expect(ok).toEqual(['ready', 'ready']);
});

test('audio w przygotowaniu: ponowne sprawdzenie co 20 s, po dograniu zdania gotowe bez wejścia w Czytanie', async ({ page }) => {
  await open(page, POS);
  await page.evaluate(() => EG.audio.warmResume());
  await settle(page);
  expect(await page.evaluate(() => EG.audio.__warm()[16])).toMatchObject({ tries: 1, timer: true });
  await page.evaluate(() => __srv.setMeta16());
  await page.clock.runFor(21000); await settle(page);
  expect(await playState(page, 'g16:c01:s0005')).toBe('playing');
  expect(await playState(page, 'g16:c01:s0044')).toBe('playing');   // 40 zdań od pozycji (5..44)
  expect(await st(page, 'g16:c01:s0060')).toBe('loading');          // poza oknem (inny kawałek pliku)
  // gotowe -> bez dalszego sprawdzania
  const m0 = await page.evaluate(() => __srv.count('book_audio_meta', 16));
  await page.clock.runFor(120000); await settle(page);
  expect(await page.evaluate(() => __srv.count('book_audio_meta', 16))).toBe(m0);
  // ponowne otwarcie Biblioteki: audio_only nie jest powtarzane (throttling, ta sama pozycja), kawałki z pamięci
  const p0 = await page.evaluate(() => __srv.count('book_progress'));
  const a0 = await page.evaluate(() => __srv.count('book_audio'));
  await page.evaluate(() => EG.audio.warmResume()); await settle(page);
  expect(await page.evaluate(() => __srv.count('book_progress'))).toBe(p0);
  expect(await page.evaluate(() => __srv.count('book_audio'))).toBe(a0);
});

test('konektor bez audio_only i bez płatnego tekstu w oknie -> zwykły book_progress z pozycją', async ({ page }) => {
  await open(page, { eg_read_pos_1342: 'g1342:c01:s0010' });
  await page.evaluate(() => { __srv.man[1342][1].status = 'ready'; });
  await page.evaluate(() => EG.audio.warmResume()); await settle(page);
  const args = await page.evaluate(() => __srv.args.filter((a) => a[0] === 'book_progress').map((a) => a[1]));
  expect(args).toEqual([
    { book: '1342', sentence_id: 'g1342:c01:s0010', audio_only: true },
    { book: '1342', sentence_id: 'g1342:c01:s0010' },
  ]);
});

test('bez zapisanych pozycji: nic nie jest wywoływane', async ({ page }) => {
  await open(page, null);
  expect(await page.evaluate(() => EG.audio.warmResume())).toEqual([]);
  expect(await page.evaluate(() => __srv.count('book_progress') + __srv.count('book_audio_meta'))).toBe(0);
});
