// Szybki start audio: batch „processing” z meta partial (8 zdań od miejsca czytelnika) -> pełny plik (ready).
const { test, expect } = require('playwright/test');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'http://eg.test';
const SIDS = Array.from({ length: 10 }, (_, i) => 'g45:c1:s' + (i + 1));

async function open(page) {
  await page.clock.install();
  await page.route(ORIGIN + '/**', (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/') return route.fulfill({ body: fs.readFileSync(path.join(__dirname, 'mock.html')), contentType: 'text/html' });
    if (u.pathname === '/eg-core.js') return route.fulfill({ body: fs.readFileSync(path.join(ROOT, 'eg-core.js')), contentType: 'text/javascript' });
    if (u.pathname.endsWith('index.json')) return route.fulfill({ body: '{"books":[]}', contentType: 'application/json' });
    return route.fulfill({ status: 404, body: 'nf' });
  });
  await page.goto(ORIGIN + '/');
  await page.waitForFunction(() => window.EG && window.EG.audio);
}
const st = (page, sid) => page.evaluate((s) => EG.audio.status({ sid: s }), sid);
const prepare = (page) => page.evaluate((s) => EG.audio.prepare(45, s, ['g45:c1:s3']).then(() => 1), SIDS);
async function settle(page) { for (let i = 0; i < 5; i++) { await page.clock.runFor(50); await page.waitForTimeout(30); } }
/* odtwarzanie zdania: play() synchronicznie w handlerze kliknięcia (iOS) + bajty Bloba */
async function playBytes(page, sid) {
  return page.evaluate(async (s) => {
    let r = null, srcSet = false;
    const b = document.getElementById('b');
    b.onclick = () => { r = EG.audio.play('t', { sid: s }); srcSet = !!(EG.audio.__debug().el && EG.audio.__debug().el.src.startsWith('blob:')); };
    b.click();
    if (!r || r.state !== 'playing') return { state: r && r.state };
    EG.audio.stop();
    const u = new Uint8Array(await window.__lastBlob.arrayBuffer());
    const want = __srv.clip(+s.split(':s')[1]);
    let same = u.length === want.length; for (let i = 0; same && i < u.length; i++) if (u[i] !== want[i]) same = false;
    return { state: r.state, srcSet, same };
  }, sid);
}
async function idbKeys(page) {
  return page.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('eg-audio', 1);
    r.onsuccess = () => {
      const d = r.result, out = {};
      const tx = d.transaction(['chunks', 'meta'], 'readonly');
      tx.objectStore('chunks').getAllKeys().onsuccess = (e) => { out.chunks = e.target.result; };
      tx.objectStore('meta').getAllKeys().onsuccess = (e) => { out.meta = e.target.result; };
      tx.oncomplete = () => { d.close(); res(out); };
    };
    r.onerror = () => res(null);
  }));
}

test('partial -> ready: bajty bez mieszania wersji, partial poza IndexedDB, polling staje', async ({ page }) => {
  await open(page);
  await page.evaluate(() => __srv.setPartial(3, 8));
  await prepare(page);
  await settle(page);

  // szybki start: zdania 3..10 grają, 1..2 „w przygotowaniu”
  expect(await st(page, 'g45:c1:s3')).toBe('ready');
  expect(await st(page, 'g45:c1:s9')).toBe('ready');          // zdanie na granicy kawałków 196608 B
  expect(await st(page, 'g45:c1:s1')).toBe('pending');
  for (const s of ['g45:c1:s3', 'g45:c1:s9', 'g45:c1:s10']) {
    const r = await playBytes(page, s);
    expect(r).toEqual({ state: 'playing', srcSet: true, same: true });
  }
  // IndexedDB: ani meta partial, ani kawałków pliku tymczasowego
  let k = await idbKeys(page);
  if (k) {
    expect(k.meta.filter((x) => x.startsWith('M|'))).toEqual([]);
    expect(k.chunks).toEqual([]);
  }

  // scalanie: najpierw asset pełny (meta jeszcze partial -> Worker: audio_stale), potem meta pełna, na końcu manifest ready
  await page.evaluate(() => { __srv.fullAsset(); __srv.hold = true; });
  await page.clock.runFor(16000); await settle(page);
  expect(await st(page, 'g45:c1:s3')).toBe('ready');           // stare kawałki nadal w RAM
  await page.evaluate(() => { __srv.fullMeta(); });
  await page.clock.runFor(16000); await settle(page);
  // meta pełna, kawałki pełnego pliku wstrzymane: zdanie z okna gra z pliku tymczasowego, spoza okna — ładuje się
  expect((await playBytes(page, 'g45:c1:s3')).same).toBe(true);
  expect(['loading', 'pending']).toContain(await st(page, 'g45:c1:s1'));
  await page.evaluate(() => { __srv.hold = false; __srv.held.splice(0).forEach((f) => f()); __srv.audio = 'ready'; });
  await settle(page);
  await page.clock.runFor(16000); await settle(page);
  for (const s of SIDS) expect(await st(page, s)).toBe('ready');
  for (const s of ['g45:c1:s1', 'g45:c1:s3', 'g45:c1:s7', 'g45:c1:s10']) expect((await playBytes(page, s)).same).toBe(true);

  k = await idbKeys(page);
  if (k) {
    expect(k.meta).toContain('M|45|1');
    expect(k.chunks.length).toBe(2);
    expect(k.chunks.every((x) => !x.includes('|p'))).toBe(true);
  }
  // po ready: żadnych dalszych book_audio_meta (polling zatrzymany)
  const m0 = await page.evaluate(() => __srv.count('book_audio_meta'));
  await page.clock.runFor(5 * 60 * 1000); await settle(page);
  expect(await page.evaluate(() => __srv.count('book_audio_meta'))).toBe(m0);
});

test('processing bez szybkiego startu: ~4 book_audio_meta/min, ukryta karta = 0, limit 10 min', async ({ page }) => {
  await open(page);
  await prepare(page); await settle(page);
  expect(await st(page, 'g45:c1:s3')).toBe('pending');
  const c = () => page.evaluate(() => ({ meta: __srv.count('book_audio_meta'), man: __srv.count('book_manifest') }));
  const a = await c();
  for (let i = 0; i < 4; i++) { await page.clock.runFor(15000); await settle(page); }
  const b = await c();
  expect(b.meta - a.meta).toBe(4);
  expect(b.man - a.man).toBeLessThanOrEqual(4);

  // karta ukryta: brak wywołań
  await page.evaluate(() => { window.__hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.runFor(3 * 60 * 1000); await settle(page);
  const h = await c();
  expect(h.meta - b.meta).toBeLessThanOrEqual(1);
  await page.clock.runFor(3 * 60 * 1000); await settle(page);
  expect((await c()).meta).toBe(h.meta);
  // powrót: sprawdzanie wznowione od razu
  await page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
  await settle(page);
  expect((await c()).meta).toBe(h.meta + 1);

  // po ~10 min szybkiego sprawdzania: co 60 s
  for (let i = 0; i < 40; i++) { await page.clock.runFor(15000); await settle(page); }
  const x = await c();
  await page.clock.runFor(60000); await settle(page);
  expect((await c()).meta - x.meta).toBeLessThanOrEqual(1);
});
