import { isBlockedSubjects } from './content';
import type { Fetcher } from './github';

export { BLOCKED_SUBJECT, isBlockedSubjects } from './content';

/**
 * Nowe książki (od 03.12.2026, faza 2): walidacja i wyszukiwanie zamiast sztywnej listy ALLOWED_BOOKS.
 *
 * Źródło prawdy = GITenberg (lustro Project Gutenberg na GitHubie) — to samo, z którego pipeline pobiera tekst
 * (pipeline/eg_pipeline/fetch.py), więc książka, która przejdzie walidację, da się też pobrać w Actions:
 *  - mapa numer -> repo: GITenberg_repo_list.tsv (ok. 4 MB, 72,5 tys. pozycji),
 *  - język i tytuł: metadata.yaml w repo książki (`language: en`),
 *  - rozmiar: nagłówek content-length pliku tekstu (drabinka <ID>.txt -> <ID>-0.txt -> <ID>-8.txt).
 * gutenberg.org nie ma CORS i bywa w przerwie technicznej (503), dlatego nie jest używany do walidacji.
 * Wyszukiwanie: Gutendex (tytuł + autor, JSON) z krótkim limitem czasu; gdy nie odpowiada — tytuły z mapy GITenberg.
 *
 * Filtr treści (content.ts) działa na KAŻDEJ ścieżce walidacji, fail-closed dla nowych tytułów:
 *  - ścieżka RDF: tematy + półki + tytuł z RDF katalogu PG;
 *  - ścieżka GITenberg (lustra RDF nie odpowiadają): tematy/półki z Gutendex /books/<id> (aktualny katalog PG) +
 *    tematy/półki z metadata.yaml GITenberga. metadata.yaml jest z 2015 r. — w danych z 03.12.2026 nie wykrył
 *    58 z 91 zablokowanych tytułów obecnych w GITenbergu, dlatego sam nie wystarcza: gdy Gutendex nie odpowiada,
 *    książka jest odrzucana (source_unavailable, bez zapamiętania — kolejna próba zapyta ponownie);
 *  - książka bez żadnych tematów i półek w katalogu = nie da się jej ocenić -> unclassified (odmowa).
 */

export const MAP_URL =
  'https://raw.githubusercontent.com/gitenberg-dev/gitberg/master/gitenberg/data/GITenberg_repo_list.tsv';
export const RAW_URL = 'https://raw.githubusercontent.com/GITenberg/{repo}/master/{file}';
export const GUTENDEX_URL = 'https://gutendex.com/books/';
const FILE_LADDER = ['{id}.txt', '{id}-0.txt', '{id}-8.txt'];
const UA = { 'user-agent': 'eg-batches-worker' };

export interface BookInfo {
  num: string;
  repo: string;
  title: string;
  author: string;
  language: string;
  bytes: number | null;
}

export interface BookCheck {
  ok: boolean;
  reason?:
    | 'not_in_gitenberg'
    | 'not_found'
    | 'not_english'
    | 'too_small'
    | 'too_large'
    | 'not_allowed'
    | 'no_text'
    | 'unclassified'
    | 'source_unavailable';
  info?: BookInfo;
}

export interface Limits {
  minBytes: number;
  maxBytes: number;
}

/* ---- mapa numer -> repo (w pamięci izolatu, odświeżana co dobę) ----
 * Plik ma ok. 4 MB / 72,5 tys. wierszy. Plan Free Workers ma limit CPU ~10 ms na zapytanie, dlatego NIE budujemy
 * z niego Map (dziesiątki ms CPU), tylko trzymamy surowy tekst i szukamy natywnym indexOf (pojedyncze ms).
 * Pobranie idzie przez cache brzegowy Cloudflare (cf.cacheTtl), więc nowy izolat zwykle nie ciągnie pliku z GitHuba. */
interface RepoIndex {
  at: number;
  text: string;
  lower: string | null;
}
let mapCache: RepoIndex | null = null;
const MAP_TTL_MS = 86_400_000;

export function clearBookCaches(): void {
  mapCache = null;
  checks.clear();
}

/** Pełne parsowanie (tylko testy/diagnostyka — w Workerze używamy lookupRepo na surowym tekście). */
export function parseRepoList(tsv: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of tsv.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 1) continue;
    const num = line.slice(0, tab).trim();
    const repo = line.slice(tab + 1).trim();
    if (/^[1-9]\d{0,6}$/.test(num) && /^[A-Za-z0-9._-]+$/.test(repo)) m.set(num, repo);
  }
  return m;
}

/** Repo GITenberga dla numeru albo null — indexOf po "\n<num>\t" (bez budowania mapy). */
export function lookupRepo(text: string, num: string): string | null {
  const key = `${num}\t`;
  let i = 0;
  if (!text.startsWith(key)) {
    i = text.indexOf(`\n${key}`);
    if (i < 0) return null;
    i += 1;
  }
  const start = i + key.length;
  let end = text.indexOf('\n', start);
  if (end < 0) end = text.length;
  const repo = text.slice(start, end).trim();
  return /^[A-Za-z0-9._-]+$/.test(repo) ? repo : null;
}

const cacheOpts = (ttl: number) =>
  ({ cf: { cacheTtl: ttl, cacheEverything: true } }) as RequestInit;

async function repoIndex(fetcher: Fetcher, now: number): Promise<RepoIndex> {
  if (mapCache && now - mapCache.at < MAP_TTL_MS) return mapCache;
  const r = await fetcher(MAP_URL, { headers: UA, ...cacheOpts(86_400) });
  if (!r.ok) throw new Error(`map_http_${r.status}`);
  const text = await r.text();
  if (text.length < 1000 && text.split('\n').length < 100) throw new Error('map_too_small');
  mapCache = { at: now, text, lower: null };
  return mapCache;
}

export async function repoOf(num: string, fetcher: Fetcher, now: number): Promise<string | null> {
  return lookupRepo((await repoIndex(fetcher, now)).text, num);
}

/** Elementy listy YAML najwyższego poziomu `key:` ("- wartość" w kolejnych wierszach). */
function yamlList(yaml: string, key: string): string[] {
  const out: string[] = [];
  const lines = yaml.split('\n');
  let i = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (i < 0) return out;
  for (i += 1; i < lines.length; i++) {
    const m = /^\s*-\s+(.*)$/.exec(lines[i]!);
    if (!m) break;
    out.push(m[1]!);
  }
  return out;
}

/** Temat z metadata.yaml: "'!lcsh: Love stories'" / "!lcsh 'Sex'" -> "Love stories" / "Sex"; klasy LCC i znacznik GITenberg pomijane. */
function yamlSubject(raw: string): string | null {
  const unq = (x: string) =>
    x
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .trim();
  let v = unq(raw);
  if (/^!lcc\b/i.test(v) || v === 'GITenberg') return null;
  v = unq(v.replace(/^!lcsh:?\s*/i, ''));
  return v || null;
}

/** Proste pola z metadata.yaml GITenberga (bez parsera YAML: title, language, pierwszy agent_name twórcy, tematy + półki). */
export function parseMetadata(yaml: string): {
  title: string;
  language: string;
  author: string;
  subjects: string[];
} {
  const field = (re: RegExp) => (re.exec(yaml)?.[1] ?? '').trim().replace(/^['"]|['"]$/g, '');
  let language = field(/^language:[ \t]*(\S.*)$/m);
  if (!language) {
    // lista: language:\n- en
    const m = /^language:\s*\n\s*-\s*(\S+)/m.exec(yaml);
    language = m ? m[1]! : '';
  }
  const author = field(/^[ \t]*agent_name:[ \t]*(\S.*)$/m);
  const subjects = [...yamlList(yaml, 'subjects'), ...yamlList(yaml, 'gutenberg_bookshelf')]
    .map(yamlSubject)
    .filter((x): x is string => x !== null);
  return {
    title: field(/^title:[ \t]*(\S.*)$/m),
    language: language.toLowerCase(),
    author,
    subjects,
  };
}

const checks = new Map<string, { at: number; res: BookCheck }>();
const CHECK_TTL_MS = 6 * 3_600_000;

/** Czy książkę można przygotować: jest w GITenbergu, po angielsku, rozmiar tekstu w granicach. */
export async function checkBook(
  num: string,
  fetcher: Fetcher,
  now: number,
  limits: Limits,
): Promise<BookCheck> {
  const c = checks.get(num);
  if (c && now - c.at < CHECK_TTL_MS) return c.res;
  let res: BookCheck;
  try {
    // 1) katalog RDF Project Gutenberga z lustra PGLAF (~18 kB, <1 s) — szybko i także dla książek spoza GITenberga
    //    (pipeline pobiera je z gutenberg.org/PGLAF/XMission, fetch.py od f4e0edf);
    // 2) gdy lustra RDF nie odpowiadają — dawna ścieżka GITenberg (mapa 4 MB + metadata.yaml + HEAD tekstu).
    res =
      (await checkBookRdf(num, fetcher, limits)) ??
      (await checkBookUncached(num, fetcher, now, limits));
  } catch {
    // awaria źródła nie jest zapamiętywana (kolejna próba zapyta ponownie)
    return { ok: false, reason: 'source_unavailable' };
  }
  checks.set(num, { at: now, res });
  if (checks.size > 500) checks.delete(checks.keys().next().value!);
  return res;
}

export const RDF_URLS = [
  'https://gutenberg.pglaf.org/cache/epub/{id}/pg{id}.rdf',
  'https://aleph.pglaf.org/cache/epub/{id}/pg{id}.rdf',
];

const xmlText = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

/** Pola z RDF katalogu Gutenberga: typ, języki, tytuł, pierwszy autor, rozmiar pliku tekstu. */
export function parseRdf(xml: string): {
  type: string;
  languages: string[];
  title: string;
  author: string;
  bytes: number | null;
  subjects: string[];
} {
  const type = /<dcterms:type>[\s\S]*?<rdf:value>([^<]*)<\/rdf:value>/.exec(xml)?.[1] ?? '';
  const languages: string[] = [];
  for (const m of xml.matchAll(/<dcterms:language>[\s\S]*?<rdf:value[^>]*>([^<]*)<\/rdf:value>/g))
    languages.push(m[1]!.trim().toLowerCase());
  const title = xmlText(/<dcterms:title>([\s\S]*?)<\/dcterms:title>/.exec(xml)?.[1] ?? '');
  const author = xmlText(/<pgterms:name>([\s\S]*?)<\/pgterms:name>/.exec(xml)?.[1] ?? '');
  // tematy (LCSH) i półki Gutenberga — do filtra treści nieodpowiednich
  const subjects: string[] = [];
  for (const m of xml.matchAll(/<dcterms:subject>[\s\S]*?<rdf:value>([^<]*)<\/rdf:value>/g))
    subjects.push(xmlText(m[1]!));
  for (const m of xml.matchAll(/<pgterms:bookshelf>[\s\S]*?<rdf:value>([^<]*)<\/rdf:value>/g))
    subjects.push(xmlText(m[1]!));
  // plik tekstu: preferowany .txt.utf-8 (ten pobiera pipeline jako pg<ID>.txt), potem <ID>-0.txt / <ID>.txt
  let bytes: number | null = null;
  let best = 99;
  for (const m of xml.matchAll(
    /<pgterms:file rdf:about="([^"]+)">[\s\S]*?<dcterms:extent[^>]*>(\d+)<\/dcterms:extent>/g,
  )) {
    const url = m[1]!;
    const rank = /\.txt\.utf-8$/.test(url)
      ? 0
      : /\/\d+-0\.txt$/.test(url)
        ? 1
        : /\/\d+\.txt$/.test(url)
          ? 2
          : 99;
    if (rank < best) {
      best = rank;
      bytes = Number(m[2]);
    }
  }
  return { type, languages, title, author, bytes, subjects };
}

/** Walidacja z RDF; null = lustra RDF nie odpowiadają (wtedy ścieżka GITenberg). */
async function checkBookRdf(
  num: string,
  fetcher: Fetcher,
  limits: Limits,
): Promise<BookCheck | null> {
  for (const tpl of RDF_URLS) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 4000);
    let r: Response;
    try {
      r = await fetcher(tpl.replace(/\{id\}/g, num), {
        headers: UA,
        signal: ctl.signal,
        ...cacheOpts(86_400),
      });
      if (r.status === 404) return { ok: false, reason: 'not_found' };
      if (!r.ok) continue;
      const x = parseRdf(await r.text());
      if (!x.type && !x.languages.length && !x.title) continue; // strona błędu zamiast RDF
      const info: BookInfo = {
        num,
        repo: '',
        title: x.title,
        author: x.author,
        language: x.languages.join(','),
        bytes: x.bytes,
      };
      if (isBlockedSubjects([...x.subjects, x.title]))
        return { ok: false, reason: 'not_allowed', info };
      if (x.type && x.type !== 'Text') return { ok: false, reason: 'no_text', info };
      if (!x.languages.includes('en')) return { ok: false, reason: 'not_english', info };
      // bez tematów i półek nie da się ocenić treści (nowe pozycje przed katalogowaniem) — fail-closed
      if (!x.subjects.length) return { ok: false, reason: 'unclassified', info };
      if (x.bytes === null) return { ok: false, reason: 'no_text', info };
      if (x.bytes < limits.minBytes) return { ok: false, reason: 'too_small', info };
      if (x.bytes > limits.maxBytes) return { ok: false, reason: 'too_large', info };
      return { ok: true, info };
    } catch {
      continue;
    } finally {
      clearTimeout(t);
    }
  }
  return null;
}

export const gutendexBookUrl = (num: string) => `${GUTENDEX_URL}${num}/`;

interface GutendexBook {
  title: string;
  author: string;
  languages: string[];
  mediaType: string;
  subjects: string[];
}

/** Metadane pojedynczej książki z Gutendex (aktualny katalog PG); 'not_found' = 404, null = brak odpowiedzi. */
async function gutendexBook(
  num: string,
  fetcher: Fetcher,
  timeoutMs = 6000,
): Promise<GutendexBook | 'not_found' | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetcher(gutendexBookUrl(num), {
      headers: { ...UA, accept: 'application/json' },
      signal: ctl.signal,
      ...cacheOpts(86_400),
    });
    if (r.status === 404) return 'not_found';
    if (!r.ok) return null;
    const j = (await r.json()) as {
      id?: number;
      title?: string;
      authors?: { name: string }[];
      languages?: string[];
      media_type?: string;
      subjects?: unknown;
      bookshelves?: unknown;
    };
    if (String(j.id) !== num || !Array.isArray(j.subjects) || !Array.isArray(j.bookshelves))
      return null; // nie ta odpowiedź / brak pól do oceny treści — traktujemy jak brak źródła
    return {
      title: String(j.title ?? ''),
      author: (j.authors ?? []).map((a) => a.name).join('; '),
      languages: (j.languages ?? []).map((l) => String(l).toLowerCase()),
      mediaType: String(j.media_type ?? 'Text'),
      subjects: [...j.subjects, ...j.bookshelves].map((x) => String(x)),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Ścieżka zapasowa (lustra RDF nie odpowiadają): dostępność i rozmiar z GITenberga, ocena treści z Gutendex
 * (+ metadata.yaml GITenberga). Brak metadanych do oceny treści = wyjątek -> source_unavailable (fail-closed).
 */
async function checkBookUncached(
  num: string,
  fetcher: Fetcher,
  now: number,
  limits: Limits,
): Promise<BookCheck> {
  const gx = await gutendexBook(num, fetcher);
  if (gx === 'not_found') return { ok: false, reason: 'not_found' };
  if (gx === null) throw new Error('content_metadata_unavailable');
  const repo = await repoOf(num, fetcher, now);
  const info: BookInfo = {
    num,
    repo: repo ?? '',
    title: gx.title,
    author: gx.author,
    language: gx.languages.join(','),
    bytes: null,
  };
  if (isBlockedSubjects([...gx.subjects, gx.title]))
    return { ok: false, reason: 'not_allowed', info };
  if (!repo) return { ok: false, reason: 'not_in_gitenberg', info };
  const meta = await fetcher(RAW_URL.replace('{repo}', repo).replace('{file}', 'metadata.yaml'), {
    headers: UA,
  });
  if (!meta.ok && meta.status !== 404) throw new Error(`meta_http_${meta.status}`);
  const md = meta.ok
    ? parseMetadata(await meta.text())
    : { title: '', language: '', author: '', subjects: [] as string[] };
  if (isBlockedSubjects(md.subjects)) return { ok: false, reason: 'not_allowed', info };
  info.title ||= md.title || repo.replace(/_\d+$/, '').replace(/-/g, ' ');
  info.author ||= md.author;
  if (gx.mediaType !== 'Text') return { ok: false, reason: 'no_text', info };
  if (!gx.languages.includes('en') || (md.language && md.language !== 'en'))
    return { ok: false, reason: 'not_english', info };
  if (!gx.subjects.length && !md.subjects.length)
    return { ok: false, reason: 'unclassified', info };
  for (const f of FILE_LADDER) {
    const url = RAW_URL.replace('{repo}', repo).replace('{file}', f.replace('{id}', num));
    const h = await fetcher(url, { method: 'HEAD', headers: UA });
    if (h.status === 404) continue;
    if (!h.ok) throw new Error(`text_http_${h.status}`);
    const len = Number(h.headers.get('content-length'));
    info.bytes = Number.isFinite(len) && len > 0 ? len : null;
    if (info.bytes !== null && info.bytes < limits.minBytes)
      return { ok: false, reason: 'too_small', info };
    if (info.bytes !== null && info.bytes > limits.maxBytes)
      return { ok: false, reason: 'too_large', info };
    // brak metadanych języka: dopuszczamy (pipeline i tak zatrzyma się na tekście nieangielskim przy segmentacji)
    return { ok: true, info };
  }
  return { ok: false, reason: 'no_text', info };
}

export interface SearchHit {
  num: string;
  title: string;
  author: string;
  /** kod języka (en); null = źródło nie podało */
  language: string | null;
  /** liczba pobrań z gutenberg.org (Gutendex); null w trybie zapasowym */
  downloads: number | null;
  /** czy pipeline może pobrać tekst (książka jest w lustrze GITenberg); false = book_add ją odrzuci */
  available: boolean;
}

export interface SearchResult {
  source: 'gutendex' | 'gitenberg';
  hits: SearchHit[];
}

function words(s: string): string[] {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !['the', 'and', 'of', 'an'].includes(w));
}

const repoTitle = (repo: string) => repo.replace(/_\d+$/, '').replace(/-+/g, ' ').trim();

async function gutendex(q: string, fetcher: Fetcher, timeoutMs: number, max: number) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetcher(`${GUTENDEX_URL}?languages=en&search=${encodeURIComponent(q)}`, {
      headers: { ...UA, accept: 'application/json' },
      signal: ctl.signal,
      ...cacheOpts(86_400),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as {
      results?: {
        id: number;
        title: string;
        authors?: { name: string }[];
        languages?: string[];
        download_count?: number;
        media_type?: string;
        subjects?: string[];
        bookshelves?: string[];
      }[];
    };
    if (!Array.isArray(j.results)) return null;
    return (
      j.results
        .filter(
          (b) => (b.media_type ?? 'Text') === 'Text' && (b.languages ?? ['en']).includes('en'),
        )
        // filtr treści także w wynikach wyszukiwania (book_add i tak odrzuci, ale nie pokazujemy takich tytułów)
        .filter(
          (b) =>
            !isBlockedSubjects([
              ...(b.subjects ?? []),
              ...(b.bookshelves ?? []),
              String(b.title ?? ''),
            ]),
        )
        .slice(0, max)
    );
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Wyszukiwanie po tytule/autorze (tylko angielskie teksty).
 * 1) Gutendex (tytuł + autor, język, pobrania) z limitem czasu — w grudniu 2026 odpowiadał nawet ~70 s, a
 *    gutenberg.org bywał w przerwie (503), więc
 * 2) zapas: tytuły z mapy GITenberg (indexOf po surowym tekście) + metadata.yaml najlepszych trafień
 *    (autor, język; nieangielskie odrzucone). Autor jest szukany tylko w Gutendex (mapa ma same tytuły).
 */
export async function searchBooks(
  query: string,
  fetcher: Fetcher,
  now: number,
  timeoutMs = 6000,
  max = 20,
): Promise<SearchResult> {
  const q = query.trim().slice(0, 120);
  const gx = await gutendex(q, fetcher, timeoutMs, max);
  if (gx) {
    return {
      source: 'gutendex',
      hits: gx.map((b) => ({
        num: String(b.id),
        title: String(b.title ?? ''),
        author: (b.authors ?? []).map((a) => a.name).join('; '),
        language: 'en',
        downloads: typeof b.download_count === 'number' ? b.download_count : null,
        // od f4e0edf pipeline pobiera też spoza GITenberga (gutenberg.org/PGLAF/XMission)
        available: true,
      })),
    };
  }
  const idx = await repoIndex(fetcher, now).catch(() => null);
  if (!idx) throw new Error('no_source');
  const ws = words(q);
  if (!ws.length) return { source: 'gitenberg', hits: [] };
  if (idx.lower === null) idx.lower = idx.text.toLowerCase();
  const lower = idx.lower;
  // najdłuższe słowo jako kotwica natywnego indexOf, reszta sprawdzana tylko w trafionych wierszach
  const anchor = [...ws].sort((a, b) => b.length - a.length)[0]!;
  const found: { num: string; repo: string }[] = [];
  let pos = 0;
  while (found.length < max * 3) {
    const i = lower.indexOf(anchor, pos);
    if (i < 0) break;
    const ls = lower.lastIndexOf('\n', i) + 1;
    let le = lower.indexOf('\n', i);
    if (le < 0) le = lower.length;
    pos = le;
    const line = idx.text.slice(ls, le);
    const tab = line.indexOf('\t');
    if (tab < 1 || i - ls <= tab) continue; // kotwica w numerze, nie w tytule
    const repo = line.slice(tab + 1).trim();
    const tw = words(repoTitle(repo));
    if (ws.every((w) => tw.some((x) => x.startsWith(w))))
      found.push({ num: line.slice(0, tab).trim(), repo });
  }
  // krótsze tytuły = zwykle dokładniejsze trafienie; potem niższy numer (klasyka)
  found.sort((a, b) => a.repo.length - b.repo.length || Number(a.num) - Number(b.num));
  const top = found.slice(0, Math.min(max, 10));
  const metas = await Promise.all(
    top.map(async (f) => {
      try {
        const r = await fetcher(
          RAW_URL.replace('{repo}', f.repo).replace('{file}', 'metadata.yaml'),
          {
            headers: UA,
            ...cacheOpts(604_800),
          },
        );
        return r.ok ? parseMetadata(await r.text()) : null;
      } catch {
        return null;
      }
    }),
  );
  const hits: SearchHit[] = [];
  top.forEach((f, i) => {
    const m = metas[i];
    if (m?.language && m.language !== 'en') return;
    if (m && isBlockedSubjects([...m.subjects, m.title])) return;
    hits.push({
      num: f.num,
      title: m?.title || repoTitle(f.repo),
      author: m?.author ?? '',
      language: m?.language || null,
      downloads: null,
      available: true,
    });
  });
  return { source: 'gitenberg', hits };
}
