// Luka (Utrwalanie, gra 1): tylko zdania do 15 wyrazów (U037/U038, 04.12.2026) — tak jak Podstawienie (U034).
// Wyrazy liczone jak kafelki Rozsypanki (scrWords): bez interpunkcji, cudzysłowów i „--”.
// Dane: prawdziwe batche 1 książek 45 i 1342 z gałęzi books (fixtures/luka). Uruchomienie z katalogu repo:
//   NODE_PATH=$(npm root -g) npx playwright test -c artifact-kokoro/test/playwright.config.cjs luka.spec.cjs
const { test, expect } = require('playwright/test');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures', 'luka');
const ORIGIN = 'http://eg.test';

async function serve(page, opt) {
  await page.route(ORIGIN + '/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const send = (file, type) => route.fulfill({ body: fs.readFileSync(file), contentType: type });
    if (p === '/index.html') return send(path.join(ROOT, 'index.html'), 'text/html');
    if (p === '/eg-core.js') return send(path.join(ROOT, 'eg-core.js'), 'text/javascript');
    if (/^\/screens\/[a-z]+\.html$/.test(p)) return send(path.join(ROOT, p), 'text/html');
    if (p === '/data/books/1342/manifest.json' && opt && opt.oneBatch) return send(path.join(FIX, '1342', 'manifest-b1.json'), 'application/json');
    const d = /^\/data\/books\/(.+)$/.exec(p);
    if (d && fs.existsSync(path.join(FIX, d[1]))) return send(path.join(FIX, d[1]), 'application/json');
    return route.fulfill({ status: 404, body: 'nf' });
  });
}
/* rekord kolekcji eg_saved_v1 zapisany ze zdania `sentence` */
const rec = (word, sentence, book) => ({ key: word, word, lemma: word, kind: 'word', gloss: 'x', sentence, source: 'test',
  book: book === 45 ? 'Anne of Green Gables' : 'Pride and Prejudice', bookNum: book, ts: 1 });

async function open(page, book, coll, readMax, opt) {
  await serve(page, opt);
  await page.addInitScript(([n, c, rm]) => {
    if (sessionStorage.getItem('luka-init')) return;
    sessionStorage.setItem('luka-init', '1');
    localStorage.setItem('eg_current_book_v1', String(n));
    localStorage.setItem('eg_saved_v1', JSON.stringify(c));
    localStorage.setItem('eg_read_max_' + n, rm);
  }, [book, coll, readMax]);
  await page.goto(ORIGIN + '/index.html?screen=utrwalanie&book=' + book);
  let fr = null;
  await expect.poll(() => { fr = page.frames().find((f) => f.url().includes('/screens/utrwalanie.html')); return !!fr; }, { timeout: 20000 }).toBe(true);
  await fr.waitForFunction(() => typeof LOADED !== 'undefined' && LOADED, null, { timeout: 30000 });
  return fr;
}
/* liczenie wyrazów widocznego zdania tak jak scrWords: podział po spacjach i „--”, bez samych znaków interpunkcji */
const words = (t) => t.split(/\s+|--+|—|–/).map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')).filter(Boolean);

test('shortSent: 15 wyrazów przechodzi, 16 nie; interpunkcja i „--” nie są wyrazami', async ({ page }) => {
  const fr = await open(page, 45, [], 'g45:c01:s0059');
  const r = await fr.evaluate(() => {
    const S = (txt) => ({ tokens: txt.split(' ').map((t) => ({ t })) });
    const w15 = Array.from({ length: 15 }, (_, i) => 'w' + i).join(' ');
    return {
      max: MAX_SENT_WORDS,
      w15: shortSent(S(w15)), w16: shortSent(S(w15 + ' extra')),
      punct: shortSent(S(w15 + ' , " -- .')),           // same znaki — nie są wyrazami
      dash: shortSent(S(w15.replace('w3 w4', 'w3--w4'))),  // „w3--w4” = 2 wyrazy → nadal 15
      dash16: shortSent(S(w15 + '--extra')),
    };
  });
  expect(r).toEqual({ max: 15, w15: true, w16: false, punct: true, dash: true, dash16: false });
});

test('Luka (książka 45): gotowe zadania i zadania z kolekcji tylko ze zdań ≤ 15 wyrazów', async ({ page }) => {
  const S1 = 'Mrs. Rachel Lynde lived just where the Avonlea main road dipped down into a little hollow';  // początek s0001 (148 wyrazów)
  const long = JSON.parse(fs.readFileSync(path.join(FIX, '45', 'batches', '001.json'))).chapters[0].sentences[0].text;
  expect(long.startsWith(S1)).toBe(true);
  // sitting: zapisane z długiego s0001, krótkie wystąpienie w s0006; quiet: s0044 ma dokładnie 15 wyrazów; brook: tylko długie zdania
  const coll = [rec('sitting', long, 45), rec('quiet', long, 45), rec('brook', long, 45)];
  const fr = await open(page, 45, coll, 'g45:c01:s0059');
  const P = await fr.evaluate(() => POOLS[1].map((it) => ({ sid: it.s.sentence_id, n: scrWords(it.s).length, a: it.answer.toLowerCase(), coll: !!it.fromColl })));
  // gotowe zadania z lektury: s0001 (148 wyrazów) i s0038 (34) odpadają; s0019 ma validated:false — zostaje 0
  expect(P.filter((x) => !x.coll).map((x) => x.sid)).toEqual([]);
  for (const x of P) expect(x.n, x.sid).toBeLessThanOrEqual(15);
  expect(P.some((x) => x.sid === 'g45:c01:s0001')).toBe(false);          // zdanie o Mrs. Rachel Lynde i strumieniu
  // słowo z kolekcji: inne, krótkie wystąpienie zamiast zdania zapisu
  expect(P.filter((x) => x.coll && x.a === 'sitting').map((x) => x.sid)).toEqual(['g45:c01:s0006']);
  expect(P.filter((x) => x.coll && x.a === 'quiet').map((x) => x.sid)).toEqual(['g45:c01:s0044']);
  // brak krótkiego wystąpienia — słowo pominięte w Luce
  expect(P.filter((x) => x.a === 'brook')).toEqual([]);

  // UI: przejście przez wszystkie zadania Luki — każde widoczne zdanie ma ≤ 15 wyrazów
  const seen = [];
  for (let i = 0; i < P.length + 2; i++) {
    if (await fr.locator('#g1alldone, #g1empty').count()) break;
    const sent = fr.locator('#g1sent');
    await expect(sent).toBeVisible();
    const t = (await sent.innerText()).replace('?', 'GAP');
    seen.push(t);
    expect(words(t).length, t).toBeLessThanOrEqual(15);
    await fr.locator('[data-act="dunno"]').click();
    await fr.locator('#btn-next').click();
  }
  expect(seen.length).toBe(P.length);
});

test('Luka (książka 1342): wszystkie zdania za długie — komunikat „czytaj dalej” zamiast długich zdań', async ({ page }) => {
  // batch 1 „Pride and Prejudice”: trzy gotowe zadania Luki, wszystkie w zdaniach > 15 wyrazów (23, 26, 30)
  const fr = await open(page, 1342, [], 'g1342:c01:s0059', { oneBatch: true });
  expect(await fr.evaluate(() => POOLS[1].length)).toBe(0);
  const empty = fr.locator('#g1empty');
  await expect(empty).toBeVisible();
  await expect(empty).toContainText('krótkich zdań z luką (do 15 wyrazów)');
  await expect(empty).toContainText('Czytaj dalej');
  await expect(fr.locator('#g1sent')).toHaveCount(0);
});

test('Luka (książka 1342, batch 2): „The astonishment of the ladies…” (41 wyrazów) i zdanie 16 wyrazów odpadają', async ({ page }) => {
  const b2 = JSON.parse(fs.readFileSync(path.join(FIX, '1342', 'batches', '002.json')));
  const ast = b2.chapters[0].sentences.find((x) => x.sentence_id === 'g1342:c02:s0040').text;
  expect(ast.startsWith('The astonishment of the ladies')).toBe(true);
  // słowo zapisane do kolekcji z tego długiego zdania (tak to zdanie trafiało do Luki — U004)
  const fr = await open(page, 1342, [rec('astonishment', ast, 1342)], 'g1342:c05:s0050');
  const P = await fr.evaluate(() => POOLS[1].map((it) => ({ sid: it.s.sentence_id, n: scrWords(it.s).length, en: it.en, coll: !!it.fromColl })));
  // gotowe zadania (validated): c05:s0001 = 16 wyrazów — tuż nad limitem, odpada; c05:s0027 = 13 wyrazów — zostaje
  expect(P.filter((x) => !x.coll).map((x) => x.sid)).toEqual(['g1342:c05:s0027']);
  expect(P.some((x) => x.sid === 'g1342:c02:s0040' || x.en.startsWith('The astonishment of the ladies'))).toBe(false);
  for (const x of P) expect(x.n, x.sid).toBeLessThanOrEqual(15);
  const t = await fr.locator('#g1sent').innerText();
  expect(words(t.replace('?', 'GAP')).length, t).toBeLessThanOrEqual(15);
});
