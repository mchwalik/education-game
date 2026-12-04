import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearBookCaches,
  GUTENDEX_URL,
  lookupRepo,
  MAP_URL,
  parseMetadata,
  parseRdf,
  parseRepoList,
  RDF_URLS,
  searchBooks,
} from '../src/books';
import { clearCache } from '../src/github';
import { progress, rpc, setup } from './helpers';

/** Faza 2 (03.12.2026): nowe książki — walidacja GITenberg zamiast sztywnej listy, book_search i book_add. */
function tsv(extra: [string, string][]) {
  const rows: string[] = [];
  for (let i = 1; i <= 120; i++) rows.push(`${i}\tFiller-Book_${i}`);
  for (const [n, r] of extra) rows.push(`${n}\t${r}`);
  return rows.join('\n');
}
const raw = (repo: string, f: string) =>
  `https://raw.githubusercontent.com/GITenberg/${repo}/master/${f}`;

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

describe('przeskok (J8 + 04.12.2026): czytelnik za frontem gotowych batchy', () => {
  const bookInputs = (t: ReturnType<typeof setup>) =>
    t.gh
      .dispatches()
      .filter((c) => c.url.includes('/workflows/book.yml/'))
      .map((c) => (c.body as { inputs: Record<string, string> }).inputs);

  it('zdanie z niegotowego batcha 8 przy gotowych 1-2 -> najpierw tekst 8 (osobny run, audio + from_sid), potem 9; bez 3-7', async () => {
    const t = setup({ LOOKAHEAD: '1', AUDIO_ENABLED: 'true' });
    t.gh.setManifest(t.book, ['ready', 'ready', ...Array<'pending'>(7).fill('pending')]);
    const sid = `g${t.book}:c08:s0120`;
    const r = await t.call(progress(t.book, sid));
    expect(await r.json()).toMatchObject({
      k: 8,
      jump: { front: 2 },
      window: [8, 9],
      requested: [8, 9],
      deferred: [],
      audio: { with_text: [8, 9] },
    });
    expect(bookInputs(t)).toEqual([
      { book_id: `gutenberg:${t.book}`, batches: '8', mock: 'false', audio: 'true', from_sid: sid },
      { book_id: `gutenberg:${t.book}`, batches: '9', mock: 'false', audio: 'true' },
    ]);
  });

  it('book.yml bez wejścia from_sid (422) -> ponowienie z audio, bez from_sid', async () => {
    const t = setup({ LOOKAHEAD: '1', AUDIO_ENABLED: 'true' });
    t.gh.rejectFromSidInput = true;
    t.gh.setManifest(t.book, ['ready', 'ready', ...Array<'pending'>(7).fill('pending')]);
    const r = await t.call(progress(t.book, `g${t.book}:c08:s0001`));
    expect(await r.json()).toMatchObject({ requested: [8, 9], audio: { with_text: [8, 9] } });
    const d = bookInputs(t);
    expect(d).toHaveLength(3);
    expect(d[0]).toHaveProperty('from_sid');
    expect(d[1]).toMatchObject({ batches: '8', audio: 'true' });
    expect(d[1]).not.toHaveProperty('from_sid');
  });

  it('dziura w gotowych (1 ready, 2 pending, 3 ready) -> k=3, zleca tylko 4 (nie 2); audio batcha 3 z from_sid', async () => {
    const t = setup({ LOOKAHEAD: '1', AUDIO_ENABLED: 'true' });
    t.gh.setManifest(t.book, ['ready', 'pending', 'ready', 'pending', 'pending']);
    const sid = `g${t.book}:c03:s0001`;
    const r = await t.call(progress(t.book, sid));
    expect(await r.json()).toMatchObject({ k: 3, jump: { front: 1 }, requested: [4] });
    const a = t.gh
      .dispatches()
      .filter((c) => c.url.includes('/workflows/audio.yml/'))
      .map((c) => (c.body as { inputs: Record<string, string> }).inputs);
    expect(a[0]).toEqual({ book: t.book, batches: '3', from_sid: sid });
  });

  it('limit USD obowiązuje także przy przeskoku', async () => {
    const t = setup({
      AUDIO_ENABLED: 'true',
      LOOKAHEAD: '3',
      MAX_USD_PER_DAY: '0.9',
      EST_USD_PER_BATCH: '0.45',
    });
    t.gh.setManifest(t.book, ['ready', ...Array<'pending'>(9).fill('pending')]);
    const r = await t.call(progress(t.book, `g${t.book}:c06:s0001`));
    expect(await r.json()).toMatchObject({
      k: 6,
      requested: [6, 7],
      deferred: [8, 9],
      limited: 'daily_usd',
    });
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
  const rdf = (lang: string, bytes: number, type = 'Text') =>
    `<rdf:RDF><pgterms:ebook><dcterms:title>Pride and\n Prejudice</dcterms:title>` +
    `<dcterms:creator><pgterms:agent><pgterms:name>Austen, Jane</pgterms:name></pgterms:agent></dcterms:creator>` +
    `<dcterms:type><rdf:Description><rdf:value>${type}</rdf:value></rdf:Description></dcterms:type>` +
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
    });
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
