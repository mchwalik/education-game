/**
 * Czytanie danych z zamrożonego mockupu (docs/mockup/*.html) — tylko do generowania fixtures
 * i testów pokrycia. Pliki mockupu są lokalne i zaufane (to nasz własny zamrożony kod).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { MOCKUP_DIR } from './lib.ts';

const read = (name: string) => readFileSync(join(MOCKUP_DIR, name), 'utf8');

/** Wycina zbalansowany literał `{…}` albo `[…]` zaczynający się za `marker` (świadomie tekstów w cudzysłowach). */
export function extractLiteral(src: string, marker: string): string {
  const at = src.indexOf(marker);
  if (at < 0) throw new Error(`brak markera: ${marker}`);
  let i = at + marker.length;
  while (/\s/.test(src[i] ?? '')) i++;
  const open = src[i];
  const close = open === '{' ? '}' : open === '[' ? ']' : null;
  if (!close) throw new Error(`po markerze ${marker} nie ma { ani [`);
  let depth = 0;
  let quote: string | null = null;
  const start = i;
  for (; i < src.length; i++) {
    const ch = src[i] as string;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`niezamknięty literał po ${marker}`);
}

/** Literał JS (np. `G3`) → wartość; wykonywany w odizolowanym kontekście bez dostępu do globali. */
export function evalLiteral<T = unknown>(literal: string): T {
  return vm.runInNewContext(`(${literal})`, Object.create(null), { timeout: 2000 }) as T;
}

export interface MockupToken {
  t: string;
  sep: string;
  k: string;
  lem: string;
  pl: string;
  upos: string;
  f: boolean;
  blk: string | null;
  cls: string | null;
  pos: string | null;
  n: number;
  prt: [number, number, string, string] | null;
  pn?: boolean;
  ph?: number;
  gl?: string;
  ctx?: string;
  po?: boolean;
}
export interface MockupSentence {
  id: string;
  w: number;
  p: number;
  toks: MockupToken[];
  pl: string;
  raw: string;
}
export interface MockupPhrase {
  si: number;
  a: number;
  b: number;
  key: string;
  label: string;
  gl: string;
  ctx: string;
}
export interface MockupReading {
  book: string;
  sents: MockupSentence[];
  phrases: MockupPhrase[];
}

export function loadReading(): MockupReading {
  return evalLiteral<MockupReading>(extractLiteral(read('czytanie.html'), 'const DATA ='));
}

export interface MockupGames {
  MAT: { g5: Record<string, unknown>[]; g6: Record<string, unknown>[] };
  G3: Record<string, unknown>[];
  G4: Record<string, unknown>[];
  G4PL: Record<string, { orig: unknown; sub: unknown; t: Record<string, string> }>;
  DATA: { cw: Record<string, unknown>[]; pr: Record<string, unknown>[] };
  games: { number: number; title: string; lead: string }[];
}

export function loadGames(): MockupGames {
  const src = read('utrwalanie.html');
  const lit = (m: string) => evalLiteral(extractLiteral(src, m));
  const games = [...src.matchAll(/GAMES\[(\d)\] = \{\s*title: '([^']*)',\s*lead: '([^']*)'/g)].map(
    (m) => ({
      number: Number(m[1]),
      title: m[2] as string,
      lead: m[3] as string,
    }),
  );
  return {
    MAT: lit('const MAT =') as MockupGames['MAT'],
    G3: lit('const G3 =') as MockupGames['G3'],
    G4: lit('const G4 =') as MockupGames['G4'],
    G4PL: lit('const G4PL =') as MockupGames['G4PL'],
    DATA: lit('const DATA =') as MockupGames['DATA'],
    games,
  };
}

export interface MockupCollection {
  books: Record<string, string>;
  entries: Record<string, unknown>[];
}
export function loadCollection(): MockupCollection {
  return evalLiteral<MockupCollection>(extractLiteral(read('kolekcja.html'), 'const DATA ='));
}
