// Atrapa API /p/v1 dla testów Playwright: manifesty i batche zbudowane z prawdziwego rozdziału (Anne of Green Gables,
// rozdz. 7 z artefaktu — tests/fixtures/anne-ch07.json), przenumerowanego na rozdział 1 i pociętego na batche
// w formacie czytanym przez eg-core (batch = {chapters:[fragment rozdziału]}).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const RAW = readFileSync(join(HERE, 'fixtures', 'anne-ch07.json'), 'utf8');

function chapterFor(num) {
  // g45:c07:sNNNN -> g<num>:c01:sNNNN; rozdział 7 -> 1
  const txt = RAW.replaceAll('g45:c07:', `g${num}:c01:`).replaceAll(
    '"gutenberg:45"',
    `"gutenberg:${num}"`,
  );
  const c = JSON.parse(txt);
  c.chapter.n = 1;
  c.sentences.forEach((s) => {
    s.chapter = 1;
  });
  return c;
}
const ord = (sid) => +String(sid).split(':s')[1];

function fragment(ch, a, b) {
  const inR = (sid) => ord(sid) >= a && ord(sid) <= b;
  const f = { ...ch };
  f.sentences = ch.sentences.filter((s) => inR(s.sentence_id));
  f.phrases = ch.phrases
    .map((p) => ({ ...p, occurrences: (p.occurrences || []).filter((o) => inR(o.sentence_id)) }))
    .filter((p) => p.occurrences.length);
  f.games = Object.fromEntries(
    Object.entries(ch.games).map(([k, v]) => [
      k,
      Array.isArray(v) ? v.filter((x) => inR(x.sentence_id)) : v,
    ]),
  );
  return f;
}
const sid = (num, n) => `g${num}:c01:s${String(n).padStart(4, '0')}`;

function makeBook(num, title, author, ranges, total) {
  const ch = chapterFor(num);
  const hash = 'testhash' + num;
  const batches = ranges.map(([a, b, status], i) => ({
    n: i + 1,
    first_sid: sid(num, a),
    last_sid: sid(num, b),
    sentences: b - a + 1,
    chapters: [1],
    status,
  }));
  for (let n = batches.length + 1; n <= total; n++)
    batches.push({
      n,
      first_sid: `g${num}:c02:s${String((n - batches.length - 1) * 100 + 1).padStart(4, '0')}`,
      last_sid: `g${num}:c02:s${String((n - batches.length) * 100).padStart(4, '0')}`,
      sentences: 100,
      chapters: [2],
      status: 'pending',
    });
  const ready = batches.filter((b) => b.status === 'ready').length;
  const manifest = {
    schema_version: '2.0',
    book: { book_id: `gutenberg:${num}`, title, author, text_hash: hash },
    chapters: [
      { n: 1, title: ch.chapter.title, status: 'pending', sentence_count: null },
      { n: 2, title: 'The Next Chapter', status: 'pending', sentence_count: null },
    ],
    batching: { target_sentences: 30, first_sentences: 30 },
    batches,
    batches_total: batches.length,
    batches_ready: ready,
    progress_pct: Math.round((ready / batches.length) * 1000) / 10,
  };
  const files = {};
  ranges.forEach(([a, b, status], i) => {
    if (status !== 'ready') return;
    files[i + 1] = JSON.stringify({
      schema_version: '2.0',
      book_id: `gutenberg:${num}`,
      text_hash: hash,
      batch: { n: i + 1 },
      chapters: [fragment(ch, a, b)],
    });
  });
  return {
    num,
    title,
    author,
    manifest,
    files,
    catalog: {
      num,
      title,
      author,
      batches_ready: ready,
      batches_total: batches.length,
      progress_pct: manifest.progress_pct,
      lang: 'en',
    },
  };
}

export function makeFixtures() {
  const books = {
    45: makeBook(
      45,
      'Anne of Green Gables',
      'Lucy Maud Montgomery',
      [
        [1, 30, 'ready'],
        [31, 60, 'ready'],
        [61, 91, 'pending'],
      ],
      4,
    ),
    1342: makeBook(1342, 'Pride and Prejudice', 'Jane Austen', [[1, 91, 'ready']], 2),
  };
  return books;
}

/* route() na /p/v1/* — zwraca licznik wywołań (do asercji) */
export async function mockApi(context, books, opts = {}) {
  const calls = [];
  await context.route('**/p/v1/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const dev = req.headers()['x-eg-device'] || null;
    calls.push({ method: req.method(), path: p, device: dev, body: req.postData() });
    const json = (status, body) =>
      route.fulfill({
        status,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(body),
      });
    if (p === '/p/v1/health')
      return json(200, { ok: true, service: 'eg-batches', time: new Date().toISOString() });
    if (p === '/p/v1/catalog')
      return json(200, {
        books: Object.values(books).map((b) => b.catalog),
        generated_at: new Date().toISOString(),
      });
    if (p === '/p/v1/limits')
      return json(200, {
        device: { new_titles_today: 1, new_titles_max: 1 },
        global: { usd_today: 1, usd_max: 15 },
      });
    if (p === '/p/v1/search')
      return json(200, {
        source: 'gutendex',
        hits: [
          {
            num: 84,
            title: 'Frankenstein; Or, The Modern Prometheus',
            author: 'Shelley, Mary Wollstonecraft',
          },
        ],
      });
    let m = /^\/p\/v1\/books\/(\d+)\/manifest$/.exec(p);
    if (m) {
      const b = books[m[1]];
      return b
        ? json(200, b.manifest)
        : json(404, {
            error: 'manifest_not_found',
            message: 'Brak manifestu tej książki na gałęzi wyników.',
          });
    }
    m = /^\/p\/v1\/books\/(\d+)\/batches\/(\d+)$/.exec(p);
    if (m) {
      const b = books[m[1]],
        f = b && b.files[m[2]];
      if (!f)
        return json(404, {
          error: 'batch_not_found',
          message: 'Ten batch nie jest jeszcze gotowy.',
        });
      return route.fulfill({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: f,
        headers: { 'cache-control': 'public, max-age=31536000, immutable' },
      });
    }
    m = /^\/p\/v1\/books\/(\d+)\/progress$/.exec(p);
    if (m && req.method() === 'POST') {
      if (!dev || !/^[0-9a-f-]{36}$/.test(dev))
        return json(400, {
          error: 'device_required',
          message: 'Brak nagłówka X-EG-Device (uuid v4).',
        });
      if (!books[m[1]]) {
        // nowy tytuł: limit urządzenia wyczerpany
        return json(429, {
          error: opts.newTitleError || 'limit_device_new_titles',
          message: 'Dzienny limit nowych książek dla tego urządzenia został wykorzystany.',
          details: { retry_after: 3600, device: { new_titles_today: 1, new_titles_max: 1 } },
        });
      }
      return json(202, {
        book_id: `gutenberg:${m[1]}`,
        k: 1,
        window: [1, 2, 3, 4],
        requested: [],
        in_progress: [],
        deferred: [],
        limited: null,
        runs: [],
        failed: [],
        usage: {},
        failed_batches: [],
      });
    }
    return json(404, { error: 'not_found', message: 'Nie ma takiej ścieżki.' });
  });
  return calls;
}
