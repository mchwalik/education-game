import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearBookCaches,
  GUTENDEX_URL,
  gutendexBookUrl,
  isBlockedSubjects,
  lookupRepo,
  MAP_URL,
  parseMetadata,
  parseRdf,
  parseRepoList,
  RDF_URLS,
  searchBooks,
} from '../src/books';
import { clearCache } from '../src/github';
import { DEFAULT_BLOCKED_BOOKS } from '../src/content';
import { makeManifest, progress, REST, rpc, setup } from './helpers';

/** Faza 2 (03.12.2026): nowe książki — walidacja GITenberg zamiast sztywnej listy, book_search i book_add. */
function tsv(extra: [string, string][]) {
  const rows: string[] = [];
  for (let i = 1; i <= 120; i++) rows.push(`${i}\tFiller-Book_${i}`);
  for (const [n, r] of extra) rows.push(`${n}\t${r}`);
  return rows.join('\n');
}
const raw = (repo: string, f: string) =>
  `https://raw.githubusercontent.com/GITenberg/${repo}/master/${f}`;
/** Odpowiedź Gutendex /books/<id>/ (tematy + półki do filtra treści na ścieżce GITenberg). */
const gxBook = (
  id: string,
  o: { lang?: string; subjects?: string[]; bookshelves?: string[]; title?: string } = {},
) =>
  JSON.stringify({
    id: Number(id),
    title: o.title ?? 'Some Novel',
    authors: [{ name: 'Doe, Jane' }],
    languages: [o.lang ?? 'en'],
    media_type: 'Text',
    subjects: o.subjects ?? ['Love stories'],
    bookshelves: o.bookshelves ?? [],
  });

function openSetup() {
  const t = setup({ OPEN_BOOKS: 'true', ALLOWED_BOOKS: '45' });
  const repo = `Some-Novel_${t.book}`;
  t.gh.ext.set(MAP_URL, [
    200,
    tsv([
      [t.book, repo],
      ['2000001', 'Le-Roman_2000001'],
    ]),
  ]);
  t.gh.ext.set(raw(repo, 'metadata.yaml'), [
    200,
    `title: Some Novel\nlanguage: en\ncreator:\n  author:\n    agent_name: Doe, Jane\n`,
  ]);
  t.gh.ext.set(raw(repo, `${t.book}.txt`), [200, '', { 'content-length': '500000' }]);
  t.gh.ext.set(raw('Le-Roman_2000001', 'metadata.yaml'), [200, 'title: Le Roman\nlanguage: fr\n']);
  t.gh.ext.set(gutendexBookUrl(t.book), [200, gxBook(t.book)]);
  t.gh.ext.set(gutendexBookUrl('2000001'), [200, gxBook('2000001', { lang: 'fr' })]);
  t.gh.ext.set(gutendexBookUrl('3000003'), [200, gxBook('3000003')]);
  return { ...t, repo };
}
async function tool(t: ReturnType<typeof setup>, name: string, args: Record<string, unknown>) {
  const r = await t.call(
    rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  );
  return (
    (await r.json()) as { result: { structuredContent: Record<string, unknown>; isError: boolean } }
  ).result;
}

beforeEach(() => {
  clearCache();
  clearBookCaches();
});

describe('nowe książki', () => {
  it('parsery: mapa TSV i metadata.yaml', () => {
    expect(parseRepoList('45\tAnne-of-Green-Gables_45\nbad\tx y\n').get('45')).toBe(
      'Anne-of-Green-Gables_45',
    );
    expect(parseMetadata('title: Emma\nlanguage:\n- en\n  agent_name: Austen, Jane\n')).toEqual({
      title: 'Emma',
      language: 'en',
      author: 'Austen, Jane',
      subjects: [],
    });
    const text = '45\tAnne-of-Green-Gables_45\n145\tMiddlemarch_145\n4500\tX_4500';
    expect(lookupRepo(text, '45')).toBe('Anne-of-Green-Gables_45');
    expect(lookupRepo(text, '145')).toBe('Middlemarch_145');
    expect(lookupRepo(text, '4500')).toBe('X_4500');
    expect(lookupRepo(text, '5')).toBeNull();
    expect(lookupRepo(text, '450')).toBeNull();
  });

  it('book_add: angielska książka z GITenberg -> batche 1-2 (bootstrap) z metadanymi', async () => {
    const t = openSetup();
    const r = await tool(t, 'book_add', { book: t.book });
    expect(r.isError).toBe(false);
    expect(r.structuredContent).toMatchObject({
      bootstrap: true,
      requested: [1, 2, 3],
      info: { title: 'Some Novel', author: 'Doe, Jane', bytes: 500000 },
    });
    expect(t.gh.dispatches()).toHaveLength(1);
    // powtórzenie: nic nowego
    const again = await tool(t, 'book_add', { book: t.book });
    expect(again.structuredContent).toMatchObject({ requested: [], in_progress: [1, 2, 3] });
    expect(t.gh.dispatches()).toHaveLength(1);
  });

  it('book_add odrzuca: spoza GITenberg, nie po angielsku, za duża; bez OPEN_BOOKS — lista', async () => {
    const t = openSetup();
    expect((await tool(t, 'book_add', { book: '3000003' })).structuredContent).toMatchObject({
      error: 'book_not_in_gitenberg',
    });
    expect((await tool(t, 'book_add', { book: '2000001' })).structuredContent).toMatchObject({
      error: 'book_not_english',
    });
    t.gh.ext.set(raw(t.repo, `${t.book}.txt`), [200, '', { 'content-length': '9000000' }]);
    clearBookCaches();
    expect((await tool(t, 'book_add', { book: t.book })).structuredContent).toMatchObject({
      error: 'book_too_large',
    });
    expect(t.gh.dispatches()).toHaveLength(0);
    const closed = setup();
    expect((await tool(closed, 'book_add', { book: '3000003' })).structuredContent).toMatchObject({
      error: 'book_not_allowed',
    });
  });

  it('book_progress bez manifestu też waliduje nową książkę', async () => {
    const t = openSetup();
    const bad = await tool(t, 'book_progress', { book: '2000001' });
    expect(bad.structuredContent).toMatchObject({ error: 'book_not_english' });
    const ok = await tool(t, 'book_progress', { book: t.book });
    expect(ok.structuredContent).toMatchObject({ bootstrap: true, requested: [1, 2, 3] });
  });

  it('awaria GITenberg -> source_unavailable (bez zapamiętania)', async () => {
    const t = setup({ OPEN_BOOKS: 'true', ALLOWED_BOOKS: '45' });
    t.gh.ext.set(MAP_URL, [503, 'down']);
    expect((await tool(t, 'book_add', { book: t.book })).structuredContent).toMatchObject({
      error: 'source_unavailable',
    });
    expect(t.gh.dispatches()).toHaveLength(0);
  });

  it('book_search: Gutendex, a gdy nie odpowiada — tytuły z mapy GITenberg', async () => {
    const t = openSetup();
    t.gh.ext.set(`${GUTENDEX_URL}?languages=en&search=pride`, [
      200,
      JSON.stringify({
        results: [
          {
            id: 1342,
            title: 'Pride and Prejudice',
            authors: [{ name: 'Austen, Jane' }],
            languages: ['en'],
            download_count: 9,
            media_type: 'Text',
          },
          {
            id: 999999,
            title: 'Pride Audio',
            authors: [],
            languages: ['en'],
            download_count: 1,
            media_type: 'Sound',
          },
          {
            id: 7,
            title: 'Pride',
            authors: [],
            languages: ['en'],
            download_count: 2,
            media_type: 'Text',
          },
        ],
      }),
    ]);
    t.gh.ext.set(MAP_URL, [
      200,
      tsv([
        [t.book, t.repo],
        ['1342', 'Pride-and-Prejudice_1342'],
        ['2000001', 'Le-Roman_2000001'],
      ]),
    ]);
    const gx = await tool(t, 'book_search', { query: 'pride' });
    expect(gx.structuredContent).toMatchObject({
      query: 'pride',
      source: 'gutendex',
      hits: [
        {
          num: '1342',
          title: 'Pride and Prejudice',
          author: 'Austen, Jane',
          language: 'en',
          downloads: 9,
          available: true,
        },
        { num: '7', available: true },
      ],
    });
    expect((gx.structuredContent.hits as unknown[]).length).toBe(2);
    // zapas: tytuły z mapy + metadata.yaml; książka nieangielska odfiltrowana
    const fb = await tool(t, 'book_search', { query: 'some novel' });
    expect(fb.structuredContent).toMatchObject({
      source: 'gitenberg',
      hits: [
        {
          num: t.book,
          title: 'Some Novel',
          author: 'Doe, Jane',
          language: 'en',
          downloads: null,
          available: true,
        },
      ],
    });
    expect((await tool(t, 'book_search', { query: 'roman' })).structuredContent).toMatchObject({
      source: 'gitenberg',
      hits: [],
    });
    expect((await tool(t, 'book_search', { query: 'x' })).structuredContent).toMatchObject({
      error: 'bad_query',
    });
  });

  it('book_search: Gutendex za wolny -> limit czasu i zapas; oba źródła padnięte -> source_unavailable', async () => {
    const t = openSetup();
    const slow: typeof fetch = (input, init) => {
      const url = String(input);
      if (url.startsWith(GUTENDEX_URL))
        return new Promise((_, rej) =>
          init?.signal?.addEventListener('abort', () => rej(new Error('abort'))),
        );
      return t.gh.fetch(input, init);
    };
    const r = await searchBooks('some novel', slow, Date.now(), 20);
    expect(r).toMatchObject({ source: 'gitenberg', hits: [{ num: t.book }] });
    clearBookCaches();
    t.gh.ext.set(MAP_URL, [503, 'down']);
    expect(
      (await tool(t, 'book_search', { query: 'nothing here' })).structuredContent,
    ).toMatchObject({ error: 'source_unavailable' });
  });
});

describe('reguła wyprzedzenia LOOKAHEAD=1 (produkcja od 03.12.2026)', () => {
  it('czytam batch 2 (skończony batch 1) -> rusza 3; czytam batch 3 -> rusza 4', async () => {
    const t = setup({ LOOKAHEAD: '1' });
    t.gh.setManifest(t.book, ['ready', 'ready', 'pending', 'pending', 'pending']);
    const a = await t.call(progress(t.book, `g${t.book}:c01:s0060`));
    expect(await a.json()).toMatchObject({ k: 1, window: [1, 2], requested: [] });
    const b = await t.call(progress(t.book, `g${t.book}:c02:s0001`));
    expect(await b.json()).toMatchObject({ k: 2, window: [1, 2, 3], requested: [3] });
    t.gh.setManifest(t.book, ['ready', 'ready', 'ready', 'pending', 'pending']);
    const c = await t.call(progress(t.book, `g${t.book}:c03:s0001`));
    expect(await c.json()).toMatchObject({ k: 3, requested: [4] });
  });
});

describe('bezpiecznik J8: k przycięte do frontu gotowych batchy', () => {
  it('zdanie z niegotowego batcha 8 przy gotowych 1-2 -> tylko batch 3 (k=2, k_reported=8)', async () => {
    const t = setup({ LOOKAHEAD: '1' });
    t.gh.setManifest(t.book, ['ready', 'ready', ...Array<'pending'>(7).fill('pending')]);
    const r = await t.call(progress(t.book, `g${t.book}:c08:s0001`));
    expect(await r.json()).toMatchObject({
      k: 2,
      k_reported: 8,
      window: [1, 2, 3],
      requested: [3],
      deferred: [],
    });
    expect(t.gh.dispatches()).toHaveLength(1);
  });

  it('dziura w gotowych (1 ready, 2 pending, 3 ready) -> front=1, zleca tylko 2', async () => {
    const t = setup({ LOOKAHEAD: '1' });
    t.gh.setManifest(t.book, ['ready', 'pending', 'ready', 'pending', 'pending']);
    const r = await t.call(progress(t.book, `g${t.book}:c03:s0001`));
    expect(await r.json()).toMatchObject({ k: 1, k_reported: 3, requested: [2] });
  });
});

describe('book_manifest: progress_pct = gotowe batche / wszystkie', () => {
  it('2 z 7 gotowych -> 28.6 (nadpisuje wartość z pipeline’u)', async () => {
    const t = setup();
    t.gh.setManifest(t.book, [
      'ready',
      'ready',
      'pending',
      'pending',
      'processing',
      'pending',
      'pending',
    ]);
    const m = JSON.parse(t.gh.files.get(`books/${t.book}/manifest.json`)!);
    m.progress_pct = 4.6;
    t.gh.files.set(`books/${t.book}/manifest.json`, JSON.stringify(m));
    const r = await tool(t, 'book_manifest', { book: t.book });
    expect(r.structuredContent).toMatchObject({
      manifest: { batches_total: 7, batches_ready: 2, progress_pct: 28.6 },
    });
  });
});

describe('walidacja z katalogu RDF (PGLAF)', () => {
  const rdf = (lang: string, bytes: number, type = 'Text', subjects = ['Love stories']) =>
    `<rdf:RDF><pgterms:ebook><dcterms:title>Pride and\n Prejudice</dcterms:title>` +
    `<dcterms:creator><pgterms:agent><pgterms:name>Austen, Jane</pgterms:name></pgterms:agent></dcterms:creator>` +
    `<dcterms:type><rdf:Description><rdf:value>${type}</rdf:value></rdf:Description></dcterms:type>` +
    subjects
      .map(
        (s) =>
          `<dcterms:subject><rdf:Description><rdf:value>${s}</rdf:value></rdf:Description></dcterms:subject>`,
      )
      .join('') +
    `<dcterms:language><rdf:Description><rdf:value rdf:datatype="x">${lang}</rdf:value></rdf:Description></dcterms:language>` +
    `<dcterms:hasFormat><pgterms:file rdf:about="https://www.gutenberg.org/ebooks/1342.epub.images"><dcterms:extent rdf:datatype="i">24864507</dcterms:extent></pgterms:file></dcterms:hasFormat>` +
    `<dcterms:hasFormat><pgterms:file rdf:about="https://www.gutenberg.org/ebooks/1342.txt.utf-8"><dcterms:extent rdf:datatype="i">${bytes}</dcterms:extent></pgterms:file></dcterms:hasFormat>` +
    `</pgterms:ebook></rdf:RDF>`;
  const url = (n: string) => RDF_URLS[0]!.replace(/\{id\}/g, n);

  it('parseRdf: tytuł, autor, język, rozmiar .txt.utf-8', () => {
    expect(parseRdf(rdf('en', 772386))).toEqual({
      type: 'Text',
      languages: ['en'],
      title: 'Pride and Prejudice',
      author: 'Austen, Jane',
      bytes: 772386,
      subjects: ['Love stories'],
    });
  });

  it('tematy/półki erotyczne -> book_not_allowed (po polsku); PUBLIC_BLOCKED_BOOKS blokuje numer', async () => {
    const t = setup({ OPEN_BOOKS: 'true', ALLOWED_BOOKS: '45' });
    const withSubj = (subj: string) => rdf('en', 772386, 'Text', [subj]);
    expect(parseRdf(withSubj('Love stories')).subjects).toEqual(['Love stories']);
    t.gh.ext.set(url('3000'), [200, withSubj('Erotic literature')]);
    const r = await tool(t, 'book_add', { book: '3000' });
    expect(r.structuredContent).toMatchObject({ error: 'book_not_allowed' });
    expect(String(r.structuredContent.message)).toContain('nie może zostać dodana');
    t.gh.ext.set(url('3001'), [200, withSubj('Love stories')]);
    expect((await tool(t, 'book_add', { book: '3001' })).structuredContent).toMatchObject({
      bootstrap: true,
    });
    // lista blokad (bez żadnych zapytań do źródła)
    const b = setup({ OPEN_BOOKS: 'true', PUBLIC_BLOCKED_BOOKS: '3002, 3003' });
    const r2 = await tool(b, 'book_add', { book: '3003' });
    expect(r2.structuredContent).toMatchObject({ error: 'book_not_allowed' });
  });

  it('book_add: książka spoza GITenberg przechodzi z RDF; nieangielska / za duża / nie istnieje odrzucone', async () => {
    const t = setup({ OPEN_BOOKS: 'true', ALLOWED_BOOKS: '45' });
    t.gh.ext.set(url(t.book), [200, rdf('en', 772386)]);
    const ok = await tool(t, 'book_add', { book: t.book });
    expect(ok.structuredContent).toMatchObject({
      bootstrap: true,
      requested: [1, 2, 3],
      info: { title: 'Pride and Prejudice', author: 'Austen, Jane', language: 'en', bytes: 772386 },
    });
    t.gh.ext.set(url('2000'), [200, rdf('es', 2_000_000)]);
    expect((await tool(t, 'book_add', { book: '2000' })).structuredContent).toMatchObject({
      error: 'book_not_english',
    });
    t.gh.ext.set(url('2001'), [200, rdf('en', 9_000_000)]);
    expect((await tool(t, 'book_add', { book: '2001' })).structuredContent).toMatchObject({
      error: 'book_too_large',
    });
    t.gh.ext.set(url('2002'), [404, 'nope']);
    expect((await tool(t, 'book_add', { book: '2002' })).structuredContent).toMatchObject({
      error: 'book_not_found',
    });
    t.gh.ext.set(url('2003'), [200, rdf('en', 50_000, 'Sound')]);
    expect((await tool(t, 'book_add', { book: '2003' })).structuredContent).toMatchObject({
      error: 'book_no_text',
    });
    expect(t.gh.dispatches()).toHaveLength(1);
  });
});

/**
 * Uszczelnienie filtra treści (PEGI/IARC): nazwy tematów i półek wzięte z katalogu PG (pg_catalog.csv, RDF PGLAF,
 * 03.12.2026), nie zgadywane. Patrz src/content.ts.
 */
describe('filtr treści', () => {
  const t0Blocked = '5611'; // Satyricon (DEFAULT_BLOCKED_BOOKS), tu dodatkowo przez PUBLIC_BLOCKED_BOOKS
  const rdfUrl = (n: string) => RDF_URLS[0]!.replace(/\{id\}/g, n);
  const rdfDoc = (o: { title?: string; subjects?: string[]; shelves?: string[] }) =>
    `<rdf:RDF><pgterms:ebook><dcterms:title>${o.title ?? 'A Novel'}</dcterms:title>` +
    `<dcterms:type><rdf:Description><rdf:value>Text</rdf:value></rdf:Description></dcterms:type>` +
    `<dcterms:language><rdf:Description><rdf:value rdf:datatype="x">en</rdf:value></rdf:Description></dcterms:language>` +
    (o.subjects ?? [])
      .map(
        (s) =>
          `<dcterms:subject><rdf:Description><rdf:value>${s}</rdf:value></rdf:Description></dcterms:subject>`,
      )
      .join('') +
    (o.shelves ?? [])
      .map(
        (s) =>
          `<pgterms:bookshelf><rdf:Description><rdf:value>${s}</rdf:value></rdf:Description></pgterms:bookshelf>`,
      )
      .join('') +
    `<dcterms:hasFormat><pgterms:file rdf:about="https://www.gutenberg.org/ebooks/9.txt.utf-8"><dcterms:extent rdf:datatype="i">500000</dcterms:extent></pgterms:file></dcterms:hasFormat>` +
    `</pgterms:ebook></rdf:RDF>`;

  /** RDF niedostępne (oba lustra 503) -> ścieżka GITenberg; książka jest w mapie i ma tekst. */
  function fallbackSetup() {
    const t = setup({ OPEN_BOOKS: 'true', ALLOWED_BOOKS: '45' });
    const repo = `Some-Novel_${t.book}`;
    for (const tpl of RDF_URLS) t.gh.ext.set(tpl.replace(/\{id\}/g, t.book), [503, 'maintenance']);
    t.gh.ext.set(MAP_URL, [200, tsv([[t.book, repo]])]);
    t.gh.ext.set(raw(repo, 'metadata.yaml'), [200, 'title: Some Novel\nlanguage: en\n']);
    t.gh.ext.set(raw(repo, `${t.book}.txt`), [200, '', { 'content-length': '500000' }]);
    return { ...t, repo };
  }

  it('kryteria: realne nazwy półek i tematów PG blokowane; klasyka z dojrzałymi motywami nie', () => {
    for (const s of [
      'Category: Sexuality & Erotica',
      'Erotic Fiction',
      'Erotic fiction',
      'Erotic literature -- Early works to 1800',
      'Erotic poetry, Latin',
      'Pornography',
      'Bawdy poetry',
      'Sadomasochism -- Fiction',
      'Sadism -- Fiction',
      'Masochism -- Fiction',
      'Sexual dominance and submission -- Fiction',
      'Sexual intercourse',
      'Sex instruction for men',
      'Obscenity (Law) -- United States',
    ])
      expect(isBlockedSubjects([s]), s).toBe(true);
    for (const s of [
      'Love stories',
      'Category: Gender & Sexuality Studies',
      'Rape -- Fiction',
      'Prostitution -- Fiction',
      'Seduction -- Fiction',
      'Courtesans -- Fiction',
      'Wessex (England) -- Fiction',
      'Venus (Planet) -- Fiction',
      'Sussex (England) -- Fiction',
      'Best Books Ever Listings',
      "Banned Books from Anne Haight's list",
    ])
      expect(isBlockedSubjects([s]), s).toBe(false);
  });

  it('parseMetadata: tematy i półki GITenberga w obu formatach zapisu', () => {
    const y =
      `title: X\nlanguage: en\ngutenberg_bookshelf:\n- Best Books Ever Listings\n- Erotic Fiction\n` +
      `identifiers:\n  gutenberg: '9'\nsubjects:\n- '!lcsh: Love stories'\n- '!lcc: PR'\n- !lcsh 'Erotic fiction'\n- GITenberg\ntitle2: y\n`;
    expect(parseMetadata(y).subjects).toEqual([
      'Love stories',
      'Erotic fiction',
      'Best Books Ever Listings',
      'Erotic Fiction',
    ]);
  });

  it('RDF: półka „Category: Sexuality & Erotica” (encja &amp;) i erotyczny tytuł -> not_allowed; brak tematów -> unclassified', async () => {
    const t = setup({ OPEN_BOOKS: 'true', ALLOWED_BOOKS: '45' });
    t.gh.ext.set(rdfUrl('4001'), [
      200,
      rdfDoc({
        subjects: ['Love stories'],
        shelves: ['Category: Novels', 'Category: Sexuality &amp; Erotica'],
      }),
    ]);
    expect((await tool(t, 'book_add', { book: '4001' })).structuredContent).toMatchObject({
      error: 'book_not_allowed',
    });
    t.gh.ext.set(rdfUrl('4002'), [
      200,
      rdfDoc({
        title: 'The Power of Mesmerism: A Highly Erotic Narrative',
        subjects: ['Mesmerism'],
      }),
    ]);
    expect((await tool(t, 'book_add', { book: '4002' })).structuredContent).toMatchObject({
      error: 'book_not_allowed',
    });
    t.gh.ext.set(rdfUrl('4003'), [200, rdfDoc({})]);
    const u = await tool(t, 'book_add', { book: '4003' });
    expect(u.structuredContent).toMatchObject({ error: 'book_unclassified' });
    expect(String(u.structuredContent.message)).toContain('nie da się ocenić');
    // sama półka wystarcza do klasyfikacji
    t.gh.ext.set(rdfUrl('4004'), [200, rdfDoc({ shelves: ['Category: Novels'] })]);
    expect((await tool(t, 'book_add', { book: '4004' })).structuredContent).toMatchObject({
      bootstrap: true,
    });
    expect(t.gh.dispatches()).toHaveLength(1);
  });

  it('ścieżka GITenberg: półka erotyczna z Gutendex -> not_allowed (wcześniej przechodziła bez filtra)', async () => {
    const t = fallbackSetup();
    t.gh.ext.set(gutendexBookUrl(t.book), [
      200,
      gxBook(t.book, {
        subjects: ['Love stories'],
        bookshelves: ['Category: Sexuality & Erotica'],
      }),
    ]);
    const r = await tool(t, 'book_add', { book: t.book });
    expect(r.structuredContent).toMatchObject({ error: 'book_not_allowed' });
    expect(t.gh.dispatches()).toHaveLength(0);
  });

  it('ścieżka GITenberg: temat erotyczny w metadata.yaml -> not_allowed; czysta książka przechodzi', async () => {
    const t = fallbackSetup();
    t.gh.ext.set(gutendexBookUrl(t.book), [200, gxBook(t.book)]);
    t.gh.ext.set(raw(t.repo, 'metadata.yaml'), [
      200,
      "title: Some Novel\nlanguage: en\nsubjects:\n- !lcsh 'Erotic fiction'\n- GITenberg\n",
    ]);
    expect((await tool(t, 'book_add', { book: t.book })).structuredContent).toMatchObject({
      error: 'book_not_allowed',
    });
    clearBookCaches();
    t.gh.ext.set(raw(t.repo, 'metadata.yaml'), [200, 'title: Some Novel\nlanguage: en\n']);
    expect((await tool(t, 'book_add', { book: t.book })).structuredContent).toMatchObject({
      bootstrap: true,
      info: { title: 'Some Novel', bytes: 500000 },
    });
  });

  it('ścieżka GITenberg fail-closed: Gutendex nie odpowiada -> source_unavailable (bez zapamiętania); 404 -> not_found', async () => {
    const t = fallbackSetup();
    t.gh.ext.set(gutendexBookUrl(t.book), [503, 'down']);
    const r = await tool(t, 'book_add', { book: t.book });
    expect(r.structuredContent).toMatchObject({ error: 'source_unavailable' });
    expect(String(r.structuredContent.message)).toContain('zweryfikować treści');
    // odpowiedź bez pól subjects/bookshelves też nie wystarcza do oceny
    t.gh.ext.set(gutendexBookUrl(t.book), [
      200,
      JSON.stringify({ id: Number(t.book), title: 'X' }),
    ]);
    expect((await tool(t, 'book_add', { book: t.book })).structuredContent).toMatchObject({
      error: 'source_unavailable',
    });
    expect(t.gh.dispatches()).toHaveLength(0);
    // wynik awarii nie jest zapamiętany: Gutendex wraca -> książka przechodzi
    t.gh.ext.set(gutendexBookUrl(t.book), [200, gxBook(t.book)]);
    expect((await tool(t, 'book_add', { book: t.book })).structuredContent).toMatchObject({
      bootstrap: true,
    });
    const t2 = fallbackSetup();
    t2.gh.ext.set(gutendexBookUrl(t2.book), [404, '{"detail":"Not found."}']);
    expect((await tool(t2, 'book_add', { book: t2.book })).structuredContent).toMatchObject({
      error: 'book_not_found',
    });
  });

  it('ścieżka GITenberg: książka bez tematów i półek w obu źródłach -> unclassified', async () => {
    const t = fallbackSetup();
    t.gh.ext.set(gutendexBookUrl(t.book), [200, gxBook(t.book, { subjects: [], bookshelves: [] })]);
    expect((await tool(t, 'book_add', { book: t.book })).structuredContent).toMatchObject({
      error: 'book_unclassified',
    });
  });

  it('domyślna lista blokad (inne tomy dzieł oznaczonych jako erotyka) + PUBLIC_BLOCKED_BOOKS; bez zapytań do źródeł', async () => {
    expect(DEFAULT_BLOCKED_BOOKS).toEqual(
      expect.arrayContaining(['2951', '5611', '23700', '3435']),
    );
    expect(new Set(DEFAULT_BLOCKED_BOOKS).size).toBe(DEFAULT_BLOCKED_BOOKS.length);
    // klasyka z obecnego katalogu nie jest na liście
    for (const n of ['11', '16', '45', '1342']) expect(DEFAULT_BLOCKED_BOOKS).not.toContain(n);
    const t = setup({ OPEN_BOOKS: 'true', ALLOWED_BOOKS: '45,2951', PUBLIC_BLOCKED_BOOKS: '777' });
    const before = t.gh.calls.length;
    for (const b of ['2951', '777']) {
      const r = await tool(t, 'book_add', { book: b });
      expect(r.structuredContent).toMatchObject({ error: 'book_not_allowed' });
    }
    expect(t.gh.calls.length).toBe(before); // blokada przed jakimkolwiek zapytaniem (nawet gdy numer w ALLOWED_BOOKS)
  });

  it('zablokowany tytuł znika z odczytów (manifest, batch) i z katalogu, nawet gdy dane są na gałęzi books', async () => {
    const t = setup({ OPEN_BOOKS: 'true', PUBLIC_BLOCKED_BOOKS: t0Blocked });
    t.gh.files.set(
      `books/${t0Blocked}/manifest.json`,
      JSON.stringify(makeManifest(t0Blocked, ['ready'])),
    );
    t.gh.files.set(`books/${t0Blocked}/batches/001.json`, '{}');
    const m = await tool(t, 'book_manifest', { book: t0Blocked });
    expect(m.structuredContent).toMatchObject({ error: 'book_not_allowed' });
    const pub = (p: string) =>
      t.call(new Request(`${REST}/p/v1${p}`, { headers: { 'cf-connecting-ip': '203.0.113.9' } }));
    expect((await pub(`/books/${t0Blocked}/manifest`)).status).toBe(403);
    expect((await pub(`/books/${t0Blocked}/batches/1`)).status).toBe(403);
    const cat = (await (await pub('/catalog')).json()) as { books: { num: string }[] };
    expect(cat.books.map((b) => b.num)).not.toContain(t0Blocked);
  });

  it('wyszukiwanie ukrywa tytuły z półek/tematów erotycznych (Gutendex) i z listy blokad', async () => {
    const t = setup({ OPEN_BOOKS: 'true' });
    const hit = (
      id: number,
      title: string,
      bookshelves: string[] = [],
      subjects: string[] = [],
    ) => ({
      id,
      title,
      authors: [],
      languages: ['en'],
      download_count: 1,
      media_type: 'Text',
      subjects,
      bookshelves,
    });
    t.gh.ext.set(`${GUTENDEX_URL}?languages=en&search=memoirs`, [
      200,
      JSON.stringify({
        results: [
          hit(9001, 'Clean Memoirs', ['Category: Biographies'], ['Love stories']),
          hit(9002, 'Shelved Memoirs', ['Category: Sexuality & Erotica']),
          hit(9003, 'Tagged Memoirs', [], ['Erotic fiction']),
          hit(2951, 'The Memoirs of Jacques Casanova de Seingalt, Volume 01'),
        ],
      }),
    ]);
    const r = await tool(t, 'book_search', { query: 'memoirs' });
    expect((r.structuredContent.hits as { num: string }[]).map((h) => h.num)).toEqual(['9001']);
  });
});
