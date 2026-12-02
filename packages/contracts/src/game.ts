/**
 * Interfejs gry — wzorowany na obiekcie `GAMES[n]` z mockupu utrwalanie.html:
 *   { title, lead, make?(), init(it, S), render(S, it), act(S, a, d, it), verdictText?(S), renderEmpty?(it), stale?(S) }
 * oraz na wspólnym silniku zadań (`newTask`, `finish`, `ev`, `render`), który w mockupie był zestawem
 * zmiennych globalnych — tutaj jest jawnie przekazywany jako `GameHost`.
 *
 * Jedyne różnice względem mockupu (patrz README, „Rozbieżności”):
 *  1. `act` dostaje `host` jako 5. argument (zamiast globalnych `finish/ev/render/newTask`);
 *  2. `subjects(it)` — hasła, które zadanie ocenia (potrzebne do zdarzenia `rating`; w mockupie ocena
 *     nie była nigdzie zapisywana).
 * `render` zwraca HTML jako tekst (tak jak w mockupie); wartości wstawiane do HTML muszą być escapowane.
 */
import type { GradeValue, GameNumberValue } from './common.ts';
import type { EntryKind } from './ids.ts';

/** Nazwy gier w kolejności zakładek 1..6 (mockup: Luka, Rozsypanka, Definicja, Podstawienie, Krzyżówka, Pary). */
export const GAME_KEYS = [
  'gap',
  'scramble',
  'definition',
  'substitution',
  'crossword',
  'pairs',
] as const;
export type GameKey = (typeof GAME_KEYS)[number];

export interface GameMeta {
  readonly number: GameNumberValue;
  readonly key: GameKey;
  /** Dokładnie jak `GAMES[n].title` w mockupie. */
  readonly title: string;
  /** Dokładnie jak `GAMES[n].lead` w mockupie. */
  readonly lead: string;
  /** Oceny, które gra może wystawić (z logiki `finish(...)` w mockupie). */
  readonly grades: readonly GradeValue[];
  /** Skąd bierze zadania. */
  readonly source: 'book-package' | 'collection';
  /** Klucz w `book.games` (gry 1–4) albo `null` (gry generowane z kolekcji). */
  readonly packageKey: 'gap' | 'scramble' | 'definition' | 'substitution' | null;
}

export const GAME_META: readonly GameMeta[] = [
  {
    number: 1,
    key: 'gap',
    title: 'Luka',
    lead: 'Wybierz słowo, które pasuje w lukę.',
    grades: ['Good', 'Hard', 'Again'],
    source: 'book-package',
    packageKey: 'gap',
  },
  {
    number: 2,
    key: 'scramble',
    title: 'Rozsypanka',
    lead: 'Ułóż angielskie zdanie z rozsypanych wyrazów.',
    // Mockup: poprawnie ułożone zdanie = Hard (nigdy Good), poddanie się = Again.
    grades: ['Hard', 'Again'],
    source: 'book-package',
    packageKey: 'scramble',
  },
  {
    number: 3,
    key: 'definition',
    title: 'Definicja',
    lead: 'Które słowo pasuje do angielskiej definicji?',
    grades: ['Good', 'Again'],
    source: 'book-package',
    packageKey: 'definition',
  },
  {
    number: 4,
    key: 'substitution',
    title: 'Podstawienie',
    lead: 'Jedno słowo w zdaniu podmieniono na niepasujące. Wskaż je.',
    grades: ['Good', 'Again'],
    source: 'book-package',
    packageKey: 'substitution',
  },
  {
    number: 5,
    key: 'crossword',
    title: 'Krzyżówka',
    lead: 'Wybierz hasło (z listy albo kratkę), potem dotknij angielskiego słowa z banku. Polską podpowiedź odsłonisz przyciskiem.',
    grades: ['Good', 'Hard', 'Again'],
    source: 'collection',
    packageKey: null,
  },
  {
    number: 6,
    key: 'pairs',
    title: 'Pary',
    lead: 'Połącz polskie słowa z angielskimi: dotknij słowa po jednej stronie, potem po drugiej.',
    grades: ['Good', 'Hard', 'Again'],
    source: 'collection',
    packageKey: null,
  },
];

// ---------------------------------------------------------------------------------------------
// Silnik zadań
// ---------------------------------------------------------------------------------------------

export type TaskPhase = 'play' | 'verdict';

/** Wspólna część stanu zadania (mockup: obiekt `S` tworzony w `newTask`). Gra dokłada własne pola. */
export interface TaskStateBase {
  g: GameNumberValue;
  /** Indeks w puli; -1 dla zadań generowanych (`make`). */
  idx: number;
  /** Zadanie wygenerowane przez `make()`; `null` dla zadań z puli. */
  it: unknown;
  phase: TaskPhase;
  grade: GradeValue | null;
  base: GradeValue | null;
  solved: boolean;
  /** Licznik auto-przejścia 3-2-1; `null` gdy nie biegnie. */
  cdleft: number | null;
  msg: { t: 'warn' | 'err' | 'info'; h: string } | null;
  /** Wewnętrzny dziennik zadania (np. „podpowiedź po polsku”, „tłumaczenie przed werdyktem”). */
  events: string[];
}

export type GameState<Extra extends object = Record<string, unknown>> = TaskStateBase & Extra;

/** Ton werdyktu: `[ton, tytuł, podtytuł]` (mockup: `verdictText(S)` / `verdictInfo(S)`). */
export type VerdictText = readonly ['ok' | 'warn' | 'bad', string, string];

/** Zadanie „pusty stan” (gra 6, gdy w kolekcji jest za mało słów). */
export interface EmptyTask {
  empty: true;
  n: number;
  total: number;
}

/** Wskazanie hasła, które ocenia zadanie (do zdarzeń `rating`). */
export interface SubjectRef {
  readonly lemma: string;
  /** Rodzaj wpisu → `lemmaKey(kind, lemma)` (D1: tożsamość = sam lemat, bez części mowy). */
  readonly kind: EntryKind;
}

/** Silnik zadań udostępniany grze (w mockupie: globalne `finish`, `ev`, `render`, `newTask`). */
export interface GameHost {
  /** Werdykt: `grade` = Good/Hard/Again do harmonogramu, `solved` = rozwiązane poprawnie. */
  finish(S: TaskStateBase, grade: GradeValue, solved: boolean): void;
  /** Dopisuje do wewnętrznego dziennika zadania (niewidoczny dla użytkownika). */
  ev(S: TaskStateBase, message: string): void;
  render(scrollTop?: boolean): void;
  newTask(game: GameNumberValue): void;
}

/** Atrybuty `data-*` klikniętego elementu (mockup: `b.dataset`). */
export type ActionData = Readonly<Record<string, string | undefined>>;

export interface GameDefinition<
  Item extends object,
  Extra extends object = Record<string, unknown>,
> {
  readonly number: GameNumberValue;
  readonly title: string;
  readonly lead: string;
  /** Zadanie generowane z kolekcji (gry 5 i 6); `null` = użyj puli stałej. */
  make?(): Item | EmptyTask | null;
  /** Stan początkowy zadania (pola dokładane do `TaskStateBase`). */
  init(item: Item, S: TaskStateBase): Extra;
  /** HTML zadania (bez nagłówka, leadu i werdyktu — te dokłada silnik). */
  render(S: GameState<Extra>, item: Item): string;
  /** Obsługa kliknięcia: `a` = `data-act`, `d` = `dataset`. */
  act(S: GameState<Extra>, a: string, d: ActionData, item: Item, host: GameHost): void;
  /** Własny tekst werdyktu albo `null` (wtedy działa `defaultVerdictTone`). */
  verdictText?(S: GameState<Extra>): VerdictText | null;
  renderEmpty?(item: EmptyTask): string;
  /** Czy zadanie w toku jest nieaktualne (np. kolekcja zmieniła się w innej karcie). */
  stale?(S: GameState<Extra>): boolean;
  /** Hasła ocenianej kartą — patrz uwaga 2 w nagłówku pliku. */
  subjects(item: Item): readonly SubjectRef[];
}

/**
 * Domyślny ton werdyktu z mockupu (`verdictInfo`), gdy gra nie ma własnego `verdictText`:
 * Good → ok; Hard → warn „Prawie”; rozwiązane mimo pomyłek → warn „Udało się”; inaczej bad.
 */
export function defaultVerdictTone(grade: GradeValue, solved: boolean): 'ok' | 'warn' | 'bad' {
  if (grade === 'Good') return 'ok';
  if (grade === 'Hard') return 'warn';
  return solved ? 'warn' : 'bad';
}

// ---------------------------------------------------------------------------------------------
// Zadania generowane w czasie działania z kolekcji (gry 5 i 6)
// ---------------------------------------------------------------------------------------------

export interface CrosswordEntry {
  /** Numer hasła w kratce startowej (numeracja standardowa, wiersze od góry). */
  n: number;
  /** `A` = poziomo, `D` = pionowo (mockup: „poziomo”/„pionowo”). */
  d: 'A' | 'D';
  r: number;
  c: number;
  en: string;
  pl: string;
  ctx: string;
  word?: string;
  book?: string;
  /** Numer rozdziału źródłowego (tylko w puli stałej z mockupu). */
  ch?: number;
}

export interface CrosswordTask {
  rows: number;
  cols: number;
  e: CrosswordEntry[];
  /** Słowa-zmyłki w banku (mockup: `dis`). */
  dis: string[];
  fromCollection?: boolean;
}

export interface PairItem {
  en: string;
  pl: string;
  ctx: string;
  key: string;
  word: string;
  book: string;
}
export interface PairsTask {
  p: PairItem[];
}
