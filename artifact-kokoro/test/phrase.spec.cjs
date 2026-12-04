// Filtr fraz w aplikacji (U035/U036, 04.12.2026): okno słówka nie podaje zwykłych grup wyrazów jako jednej jednostki.
// Dane: prawdziwe zdania książki 11 (gałąź books, batche 1–2, obcięte — fixtures/phrase-book11) i wspólne przypadki
// fixtures/phrase-cases.json (te same co w pipeline/tests/test_phrase_filter.py).
// Uruchomienie z katalogu repo:
//   NODE_PATH=$(npm root -g) npx playwright test -c artifact-kokoro/test/playwright.config.cjs phrase.spec.cjs
const { test, expect } = require('playwright/test');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures', 'phrase-book11');
const ORIGIN = 'http://eg.test';
const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'phrase-cases.json'), 'utf8'));

async function serve(page) {
  await page.route(ORIGIN + '/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const send = (file, type) => route.fulfill({ body: fs.readFileSync(file), contentType: type });
    if (p === '/unit.html') return route.fulfill({ body: '<!doctype html><meta charset="utf-8"><script src="eg-core.js"></script>', contentType: 'text/html' });
    if (p === '/index.html') return send(path.join(ROOT, 'index.html'), 'text/html');
    if (p === '/eg-core.js') return send(path.join(ROOT, 'eg-core.js'), 'text/javascript');
    if (/^\/screens\/[a-z]+\.html$/.test(p)) return send(path.join(ROOT, p), 'text/html');
    if (p === '/data/books/index.json') return send(path.join(FIX, 'index.json'), 'application/json');
    if (p === '/data/books/11/manifest.json') return send(path.join(FIX, 'manifest.json'), 'application/json');
    const b = /^\/data\/books\/11\/batches\/(\d{3})\.json$/.exec(p);
    if (b && fs.existsSync(path.join(FIX, 'batches', b[1] + '.json'))) return send(path.join(FIX, 'batches', b[1] + '.json'), 'application/json');
    return route.fulfill({ status: 404, body: 'nf' });
  });
}
async function unit(page) {
  await serve(page);
  await page.goto(ORIGIN + '/unit.html');
  await page.waitForFunction(() => window.EG && window.EG.phrases);
}

test('wspólne przypadki: EG.phrases.judge = phrase_filter.judge (pipeline)', async ({ page }) => {
  await unit(page);
  const got = await page.evaluate((cs) => cs.map((c) => EG.phrases.judge(c.key, c.toks, c.gl, c.ctx)), CASES.cases);
  expect(await page.evaluate(() => EG.phrases.version)).toBe(CASES.version);
  got.forEach((r, i) => expect({ key: CASES.cases[i].key, ...r }).toEqual({ key: CASES.cases[i].key, ...CASES.cases[i].expect }));
});

test('rozdział z batchy: U035 przycięta, U036 i luźne porównanie odrzucone, indeksy fraz z 2. batcha poprawne', async ({ page }) => {
  await unit(page);
  const r = await page.evaluate(async () => {
    const out = {};
    for (const n of [1, 2]) {
      const c = await EG.books.chapter(11, n);
      out[n] = { keys: c.phrases.map((p) => p.key), lex: c.lexicon };
      out[n].sents = c.sentences.map((s) => ({
        id: s.sentence_id,
        toks: s.tokens.map((t, i) => {
          const P = t.ph != null ? c.phrases[t.ph] : null;
          const o = P && P.occurrences.find((x) => x.sentence_id === s.sentence_id && x.a <= i && i <= x.b);
          return { t: t.t, key: P ? P.key : null, label: o ? o.label : null, occ: !!o, po: !!t.po };
        }),
      }));
    }
    return out;
  });
  // kontrakt: każdy token z `ph` leży w wystąpieniu SWOJEJ frazy (wcześniej tokeny z 2. batcha wskazywały frazy 1. batcha)
  for (const n of [1, 2]) for (const s of r[n].sents) for (const t of s.toks) if (t.key) expect(t.occ, s.id + ' ' + t.t).toBe(true);
  const sent = (n, id) => r[n].sents.find((s) => s.id === id).toks;
  // batch 2, rozdział 1: „you know”, „i wonder” na swoich miejscach; „like a candle” odrzucona
  expect(r[1].keys).toContain('you know');
  expect(r[1].keys).not.toContain('like a candle');
  const all1 = r[1].sents.flatMap((s) => s.toks.filter((t) => t.key).map((t) => t.key + ':' + t.t.replace(/[^A-Za-z]/g, '')));
  expect(all1).toContain('you know:know');
  // U035: „change the subject” — bez „of conversation”; „conversation.” to zwykłe słowo (bez po)
  const u035 = sent(2, 'g11:c02:s0094');
  const ix = (toks, w) => toks.findIndex((t) => t.t.replace(/[^A-Za-z]/g, '') === w);
  const ch = ix(u035, 'change');
  expect(u035.slice(ch, ch + 3).map((t) => t.label)).toEqual(['change the subject', 'change the subject', 'change the subject']);
  expect(u035.slice(ch + 3, ch + 5).map((t) => [t.key, t.po])).toEqual([[null, false], [null, false]]);
  // „in a great hurry” = „w wielkim pośpiechu” (suma słów) — odrzucona
  expect(u035[ix(u035, 'hurry')].key).toBeNull();
  // U036: „in a low trembling voice” — same słowa; „trembling” traci po (da się zapisać)
  const u036 = sent(2, 'g11:c02:s0103');
  for (const w of ['low', 'trembling', 'voice']) expect(u036[ix(u036, w)], w).toMatchObject({ key: null, po: false });
  expect(r[2].keys).not.toContain('in a low voice');
  expect(r[2].lex.tremble && r[2].lex.tremble.phrase_only).toBeFalsy();
});

async function openReading(page) {
  await serve(page);
  await page.goto(ORIGIN + '/index.html?screen=czytanie&book=11&ch=2');
  const fr = page.frameLocator('#frame');
  await expect(fr.locator('.tok').first()).toBeVisible({ timeout: 20000 });
  return fr;
}
const tok = (fr, w) => fr.locator('.tok').filter({ hasText: new RegExp('^' + w + '$') }).first();
/* stuknięcie w słowo; na małym ekranie zdanie bywa na następnej stronie (przycisk „dalej”) */
async function tap(fr, w) {
  if (await fr.locator('#bubX').isVisible()) await fr.locator('#bubX').click();   // otwarte okno nie zasłania słowa
  for (let i = 0; i < 6; i++) {
    const el = tok(fr, w);
    if (await el.count()) { await el.scrollIntoViewIfNeeded(); await el.click(); return; }
    await fr.locator('#pgNext').click();
  }
  throw new Error('brak słowa ' + w);
}

test('okno słówka: U035 pokazuje „change the subject”, „conversation” i słowa U036 jako pojedyncze słowa', async ({ page }) => {
  const fr = await openReading(page);
  await tap(fr, 'subject');
  await expect(fr.locator('#bubW')).toHaveText('change the subject');
  await expect(fr.locator('#bubT')).toHaveText('fraza');
  await tap(fr, 'conversation');
  await expect(fr.locator('#bubW')).toHaveText('conversation');
  await expect(fr.locator('#bubT')).not.toHaveText('fraza');
  for (const w of ['low', 'trembling', 'voice']) {
    await tap(fr, w);
    await expect(fr.locator('#bubW')).toHaveText(w);
    await expect(fr.locator('#bubT')).not.toHaveText('fraza');
  }
  // na bieżącej stronie żadne podkreślenie frazy nie obejmuje słów grup odrzuconych / przyciętych
  const phr = (await fr.locator('.phr').allTextContents()).join('|');
  expect(phr).not.toMatch(/voice|conversation|hurry/);
});
