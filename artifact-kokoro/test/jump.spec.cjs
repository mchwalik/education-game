// Przeskok czytelnika do batcha bez tekstu (audio-from-en, 04.12.2026): okno z pliku częściowego — najpierw sam angielski,
// potem z tłumaczeniem, na końcu gotowy batch za frontem; audio szybkiego startu (meta partial) przy tekście „processing”.
const { test, expect } = require('playwright/test');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'http://eg.test';

async function open(page) {
  await page.clock.install();
  await page.route(ORIGIN + '/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/') return route.fulfill({ body: fs.readFileSync(path.join(__dirname, 'mock-jump.html')), contentType: 'text/html' });
    if (u.pathname === '/eg-core.js') return route.fulfill({ body: fs.readFileSync(path.join(ROOT, 'eg-core.js')), contentType: 'text/javascript' });
    if (u.pathname.endsWith('index.json')) return route.fulfill({ body: '{"books":[]}', contentType: 'application/json' });
    return route.fulfill({ status: 404, body: 'nf' });
  });
  await page.goto(ORIGIN + '/');
  await page.waitForFunction(() => window.EG && window.EG.books);
}
async function settle(page) { for (let i = 0; i < 5; i++) { await page.clock.runFor(50); await page.waitForTimeout(30); } }
const chapter3 = (page) => page.evaluate(() => EG.books.manifest(45, true).then(() => EG.books.chapter(45, 3)).then(
  (c) => ({ n: c.sentences.length, first: c.sentences[0].sentence_id, pl: c.sentences[0].pl, partial: c.partial || null,
            jump: c.jump || null, complete: c.complete }),
  (e) => ({ err: String(e.message || e) })));

test('okno EN -> okno z tłumaczeniem -> gotowy batch za frontem', async ({ page }) => {
  await open(page);
  // przed plikiem częściowym: rozdział 3 niegotowy
  expect((await chapter3(page)).err).toContain('chapter-not-ready');

  await page.evaluate(() => __srv.setPartial('en'));
  await page.clock.runFor(11000); await settle(page);
  let c = await chapter3(page);
  expect(c).toMatchObject({ n: 12, first: 'g45:c03:s0100', pl: '', complete: false });
  expect(c.partial).toMatchObject({ batch: 6, en_only: true, from_sid: 'g45:c03:s0100' });
  // lista lektur: rozdział 3 „ready” z oznaczeniem okna EN (ekran pokazuje tekst i odtwarza audio)
  const st = await page.evaluate(() => EG.books.status(45, false));
  expect(st.ready_through).toBe(2);

  await page.evaluate(() => __srv.setPartial('pl'));
  await page.clock.runFor(11000); await settle(page);
  c = await chapter3(page);
  expect(c.pl).toBe('Zdanie 100.');
  expect(c.partial.en_only).toBe(false);

  // pełny batch 6 gotowy (front nadal 2: przeskok bez dziur 1…5) -> rozdział z batcha 6, plik częściowy znika
  await page.evaluate(() => { __srv.status6 = 'ready'; __srv.setPartial(null); });
  await page.clock.runFor(11000); await settle(page);
  c = await chapter3(page);
  expect(c).toMatchObject({ n: 51, first: 'g45:c03:s0100', pl: 'Zdanie 100.', partial: null, complete: false });
  expect(c.jump).toEqual({ a: 6, z: 6 });
});

test('audio szybkiego startu przy tekście w drodze: meta partial pobierana mimo audio=pending w manifeście', async ({ page }) => {
  await open(page);
  await page.evaluate(() => { __srv.setPartial('en'); __srv.audio6 = 'pending'; __srv.setAudioPartial(); });
  const sids = await page.evaluate(() => Array.from({ length: 12 }, (_, i) => __srv.sid(3, 100 + i)));
  await page.evaluate((s) => EG.audio.prepare(45, s, s.slice(0, 4)).then(() => 1), sids);
  await settle(page);
  expect(await page.evaluate(() => EG.audio.status({ sid: 'g45:c03:s0100' }))).toBe('ready');
  expect(await page.evaluate(() => EG.audio.status({ sid: 'g45:c03:s0107' }))).toBe('ready');
  expect(await page.evaluate(() => EG.audio.status({ sid: 'g45:c03:s0110' }))).toBe('pending');   // poza oknem audio
  // odtwarzanie: bajty zdania z pliku tymczasowego
  const r = await page.evaluate(async () => {
    let res = null;
    const b = document.getElementById('b');
    b.onclick = () => { res = EG.audio.play('t', { sid: 'g45:c03:s0102' }); };
    b.click();
    return res && res.state;
  });
  expect(r).toBe('playing');
});

test('progress zgłasza zdanie z okna przeskoku (Worker planuje k…k+3)', async ({ page }) => {
  await open(page);
  await page.evaluate(() => __srv.setPartial('en'));
  await page.clock.runFor(6000); await settle(page);   // brak pliku z chwili startu pamiętany najwyżej 5 s
  await page.evaluate(() => EG.books.manifest(45, true));
  await page.evaluate(() => { const w = EG.books.watch(45, () => {}); EG.books.seen(45, 'g45:c03:s0101'); return 1; });
  await settle(page);
  const sent = await page.evaluate(() => __srv.args.filter((a) => a[0] === 'book_progress').map((a) => a[1].sentence_id));
  expect(sent).toContain('g45:c03:s0101');
});
