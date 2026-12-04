/**
 * Książka = **manifest** (`book-manifest`: metadane + lista rozdziałów ze statusem, sha256 i rozmiarem)
 * + **paczka na rozdział** (`chapter-package`: zdania, frazy, leksykon i materiały gier tego rozdziału).
 * Wynik pipeline'u, wejście aplikacji. Oba dokumenty mają `schema_version` (`2.x`, patrz README).
 *
 * Nazwy pól tokenu pochodzą z mockupu czytanie.html (`t, sep, k, lem, pl, upos, f→func, blk, cls,
 * pos, n, prt, pn, ph, gl, ctx, po`); pełna tabela mapowania jest w README.
 */
import {
  Type,
  dict,
  int,
  lit,
  nullable,
  obj,
  opt,
  strEnum,
  BookId,
  IsoTimestamp,
  LemmaPos,
  NonEmptyString,
  BookSchemaVersion,
  SentenceId,
  Sha256Hex,
  Url,
  type Static,
} from './common.ts';
import { Games } from './game-materials.ts';

/** Wersja zapisywana przez pipeline; MAJOR = `BOOK_SCHEMA_MAJOR` z common.ts. */
export const BOOK_SCHEMA_VERSION = '2.0';

export const UPOS_VALUES = [
  'ADJ',
  'ADP',
  'ADV',
  'AUX',
  'CCONJ',
  'DET',
  'INTJ',
  'NOUN',
  'NUM',
  'PART',
  'PRON',
  'PROPN',
  'PUNCT',
  'SCONJ',
  'SYM',
  'VERB',
  'X',
] as const;
export const Upos = strEnum(UPOS_VALUES, {
  description:
    'Uniwersalna część mowy (UPOS). Mockup trzymał tu mieszankę: „treściowy”, „PRON Prs”, „NUM-DET” — ' +
    'w kontrakcie jest tylko prawdziwy UPOS, a „funkcyjność” niesie osobne pole `func`.',
});

/** Para czasownik frazowy: indeksy tokenów (czasownik, cząstka) + hasło + znaczenie. Mockup: tablica `[a, b, key, gl]`. */
export const PhrasalPair = obj({
  a: int({ minimum: 0, description: 'Indeks tokenu czasownika w zdaniu.' }),
  b: int({ minimum: 0, description: 'Indeks tokenu cząstki w zdaniu (b > a).' }),
  key: NonEmptyString,
  gl: Type.String({ description: 'Polskie znaczenie całego wyrażenia.' }),
});

export const Token = obj({
  t: NonEmptyString,
  sep: strEnum([' ', '--'] as const, {
    description: 'Separator PRZED tokenem: spacja albo `--` (bez spacji).',
  }),
  k: Type.String({ description: 'Forma znormalizowana (małe litery, bez interpunkcji).' }),
  lem: Type.String({ description: 'Lemat.' }),
  upos: Upos,
  func: Type.Boolean({
    description:
      'Wyraz funkcyjny (nie wchodzi do kolekcji). Pole niezależne od `upos` — mockup oznacza tak też np. „as”, „at”.',
  }),
  pn: opt(Type.Boolean({ description: 'Nazwa własna (bez zapisu do kolekcji). Brak = false.' })),
  dep: opt(
    Type.String({ description: 'Relacja zależnościowa; `prt` = cząstka czasownika frazowego.' }),
  ),
  ph: opt(nullable(int({ minimum: 0, description: 'Indeks w `phrases[]` albo null.' }))),
  pl: opt(
    Type.String({ description: 'Polskie tłumaczenie tokenu w tym zdaniu (może być puste).' }),
  ),
  gl: opt(Type.String({ description: 'Znaczenie słownikowe (PL).' })),
  ctx: opt(Type.String({ description: 'Znaczenie w tym zdaniu (PL).' })),
  pos: opt(
    nullable(
      Type.String({ description: 'Polska etykieta części mowy do dymka, np. „rzeczownik”.' }),
    ),
  ),
  blk: opt(
    nullable(
      Type.String({ description: 'Polska nazwa klasy wyrazu funkcyjnego (powód odmowy zapisu).' }),
    ),
  ),
  cls: opt(
    nullable(
      Type.String({
        description: 'PRZESTARZAŁE (zgodność z mockupem): zapasowa nazwa klasy, gdy brak `blk`.',
      }),
    ),
  ),
  n: opt(
    int({
      minimum: 0,
      description:
        'Liczba wystąpień formy **w tym rozdziale** (paczka rozdziału nie zna reszty lektury).',
    }),
  ),
  prt: opt(nullable(PhrasalPair)),
  po: opt(
    Type.Boolean({
      description:
        '„Phrase only”: słowo występuje w tym rozdziale tylko we frazie — samodzielnie się go nie zapisuje.',
    }),
  ),
});

export const Sentence = obj({
  sentence_id: SentenceId,
  chapter: int({ minimum: 1 }),
  para: int({ minimum: 0, description: 'Numer akapitu w rozdziale, od 0 (mockup: `p`).' }),
  text: Type.String({
    minLength: 1,
    description: 'Tekst jak w lekturze; kursywa jako `_słowo_` (mockup: `raw`).',
  }),
  pl: Type.String({ description: 'Tłumaczenie całego zdania na polski.' }),
  tokens: Type.Array(Token, { minItems: 1 }),
});

export const PhraseOccurrence = obj({
  sentence_id: SentenceId,
  a: int({ minimum: 0, description: 'Indeks pierwszego tokenu frazy w zdaniu.' }),
  b: int({ minimum: 0, description: 'Indeks ostatniego tokenu frazy (włącznie).' }),
  label: opt(
    Type.String({
      description: 'Etykieta w tym miejscu (np. „keeping a sharp eye on”, „To be sure”).',
    }),
  ),
  ctx: opt(
    Type.String({ description: 'Znaczenie frazy w tym zdaniu (PL), jeśli inne niż w frazie.' }),
  ),
});

export const Phrase = obj({
  key: NonEmptyString,
  label: NonEmptyString,
  gl: Type.String(),
  ctx: Type.String(),
  occurrences: Type.Array(PhraseOccurrence, { minItems: 1 }),
});

export const LexiconEntry = obj({
  gl: Type.String({ description: 'Znaczenie słownikowe (PL).' }),
  pos: LemmaPos,
  forms: Type.Array(Type.String(), {
    description: 'Formy powierzchniowe lematu w tym rozdziale (małe litery).',
  }),
  phrase_only: opt(
    Type.Boolean({ description: 'Lemat występuje w tym rozdziale wyłącznie wewnątrz fraz.' }),
  ),
});

export const Chapter = obj({
  n: int({ minimum: 1 }),
  title: NonEmptyString,
  sentence_count: int({ minimum: 0 }),
});

export const BookSource = obj({
  type: lit('gutenberg'),
  id: int({ minimum: 1 }),
  repo: opt(NonEmptyString),
  file: opt(NonEmptyString),
  url: opt(Url),
});

/** Metadane lektury w manifeście (lista rozdziałów jest osobno, w `BookManifest.chapters`). */
export const BookInfo = obj({
  book_id: BookId,
  title: NonEmptyString,
  author: NonEmptyString,
  source: BookSource,
  text_hash: Sha256Hex,
});

export const Provenance = obj({
  pipeline_version: NonEmptyString,
  model: obj({ name: NonEmptyString, version: Type.String() }),
  prompt_version: NonEmptyString,
  generated_at: IsoTimestamp,
});

// ---------------------------------------------------------------------------------------------
// Manifest książki
// ---------------------------------------------------------------------------------------------

export const CHAPTER_STATUS_VALUES = ['pending', 'ready'] as const;
export const ChapterStatus = strEnum(CHAPTER_STATUS_VALUES, {
  description:
    '`pending` = rozdziału jeszcze nie ma (brak `package`, `sentence_count` = null); ' +
    '`ready` = paczka rozdziału wgrana i zgodna z podanym `sha256`.',
});

/** Wskazanie paczki rozdziału: skrót treści (ETag, kontrola spójności), rozmiar i wersja formatu. */
export const ChapterPackageRef = obj({
  sha256: Sha256Hex,
  size: int({ minimum: 0, description: 'Bajty paczki rozdziału (tak jak zwraca ją API).' }),
  schema_version: BookSchemaVersion,
});

export const ManifestChapter = obj({
  n: int({ minimum: 1 }),
  title: NonEmptyString,
  status: ChapterStatus,
  sentence_count: nullable(
    int({ minimum: 0, description: 'Znane dopiero po segmentacji rozdziału (`ready`).' }),
  ),
  package: nullable(ChapterPackageRef),
});

// Batche na żądanie (KONTRAKT-BATCHE, 03.12.2026): pola opcjonalne — manifest bez batchy pozostaje poprawny.
// Reguły spójności (numeracja 1..N, rozłączne zakresy, liczniki, progress_pct) sprawdza `check_batch_manifest` (Python).

export const BATCH_STATUS_VALUES = ['pending', 'processing', 'ready'] as const;
export const BatchStatus = strEnum(BATCH_STATUS_VALUES, {
  description:
    '`pending` = batcha jeszcze nie ma; `processing` = przebieg workflow w toku (Worker go nie zleca); ' +
    '`ready` = plik `batches/NNN.json` gotowy.',
});

// Audio Kokoro (KONTRAKT-AUDIO, 04.12.2026): status nagrania batcha — pola opcjonalne, ustawia workflow audio.yml.
export const BATCH_AUDIO_STATUS_VALUES = ['pending', 'processing', 'ready', 'failed'] as const;
export const BatchAudioStatus = strEnum(BATCH_AUDIO_STATUS_VALUES, {
  description:
    '`pending` = nagrania jeszcze nie ma; `processing` = workflow audio w toku; `ready` = asset `b<NNN>.mp3` w release ' +
    '`audio-g<num>` i metadane `audio/NNN.json` gotowe; `failed` = ostatni przebieg audio nieudany.',
});

export const Batching = obj({
  target_sentences: int({
    minimum: 1,
    description: 'Docelowa liczba zdań w batchu (cięcie na granicy akapitu).',
  }),
  first_sentences: int({
    minimum: 1,
    description: 'Docelowa liczba zdań batcha 1 (szybki start czytania).',
  }),
});

export const ManifestBatch = obj({
  n: int({ minimum: 1, description: 'Numer batcha (1..N, plik `batches/NNN.json`).' }),
  first_sid: SentenceId,
  last_sid: SentenceId,
  sentences: int({ minimum: 1 }),
  chapters: Type.Array(int({ minimum: 1 }), {
    minItems: 1,
    description: 'Rozdziały, których fragmenty są w batchu (rosnąco).',
  }),
  status: BatchStatus,
  audio: opt(BatchAudioStatus),
  audio_bytes: opt(
    int({ minimum: 0, description: 'Bajty pliku `b<NNN>.mp3` (gdy `audio` = `ready`).' }),
  ),
});

export const BookManifest = obj(
  {
    schema_version: BookSchemaVersion,
    book: BookInfo,
    chapters: Type.Array(ManifestChapter, {
      minItems: 1,
      description: 'WSZYSTKIE rozdziały lektury (także jeszcze niegotowe), rosnąco po `n`.',
    }),
    provenance: Provenance,
    batching: opt(Batching),
    batches: opt(
      Type.Array(ManifestBatch, {
        minItems: 1,
        description:
          'Tryb batchy: wszystkie batche książki rosnąco po `n`; gotowość mówi `status` (nie `chapters[]`).',
      }),
    ),
    batches_total: opt(int({ minimum: 1 })),
    batches_ready: opt(int({ minimum: 0 })),
    progress_pct: opt(
      Type.Number({
        minimum: 0,
        maximum: 100,
        description: 'Zdania w batchach `ready` / wszystkie zdania × 100, 1 miejsce po przecinku.',
      }),
    ),
  },
  {
    title: 'BookManifest',
    description:
      'Manifest książki `manifest.json`. Mały (kilka KB) i wgrywany po każdym rozdziale; ' +
      '`provenance` opisuje ostatni zapis manifestu — pochodzenie treści każdego rozdziału jest w jego paczce.',
  },
);

// ---------------------------------------------------------------------------------------------
// Paczka rozdziału
// ---------------------------------------------------------------------------------------------

export const ChapterPackage = obj(
  {
    schema_version: BookSchemaVersion,
    book_id: BookId,
    text_hash: Sha256Hex,
    chapter: Chapter,
    sentences: Type.Array(Sentence),
    phrases: Type.Array(Phrase),
    lexicon: dict(LexiconEntry),
    games: Games,
    provenance: Provenance,
  },
  {
    title: 'ChapterPackage',
    description:
      'Paczka jednego rozdziału `chapters/NN.json`. Jest samowystarczalna: `ph` to indeksy w `phrases[]` ' +
      'TEGO pliku, `lexicon` obejmuje tylko lematy tego rozdziału, a zadania gier odwołują się do zdań tego rozdziału. ' +
      '`text_hash` musi równać się `book.text_hash` z manifestu (inaczej paczka pochodzi z innej edycji tekstu).',
  },
);

export type Token = Static<typeof Token>;
export type Sentence = Static<typeof Sentence>;
export type Phrase = Static<typeof Phrase>;
export type PhraseOccurrence = Static<typeof PhraseOccurrence>;
export type LexiconEntry = Static<typeof LexiconEntry>;
export type Chapter = Static<typeof Chapter>;
export type BookInfo = Static<typeof BookInfo>;
export type ManifestChapter = Static<typeof ManifestChapter>;
export type ManifestBatch = Static<typeof ManifestBatch>;
export type Batching = Static<typeof Batching>;
export type ChapterPackageRef = Static<typeof ChapterPackageRef>;
export type BookManifest = Static<typeof BookManifest>;
export type ChapterPackage = Static<typeof ChapterPackage>;
