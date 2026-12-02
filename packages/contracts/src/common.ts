/**
 * Wspólne klocki schematów: obiekty ścisłe, słowniki, wzorce identyfikatorów.
 *
 * Zasady (dotyczą WSZYSTKICH schematów w pakiecie):
 *  - każdy obiekt ma `additionalProperties: false` (poza słownikami `dict` i polem `Unknown`);
 *  - żadnych słów kluczowych `format` (Python `jsonschema` domyślnie ich nie sprawdza, więc
 *    wszystkie kształty — daty, UUID — wyrażamy wzorcami `pattern`);
 *  - żadnych krotek (`items: [...]`), bo w drafcie 2020-12 mają inną postać niż w TypeBox 0.34;
 *  - unie to zwykłe `anyOf` (rozróżnienie po stałej `type`), bo tak je rozumie też
 *    interpretujący walidator TypeBox (`Value.Check`), który działa bez `eval`.
 */
import {
  Type,
  type ObjectOptions,
  type SchemaOptions,
  type Static,
  type TLiteral,
  type TProperties,
  type TSchema,
  type TUnion,
} from '@sinclair/typebox';

export const JSON_SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema';
export const SCHEMA_ID_PREFIX = 'urn:education-game:schema:';

/** Obiekt ścisły: nieznane pola są błędem. */
export const obj = <T extends TProperties>(props: T, options: ObjectOptions = {}) =>
  Type.Object(props, { additionalProperties: false, ...options });

/** Słownik tekst → wartość (np. `lexicon`). */
export const dict = <T extends TSchema>(value: T, options: SchemaOptions = {}) =>
  Type.Record(Type.String(), value, options);

export const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

export const opt = Type.Optional;

/** Dosłowny tekst jako jednoelementowy `const`. */
export const lit = <T extends string>(value: T) => Type.Literal(value);

/**
 * Wyliczenie tekstów. Budowane jako unia literałów (a nie `{enum:[…]}` przez `Type.Unsafe`), bo tylko tak
 * egzekwuje je interpretujący walidator TypeBox; generator JSON (`toJsonSchema`) składa takie unie
 * z powrotem w zwięzłe `{type:'string', enum:[…]}`.
 */
export const strEnum = <const T extends readonly string[]>(
  values: T,
  options: SchemaOptions = {},
) =>
  Type.Union(
    values.map((v) => Type.Literal(v)),
    options,
  ) as unknown as TUnion<TLiteral<T[number]>[]>;

export const int = (options: { minimum?: number; maximum?: number; description?: string } = {}) =>
  Type.Integer(options);

export { Type };
export type { Static, TSchema };

// ---------------------------------------------------------------------------------------------
// Wzorce (jedno źródło dla schematów i dla funkcji pomocniczych w ids.ts)
// ---------------------------------------------------------------------------------------------

/** `gutenberg:45`. Na tym etapie wyłącznie Project Gutenberg. */
export const BOOK_ID_PATTERN = '^gutenberg:[1-9][0-9]*$';
/** `g45:c04:s0072` = lektura 45, rozdział 4, zdanie 72 w rozdziale (numeracja per rozdział). */
export const SENTENCE_ID_PATTERN = '^g[1-9][0-9]*:c[0-9]{2,}:s[0-9]{4,}$';
/** Części mowy leksykonu i materiałów gier (NIE część klucza hasła). */
export const LEMMA_POS_VALUES = ['noun', 'verb', 'adj', 'adv', 'num', 'intj', 'pron'] as const;
/**
 * Tożsamość hasła (decyzja D1): sam lemat, BEZ części mowy (jak w mockupie: klucz zapisu = lemat).
 *   słowo             `en:<lemat>`                  `en:brook`            (lemat bez spacji, `:`, `#`, `+`)
 *   fraza             `en:phrase:<klucz frazy>`     `en:phrase:keep a sharp eye on`
 *   czasownik frazowy `en:<czasownik>+<cząstka>`    `en:grow+up`          (kolejne cząstki też po `+`)
 * `item_id` = `<lemma_key>#<epoka>`. Części mowy (`pos`) są atrybutem leksykonu i materiałów gier, nie kluczem.
 */
const WORD_PART = '[^:#+\\s]+';
/** Klucz frazy: dowolne spacje wewnątrz, bez `:` i `#`, bez spacji na brzegach. */
const PHRASE_PART = '[^:#\\s](?:[^:#]*[^:#\\s])?';
const LEMMA_KEY_BODY = `en:(?:phrase:${PHRASE_PART}|${WORD_PART}(?:\\+${WORD_PART})*)`;
export const LEMMA_KEY_PATTERN = `^${LEMMA_KEY_BODY}$`;
export const ITEM_ID_PATTERN = `^${LEMMA_KEY_BODY}#[1-9][0-9]*$`;
export const UUID_V7_PATTERN =
  '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
export const UUID_PATTERN =
  '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
/**
 * Znacznik czasu zdarzenia dziennika (decyzja D5): ZAWSZE UTC (`Z`) i dokładnie 3 cyfry ułamka (ms),
 * np. `2026-12-02T08:00:01.000Z` (= wynik `Date#toISOString()`). Stała szerokość sprawia, że porządek
 * tekstowy = porządek chronologiczny.
 */
export const EVENT_TS_PATTERN =
  '^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\\.[0-9]{3}Z$';
export const ISO_TS_PATTERN =
  '^[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$';
export const SHA256_PATTERN = '^[0-9a-f]{64}$';
/** Jedyny wzorzec `device_id` (koperta zdarzenia i reszta kontraktów); test pilnuje zgodności z `EVENT_DEVICE_ID_PATTERN`. */
export const DEVICE_ID_PATTERN = '^[A-Za-z0-9._-]{1,64}$';
export const CURSOR_PATTERN = '^[A-Za-z0-9_.-]{1,64}$';
export const URL_PATTERN = '^https?://[^\\s]+$';
export const SCHEMA_VERSION_PATTERN = '^1\\.(?:0|[1-9][0-9]*)$';
/** Format książki (manifest + paczki rozdziałów) ma własną linię wersji: MAJOR = 2 (1.x = wycofany monolit `book.json`). */
export const BOOK_SCHEMA_MAJOR = 2;
export const BOOK_SCHEMA_VERSION_PATTERN = '^2\\.(?:0|[1-9][0-9]*)$';

export const BookId = Type.String({
  pattern: BOOK_ID_PATTERN,
  description: 'Identyfikator lektury, np. `gutenberg:45`.',
});
export const SentenceId = Type.String({
  pattern: SENTENCE_ID_PATTERN,
  description: 'Identyfikator zdania, np. `g45:c04:s0072`; nadawany raz, nigdy nie odtwarzany.',
});
export const LemmaKey = Type.String({
  pattern: LEMMA_KEY_PATTERN,
  description:
    'Klucz hasła bez epoki i bez części mowy: `en:<lemat>`, fraza `en:phrase:<klucz>`, czasownik frazowy `en:<czasownik>+<cząstka>`.',
});
export const ItemId = Type.String({
  pattern: ITEM_ID_PATTERN,
  description: 'Tożsamość karty: `<lemma_key>#<epoka>`, np. `en:brook#1`.',
});
export const EventId = Type.String({
  pattern: UUID_V7_PATTERN,
  description: 'UUID v7 (czasowo uporządkowany), nadawany przez urządzenie.',
});
export const EventTimestamp = Type.String({
  pattern: EVENT_TS_PATTERN,
  description: 'Czas zdarzenia: UTC z `Z` i milisekundami, np. `2026-12-02T08:00:01.000Z`.',
});
export const Uuid = Type.String({ pattern: UUID_PATTERN });
export const IsoTimestamp = Type.String({
  pattern: ISO_TS_PATTERN,
  description: 'Czas ISO 8601 z jawną strefą (Z albo ±hh:mm).',
});
export const Sha256Hex = Type.String({ pattern: SHA256_PATTERN });
export const DeviceId = Type.String({
  pattern: DEVICE_ID_PATTERN,
  description:
    'Identyfikator urządzenia; zarezerwowane: `server` (zdarzenia Workera) — klient go nie używa.',
});
export const Cursor = Type.String({
  pattern: CURSOR_PATTERN,
  description: 'Nieprzezroczysty kursor serwera; początek logu to `0`.',
});
export const Url = Type.String({ pattern: URL_PATTERN });
export const SchemaVersion = Type.String({
  pattern: SCHEMA_VERSION_PATTERN,
  description: 'Wersja formatu `MAJOR.MINOR`; ten pakiet obsługuje MAJOR = 1.',
});

/** `schema_version` manifestu i paczki rozdziału (`2.<MINOR>`); zasada migracji: README, „Wersjonowanie”. */
export const BookSchemaVersion = Type.String({
  pattern: BOOK_SCHEMA_VERSION_PATTERN,
  description: 'Wersja formatu książki `MAJOR.MINOR`; ten pakiet obsługuje MAJOR = 2.',
});

export const LemmaPos = strEnum(LEMMA_POS_VALUES);
export const NonEmptyString = Type.String({ minLength: 1 });
export const Grade = strEnum(['Good', 'Hard', 'Again'] as const, {
  description: 'Ocena zadania dla harmonogramu powtórek (FSRS): Good / Hard / Again.',
});
export type GradeValue = Static<typeof Grade>;
export const GameNumber = Type.Integer({ minimum: 1, maximum: 6 });
export type GameNumberValue = 1 | 2 | 3 | 4 | 5 | 6;

/** Źródło zapisu hasła (mockup: `czytanie` / `gra-N`). */
export const SAVE_SOURCE_VALUES = [
  'reading',
  'game-1',
  'game-2',
  'game-3',
  'game-4',
  'game-5',
  'game-6',
] as const;
export const SaveSource = strEnum(SAVE_SOURCE_VALUES);
