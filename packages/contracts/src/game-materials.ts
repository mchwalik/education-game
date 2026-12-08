/**
 * Materiały gier zapisane w paczce książki (`book.games`). Odpowiadają strukturom z mockupu
 * utrwalanie.html: `MAT.g5` (Luka), `G3` (Definicja), `G4` (Podstawienie) oraz `MAT.g6` (Rozsypanka).
 * Krzyżówka (5) i Pary (6) powstają w czasie działania z kolekcji — patrz `game.ts`.
 *
 * Każde zadanie ma:
 *  - `validated` — czy przeszło wszystkie walidatory (tylko `true` trafia do puli zadań);
 *  - `validator` — nazwa i wersja walidatora w postaci `nazwa@wersja` (np. `leak-check@1`);
 *  - zdanie źródłowe przez `sentence_id` (angielski tekst i tłumaczenie bierze się ze zdania —
 *    w mockupie pola `en`, `pl`, `ch` były zduplikowane w każdym zadaniu).
 */
import {
  Type,
  dict,
  int,
  nullable,
  obj,
  opt,
  strEnum,
  LemmaPos,
  NonEmptyString,
  SentenceId,
  type Static,
} from './common.ts';

export const VALIDATOR_PATTERN = '^[a-z][a-z0-9-]*@[0-9]+$';
const Validator = Type.String({
  pattern: VALIDATOR_PATTERN,
  description: 'Walidator w postaci `nazwa@wersja`.',
});

/** Skąd pochodzi dystraktor (mockup: `cur`/`prev`/`ngsl` w Luce, „bieżący rozdział” w Definicji). */
export const DISTRACTOR_SOURCE_VALUES = [
  'current_chapter',
  'previous_chapters',
  'general_list',
] as const;
export const DistractorSource = strEnum(DISTRACTOR_SOURCE_VALUES, {
  description:
    '`current_chapter` = bieżący rozdział (mockup: cur / „bieżący rozdział”), ' +
    '`previous_chapters` = wcześniejsze rozdziały (prev), ' +
    '`general_list` = ogólna lista częstych słów NGSL (ngsl).',
});

const validation = {
  validated: Type.Boolean({
    description: 'Przeszło walidatory; tylko `true` wchodzi do losowania.',
  }),
  validator: Validator,
};

// ---- Gra 1: Luka (MAT.g5) ----------------------------------------------------------------
export const GapOption = obj({ w: NonEmptyString, src: DistractorSource });
export const GapItem = obj({
  sentence_id: SentenceId,
  token_index: int({ minimum: 0, description: 'Indeks tokenu z odpowiedzią w `sentence.tokens`.' }),
  lemma: NonEmptyString,
  pos: LemmaPos,
  answer: NonEmptyString,
  gloss: Type.String({
    description: 'Polskie znaczenie odpowiedzi w tym zdaniu (mockup: `gloss`).',
  }),
  pre: Type.String({ description: 'Tekst zdania przed luką (mockup: `pre`).' }),
  post: Type.String({ description: 'Tekst zdania po luce (mockup: `post`).' }),
  opts: Type.Array(GapOption, { minItems: 2 }),
  ...validation,
});

// ---- Gra 2: Rozsypanka (MAT.g6) ----------------------------------------------------------
export const ScrambleItem = obj({ sentence_id: SentenceId, ...validation });

// ---- Gra 3: Definicja (G3) ---------------------------------------------------------------
export const LEAK_TYPE_VALUES = ['exact', 'inflectional', 'derivational'] as const;
export const LeakType = strEnum(LEAK_TYPE_VALUES, {
  description: 'Mockup: „forma dokładna” / „forma fleksyjna” / „forma derywacyjna”.',
});
export const DefinitionLeak = obj({
  type: LeakType,
  word: NonEmptyString,
  by: Type.String({ description: 'Jak wykryto wyciek (mockup: `by`).' }),
});
export const DefinitionItem = obj({
  sentence_id: SentenceId,
  lemma: NonEmptyString,
  pos: LemmaPos,
  def: Type.String({ minLength: 1, description: 'Angielska definicja bez słowa i jego form.' }),
  dist: Type.Array(obj({ w: NonEmptyString, src: DistractorSource }), { minItems: 3, maxItems: 3 }),
  gloss: Type.String({ description: 'Polskie znaczenie hasła.' }),
  leak: nullable(DefinitionLeak),
  ...validation,
});

// ---- Gra 4: Podstawienie (G4 + G4PL) -----------------------------------------------------
export const GlossedLemma = obj({ lemma: NonEmptyString, gl: Type.String() });
export const SubstitutionItem = obj({
  sentence_id: SentenceId,
  token_index: int({ minimum: 0, description: 'Indeks tokenu podmienianego w `sentence.tokens`.' }),
  lemma: NonEmptyString,
  pos: LemmaPos,
  orig: NonEmptyString,
  sub: NonEmptyString,
  bad: Type.Boolean({
    description: 'Po podstawieniu zdanie jest nadal poprawne — zadanie nie ma dobrej odpowiedzi.',
  }),
  field: Type.String({
    description: 'Pole znaczeniowe, np. „uderzanie: strike · hit · knock · beat”.',
  }),
  why: Type.String({ description: 'Wyjaśnienie po polsku, czemu podstawienie nie pasuje.' }),
  gloss: obj({ orig: GlossedLemma, sub: GlossedLemma }),
  token_gloss: opt(
    dict(Type.String(), {
      description:
        'Polskie znaczenia słów zdania (mockup: G4PL[..].t), klucz = forma małymi literami.',
    }),
  ),
  ...validation,
});

// ---- Zdania „z codziennego języka” (games.daily, od 07.12.2026) ------------------------------------
/**
 * Proste zdania z codziennego języka (nie z książki), generowane przez model przy przygotowaniu batcha (zadanie „daily”):
 * jedno zdanie na słowo docelowe ze słownika batcha. Służą grom Luka, Podstawienie i Rozsypanka. W pliku batcha cała lista
 * leży w `games.daily` PIERWSZEGO fragmentu rozdziału (aplikacja skleja tablice gier fragmentów); starsze paczki jej nie mają.
 * Zdanie NIE istnieje w `sentences` paczki (nie ma `sentence_id`), więc elementy niosą własne `en`, `pl` i `toks`.
 */
export const DailyTarget = obj({
  i: int({ minimum: 0, description: 'Indeks słowa docelowego w `toks`.' }),
  form: NonEmptyString,
  lemma: NonEmptyString,
  pos: LemmaPos,
  gl: Type.String({ description: 'Polskie znaczenie lematu (glosa ze słownika batcha).' }),
});
export const DailyGap = obj({
  pre: Type.String({ description: 'Tekst przed luką, bez spacji brzegowych.' }),
  answer: NonEmptyString,
  post: Type.String({
    description: 'Tekst po luce, bez spacji brzegowych (z interpunkcją końcową).',
  }),
  gloss: Type.String(),
  opts: Type.Array(NonEmptyString, {
    minItems: 4,
    maxItems: 4,
    description: 'Odpowiedź + 3 dystraktory, różne.',
  }),
});
export const DailySub = obj({
  orig: NonEmptyString,
  sub: NonEmptyString,
  why: Type.String(),
  field: Type.String(),
  gl_orig: Type.String(),
  gl_sub: Type.String(),
});
export const DailyItem = obj({
  id: Type.String({
    pattern: '^d[0-9]+-b[0-9]{3}-[0-9]{2,}$',
    description: 'Np. d45-b003-07; unikalne w książce.',
  }),
  en: NonEmptyString,
  pl: NonEmptyString,
  toks: Type.Array(
    Type.Array(Type.Union([NonEmptyString, int({ minimum: 0, maximum: 1 })]), {
      minItems: 2,
      maxItems: 2,
    }),
    {
      minItems: 5,
      maxItems: 12,
      description:
        'Pary [wyraz bez interpunkcji (string), 1 = funkcyjny / 0 = treściowy (liczba)]; kafelki Rozsypanki. Kształt pary pilnuje pipeline.',
    },
  ),
  gls: opt(
    Type.Array(Type.String({ maxLength: 60 }), {
      minItems: 5,
      maxItems: 12,
      description:
        'Opcjonalnie: polskie znaczenie KAŻDEGO wyrazu zdania w danym kontekście (krótko), ta sama długość i kolejność co `toks`; puste = brak glosy.',
    }),
  ),
  target: DailyTarget,
  gap: DailyGap,
  sub: nullable(DailySub),
});

export const Games = obj({
  gap: opt(Type.Array(GapItem)),
  scramble: opt(Type.Array(ScrambleItem)),
  definition: opt(Type.Array(DefinitionItem)),
  substitution: opt(Type.Array(SubstitutionItem)),
  daily: opt(Type.Array(DailyItem)),
});

export type GapItemT = Static<typeof GapItem>;
export type ScrambleItemT = Static<typeof ScrambleItem>;
export type DefinitionItemT = Static<typeof DefinitionItem>;
export type SubstitutionItemT = Static<typeof SubstitutionItem>;
export type DailyItemT = Static<typeof DailyItem>;
export type GamesT = Static<typeof Games>;
