/**
 * Krzyżówka — stała pula zapasowa (decyzja D4). Mockup utrwalanie.html: Krzyżówka powstaje z kolekcji, gdy ta
 * ma ≥ 5 słów 3–7 liter z tłumaczeniem; w przeciwnym razie (np. pusta kolekcja nowego użytkownika) losuje
 * zadanie ze stałej puli `DATA.cw`. Pula jest materiałem w kontraktach (`data/crossword-fallback.json`),
 * przeniesionym z mockupu dosłownie (generuje ją `npm run generate`), a nie częścią paczki książki.
 */
import { Type, int, obj, opt, strEnum, NonEmptyString, type Static } from './common.ts';

export const CROSSWORD_FALLBACK_VERSION = '1.0';
/** Próg z mockupu: kolekcja daje Krzyżówkę, gdy ma co najmniej tyle słów 3–7 liter (inaczej pula zapasowa). */
export const CROSSWORD_MIN_COLLECTION_WORDS = 5;
export const CROSSWORD_WORD_LENGTH = { min: 3, max: 7 } as const;

export const CrosswordFallbackEntry = obj({
  n: int({ minimum: 1, description: 'Numer hasła w kratce startowej.' }),
  d: strEnum(['A', 'D'] as const, { description: 'A = poziomo, D = pionowo.' }),
  r: int({ minimum: 0, description: 'Wiersz pierwszej litery (od 0).' }),
  c: int({ minimum: 0, description: 'Kolumna pierwszej litery (od 0).' }),
  en: Type.String({ pattern: '^[a-z]+$', description: 'Angielskie słowo (małe litery).' }),
  pl: NonEmptyString,
  ctx: Type.String({ minLength: 1, description: 'Zdanie kontekstowe z lektury.' }),
  ch: int({ minimum: 1, description: 'Numer rozdziału źródłowego (mockup: `ch`).' }),
});

export const CrosswordFallbackTask = obj({
  rows: int({ minimum: 1 }),
  cols: int({ minimum: 1 }),
  e: Type.Array(CrosswordFallbackEntry, { minItems: 2 }),
  dis: Type.Array(Type.String({ pattern: '^[a-z]+$' }), {
    description: 'Słowa-zmyłki w banku obok haseł.',
  }),
  x: opt(
    int({
      minimum: 0,
      description:
        'Pole `x` z mockupu przeniesione dosłownie; mockup go nie odczytuje (znaczenie nieustalone).',
    }),
  ),
});

export const CrosswordFallback = obj(
  {
    schema_version: Type.Literal(CROSSWORD_FALLBACK_VERSION),
    source: Type.String({ description: 'Skąd przeniesiono (mockup: utrwalanie.html, `DATA.cw`).' }),
    tasks: Type.Array(CrosswordFallbackTask, { minItems: 1 }),
  },
  {
    title: 'CrosswordFallback',
    description:
      'Stała pula zapasowa Krzyżówki, gdy kolekcja ma < 5 słów 3–7 liter (D4). Przeniesiona dosłownie z `DATA.cw`.',
  },
);

export type CrosswordFallbackTaskT = Static<typeof CrosswordFallbackTask>;
export type CrosswordFallbackT = Static<typeof CrosswordFallback>;

export interface CrosswordIssue {
  code: 'out_of_grid' | 'letter_conflict' | 'duplicate_number' | 'too_few_distractors';
  path: string;
  message: string;
}

/** Kontrola geometrii: słowa mieszczą się w kratce, przecięcia mają te same litery, numery unikalne w kierunku. */
export function checkCrosswordTask(t: CrosswordFallbackTaskT, path = ''): CrosswordIssue[] {
  const out: CrosswordIssue[] = [];
  const cells = new Map<string, string>();
  const seen = new Set<string>();
  t.e.forEach((e, i) => {
    const p = `${path}/e/${i}`;
    const key = `${e.n}${e.d}`;
    if (seen.has(key))
      out.push({ code: 'duplicate_number', path: p, message: `powtórzone hasło ${key}` });
    seen.add(key);
    for (let k = 0; k < e.en.length; k++) {
      const r = e.d === 'A' ? e.r : e.r + k;
      const c = e.d === 'A' ? e.c + k : e.c;
      if (r >= t.rows || c >= t.cols) {
        out.push({
          code: 'out_of_grid',
          path: p,
          message: `litera ${k} poza kratką ${t.rows}×${t.cols}`,
        });
        continue;
      }
      const at = `${r},${c}`;
      const prev = cells.get(at);
      const ch = e.en[k] as string;
      if (prev !== undefined && prev !== ch) {
        out.push({
          code: 'letter_conflict',
          path: p,
          message: `konflikt liter w (${r},${c}): ${prev} ≠ ${ch}`,
        });
      }
      cells.set(at, ch);
    }
  });
  if (t.dis.length < 1) {
    out.push({ code: 'too_few_distractors', path: `${path}/dis`, message: 'brak zmyłek w banku' });
  }
  return out;
}
