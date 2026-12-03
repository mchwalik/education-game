import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearBookCaches,
  GUTENDEX_URL,
  lookupRepo,
  MAP_URL,
  parseMetadata,
  parseRepoList,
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
      requested: [1, 2],
      info: { title: 'Some Novel', author: 'Doe, Jane', bytes: 500000 },
    });
    expect(t.gh.dispatches()).toHaveLength(1);
    // powtórzenie: nic nowego
    const again = await tool(t, 'book_add', { book: t.book });
    expect(again.structuredContent).toMatchObject({ requested: [], in_progress: [1, 2] });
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
    expect(ok.structuredContent).toMatchObject({ bootstrap: true, requested: [1, 2] });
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
