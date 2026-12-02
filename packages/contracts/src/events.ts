/**
 * Dziennik zdarzeń — tylko do dopisywania, synchronizowany przez API (`POST/GET /v1/events`).
 * Harmonogram powtórek (FSRS) jest WYLICZANY z dziennika, nigdy nie przechowywany.
 *
 * Koperta: { event_id (UUID v7), type, ts, device_id, book_id?, payload }.
 * Każdy typ ma własny schemat `payload`; `book_id` jest wymagany tam, gdzie zdarzenie dotyczy lektury.
 *
 * Wersjonowanie: payload zmienia się wyłącznie przez DODANIE pól opcjonalnych. Zmiana łamiąca
 * dostaje NOWĄ nazwę typu (np. `rating_v2`) — stare zdarzenia w dzienniku zostają ważne na zawsze.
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
  EventId,
  Grade,
  GameNumber,
  EventTimestamp,
  ItemId,
  NonEmptyString,
  SaveSource,
  SentenceId,
  Sha256Hex,
  Uuid,
  BookSchemaVersion,
  DEVICE_ID_PATTERN,
  EVENT_TS_PATTERN,
  type Static,
  type TSchema,
} from './common.ts';
import { ImportStage } from './import-job.ts';
import { itemIdMatchesLemma } from './ids.ts';

/**
 * `device_id` w dzienniku. Wzorzec jak w API (wzorzec kształtów HTTP): 1–64 znaki, dopuszcza kropkę.
 * Zarezerwowane: `server` (zdarzenia generowane przez Worker) — klient go nie używa.
 */
export const EVENT_DEVICE_ID_PATTERN = DEVICE_ID_PATTERN;
export const SERVER_DEVICE_ID = 'server';
/** `device_id`, których klient nie może podawać (API odrzuca je w `POST /v1/events`). */
export const RESERVED_DEVICE_IDS: readonly string[] = [SERVER_DEVICE_ID];
export const EventDeviceId = Type.String({
  pattern: EVENT_DEVICE_ID_PATTERN,
  description: 'Identyfikator urządzenia; `server` = zdarzenie wygenerowane przez Worker.',
});

/** Wynik zadania (D3): `dunno` = „Nie wiem” (osobny ślad; zawsze z oceną Again). */
export const RATING_OUTCOME_VALUES = ['correct', 'wrong', 'dunno'] as const;
export const RatingOutcome = strEnum(RATING_OUTCOME_VALUES, {
  description: 'correct = rozwiązane, wrong = błąd / niepoprawne, dunno = „Nie wiem” (gave up).',
});
export type RatingOutcomeValue = (typeof RATING_OUTCOME_VALUES)[number];

const kindEnum = strEnum(['word', 'phrase', 'pair'] as const, {
  description:
    'word = słowo (lemat), phrase = fraza, pair = czasownik frazowy (czasownik + cząstka).',
});

/** Definicje payloadów — każdy trafia też do osobnego pliku `event-payload.<type>.schema.json`. */
export const PAYLOADS = {
  word_saved: obj(
    {
      item_id: ItemId,
      kind: kindEnum,
      word: NonEmptyString,
      lemma: NonEmptyString,
      gloss: Type.String({ description: 'Znaczenie słownikowe (PL); puste = brak tłumaczenia.' }),
      gloss_ctx: opt(Type.String({ description: 'Znaczenie w zdaniu źródłowym (PL).' })),
      sentence_id: opt(SentenceId),
      sentence: opt(
        Type.String({
          description:
            'Zdanie źródłowe (bez znaczników kursywy); puste dla „Twojego wyboru” z gry.',
        }),
      ),
      source: SaveSource,
      phrase_only: opt(Type.Boolean()),
    },
    {
      description:
        'Dodanie hasła do kolekcji. Zapisanie już istniejącego hasła nie tworzy zdarzenia.',
    },
  ),
  word_removed: obj(
    { item_id: ItemId },
    {
      description:
        'Usunięcie hasła (mockup: „haslo_usuniete”). Ponowny zapis tego lematu otwiera nową epokę.',
    },
  ),
  removal_undone: obj(
    { item_id: ItemId, removed_event_id: EventId },
    { description: 'Cofnięcie usunięcia: hasło wraca z TĄ SAMĄ epoką i historią ocen.' },
  ),
  rating: obj(
    {
      game: GameNumber,
      item_id: nullable(ItemId),
      target_lemma: nullable(NonEmptyString),
      outcome: RatingOutcome,
      grade: Grade,
      task_id: Uuid,
      hint_used: Type.Boolean(),
      translation_revealed: Type.Boolean(),
      sentence_id: opt(SentenceId),
      item_ids: opt(
        Type.Array(ItemId, {
          minItems: 1,
          uniqueItems: true,
          description:
            'Tylko Rozsypanka (gra 2): słówka z kolekcji występujące w zdaniu — każde dostaje tę samą ocenę.',
        }),
      ),
    },
    {
      description:
        'Ocena zadania (D2/D3). Podmiot = słówko z kolekcji, którego dotyczy zadanie: `item_id` (z epoką). ' +
        'Zadanie o słowie spoza kolekcji (gry 1–4 losują stałą pulę): `item_id: null` + `target_lemma` — ' +
        'zdarzenie jest tylko śladem i NIE wpływa na harmonogram FSRS. ' +
        'Rozsypanka (gra 2): `item_id: null`, `target_lemma: null`, `sentence_id` + `item_ids` (słówka z kolekcji ' +
        'w zdaniu; brak `item_ids` = bez wpływu na harmonogram). ' +
        'Krzyżówka i Pary: po jednym zdarzeniu na hasło ze wspólnym `task_id` i tą samą oceną. ' +
        '`outcome: dunno` („Nie wiem”) zawsze z `grade: Again`. ' +
        '`hint_used` / `translation_revealed`: czy w tym zadaniu użyto podpowiedzi / odsłonięto tłumaczenie. ' +
        'Spójność pól sprawdza `checkRatingPayload`.',
    },
  ),
  reading_position: obj(
    {
      sentence_id: SentenceId,
      chapter: int({ minimum: 1 }),
      index: opt(
        int({
          minimum: 0,
          description: 'Globalny indeks zdania w książce (mockup: `eg_read_pos_45`).',
        }),
      ),
    },
    { description: 'Pierwsze zdanie widoczne na ekranie.' },
  ),
  book_added: obj({ title: NonEmptyString, author: opt(Type.String()) }),
  import_started: obj(
    {
      job_id: Uuid,
      trigger: opt(strEnum(['user', 'retry', 'system'] as const)),
    },
    { description: 'Zdarzenie serwerowe (`device_id: server`) po udanym repository_dispatch.' },
  ),
  import_chapter_ready: obj(
    {
      job_id: nullable(Uuid),
      chapter: int({ minimum: 1 }),
      chapters_total: nullable(int({ minimum: 1 })),
      sentence_count: opt(int({ minimum: 0 })),
    },
    {
      description:
        'Zdarzenie serwerowe z `POST /v1/books/:id/status` (state `chapter_ready`). `job_id` = null, ' +
        'gdy nie ma otwartego zadania; `chapters_total` = null, gdy liczba rozdziałów jeszcze nieznana.',
    },
  ),
  import_done: obj(
    {
      job_id: nullable(Uuid),
      package_sha256: Sha256Hex,
      size: int({
        minimum: 0,
        description: 'Łączny rozmiar w bajtach: manifest + wszystkie paczki rozdziałów.',
      }),
      text_hash: opt(Sha256Hex),
      sentence_count: opt(int({ minimum: 0 })),
      chapter_count: opt(int({ minimum: 1 })),
      schema_version: opt(BookSchemaVersion),
    },
    {
      description:
        'Zdarzenie serwerowe po `PUT /v1/books/:id/manifest`, gdy żaden rozdział nie jest `pending`; ' +
        '`package_sha256` = sha256 manifestu, `size` = manifest + paczki rozdziałów, ' +
        '`schema_version` = wersja manifestu (`2.x`).',
    },
  ),
  import_error: obj(
    {
      job_id: nullable(Uuid),
      message: Type.String(),
      stage: opt(ImportStage),
      code: opt(NonEmptyString),
      retryable: opt(Type.Boolean()),
    },
    {
      description:
        'Zdarzenie serwerowe z `POST /v1/books/:id/status` (state `error`); API zapisuje `message` i `job_id`.',
    },
  ),
  hint_used: obj({
    game: GameNumber,
    item_id: opt(nullable(ItemId)),
    hint: strEnum(['gloss_pl'] as const, {
      description: 'Rodzaj podpowiedzi; `gloss_pl` = polskie znaczenie (Luka).',
    }),
  }),
  translation_revealed: obj(
    {
      context: strEnum(['reading', 'game'] as const),
      sentence_id: opt(SentenceId),
      item_id: opt(nullable(ItemId)),
      game: opt(GameNumber),
      before_verdict: opt(
        Type.Boolean({ description: 'Odsłonięte przed odpowiedzią — kara w ocenie.' }),
      ),
    },
    {
      description: 'Odsłonięcie tłumaczenia zdania (czytanie: stuknięcie w wiersz; gra: przycisk).',
    },
  ),
} as const;

export type EventType = keyof typeof PAYLOADS;
export const EVENT_TYPES = Object.keys(PAYLOADS) as EventType[];

/**
 * Typy zdarzeń generowane WYŁĄCZNIE przez serwer (`device_id: server`). Klient nie może ich wysłać —
 * API odrzuca je w `POST /v1/events` (egzekwuje agent API, kontrakt tylko je wskazuje).
 */
export const SERVER_ONLY_EVENT_TYPES = [
  'import_started',
  'import_chapter_ready',
  'import_done',
  'import_error',
] as const satisfies readonly EventType[];
export type ServerOnlyEventType = (typeof SERVER_ONLY_EVENT_TYPES)[number];
export type ClientEventType = Exclude<EventType, ServerOnlyEventType>;
export const CLIENT_EVENT_TYPES = EVENT_TYPES.filter(
  (t): t is ClientEventType => !(SERVER_ONLY_EVENT_TYPES as readonly string[]).includes(t),
);

/** Powód odrzucenia koperty od klienta (typ serwerowy albo zarezerwowany `device_id`); `null` = wolno. */
export function clientEventViolation(e: {
  type: string;
  device_id: string;
}): 'server_only_type' | 'reserved_device_id' | null {
  if ((SERVER_ONLY_EVENT_TYPES as readonly string[]).includes(e.type)) return 'server_only_type';
  if (RESERVED_DEVICE_IDS.includes(e.device_id)) return 'reserved_device_id';
  return null;
}

/** Typy, dla których koperta MUSI zawierać `book_id`. */
export const BOOK_REQUIRED_TYPES: readonly EventType[] = [
  'reading_position',
  'book_added',
  'import_started',
  'import_chapter_ready',
  'import_done',
  'import_error',
];

const base = {
  event_id: EventId,
  ts: EventTimestamp,
  device_id: EventDeviceId,
};

/** Koperta z opcjonalnym `book_id`. */
const envelope = <K extends EventType, P extends TSchema>(type: K, payload: P) =>
  obj(
    { ...base, type: lit(type), book_id: opt(nullable(BookId)), payload },
    { title: `Event:${type}` },
  );

/** Koperta z wymaganym `book_id` (zdarzenia dotyczące lektury jako całości). */
const bookEnvelope = <K extends EventType, P extends TSchema>(type: K, payload: P) =>
  obj({ ...base, type: lit(type), book_id: BookId, payload }, { title: `Event:${type}` });

/** Pełne schematy zdarzeń, po jednym na typ (koperta + payload). */
export const EVENT_SCHEMAS = {
  word_saved: envelope('word_saved', PAYLOADS.word_saved),
  word_removed: envelope('word_removed', PAYLOADS.word_removed),
  removal_undone: envelope('removal_undone', PAYLOADS.removal_undone),
  rating: envelope('rating', PAYLOADS.rating),
  reading_position: bookEnvelope('reading_position', PAYLOADS.reading_position),
  book_added: bookEnvelope('book_added', PAYLOADS.book_added),
  import_started: bookEnvelope('import_started', PAYLOADS.import_started),
  import_chapter_ready: bookEnvelope('import_chapter_ready', PAYLOADS.import_chapter_ready),
  import_done: bookEnvelope('import_done', PAYLOADS.import_done),
  import_error: bookEnvelope('import_error', PAYLOADS.import_error),
  hint_used: envelope('hint_used', PAYLOADS.hint_used),
  translation_revealed: envelope('translation_revealed', PAYLOADS.translation_revealed),
} as const;

export const Event = Type.Union(
  [
    EVENT_SCHEMAS.word_saved,
    EVENT_SCHEMAS.word_removed,
    EVENT_SCHEMAS.removal_undone,
    EVENT_SCHEMAS.rating,
    EVENT_SCHEMAS.reading_position,
    EVENT_SCHEMAS.book_added,
    EVENT_SCHEMAS.import_started,
    EVENT_SCHEMAS.import_chapter_ready,
    EVENT_SCHEMAS.import_done,
    EVENT_SCHEMAS.import_error,
    EVENT_SCHEMAS.hint_used,
    EVENT_SCHEMAS.translation_revealed,
  ],
  { title: 'Event', description: 'Zdarzenie dziennika; rozróżniane stałą `type`.' },
);

export type Event = Static<typeof Event>;
export type EventOf<K extends EventType> = Static<(typeof EVENT_SCHEMAS)[K]>;
export type EventPayload<K extends EventType> = Static<(typeof PAYLOADS)[K]>;

// ---------------------------------------------------------------------------------------------
// Koperta przyjmowana przez serwer (POST /v1/events) i zdarzenie odczytane z dziennika (GET)
// ---------------------------------------------------------------------------------------------

/**
 * Koperta bez ścisłego payloadu: tak waliduje ją Worker. Payload to dowolny obiekt (limit rozmiaru
 * egzekwuje API), więc nowsza wersja klienta z dodatkowymi polami payloadu nie jest odrzucana, a
 * zdarzenia serwerowe i klienckie przechodzą tą samą bramką. Ścisłe schematy payloadów (`PAYLOADS`,
 * `Event`) służą klientom do budowania zdarzeń i testom. `book_id` bywa pominięty albo `null`.
 */
export const EventEnvelope = obj(
  {
    event_id: EventId,
    type: strEnum(EVENT_TYPES),
    ts: EventTimestamp,
    device_id: EventDeviceId,
    book_id: opt(nullable(BookId)),
    payload: opt(dict(Type.Unknown())),
  },
  { title: 'EventEnvelope' },
);
export type EventEnvelope = Static<typeof EventEnvelope>;

/** Zdarzenie z `GET /v1/events`: koperta + `seq` (kursor serwera); `book_id` i `payload` zawsze obecne. */
export const StoredEvent = obj(
  {
    seq: int({ minimum: 1, description: 'Kursor serwera (rosnący; mogą być luki).' }),
    event_id: EventId,
    type: strEnum(EVENT_TYPES),
    ts: EventTimestamp,
    device_id: EventDeviceId,
    book_id: nullable(BookId),
    payload: dict(Type.Unknown()),
  },
  { title: 'StoredEvent' },
);
export type StoredEvent = Static<typeof StoredEvent>;

// ---------------------------------------------------------------------------------------------
// Kolejność zdarzeń (D5) i spójność payloadu `rating`
// ---------------------------------------------------------------------------------------------

const EVENT_TS_RE = new RegExp(EVENT_TS_PATTERN);
export const isEventTs = (s: unknown): s is string => typeof s === 'string' && EVENT_TS_RE.test(s);

/** Bieżący (albo podany) czas jako `ts` zdarzenia: UTC, `Z`, milisekundy. */
export function eventTs(date: Date = new Date()): string {
  const t = date.getTime();
  if (!Number.isFinite(t)) throw new RangeError('niepoprawna data');
  const ts = date.toISOString();
  if (!isEventTs(ts)) throw new RangeError(`data poza zakresem 4-cyfrowego roku: ${ts}`);
  return ts;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Deterministyczna kolejność zdarzeń przy składaniu stanu (D5): po `(ts, device_id, event_id)`,
 * porównanie kodami znaków (bez locale). NIGDY po `seq` serwera (to kolejność przyjęcia). Ta sama funkcja
 * działa na zdarzeniach lokalnych (niewysłanych) i pobranych — wynik nie zależy od kolejności dostarczenia.
 * `ts` ma stałą szerokość UTC, więc porównanie tekstowe jest chronologiczne.
 */
export function compareEvents(
  a: Pick<EventEnvelope, 'ts' | 'device_id' | 'event_id'>,
  b: Pick<EventEnvelope, 'ts' | 'device_id' | 'event_id'>,
): number {
  return cmpStr(a.ts, b.ts) || cmpStr(a.device_id, b.device_id) || cmpStr(a.event_id, b.event_id);
}

/** Kopia posortowana wg `compareEvents`. */
export function sortEvents<T extends Pick<EventEnvelope, 'ts' | 'device_id' | 'event_id'>>(
  events: readonly T[],
): T[] {
  return [...events].sort(compareEvents);
}

export interface RatingIssue {
  code:
    | 'dunno_grade'
    | 'item_ids_game'
    | 'scramble_subject'
    | 'target_lemma_missing'
    | 'item_lemma_mismatch';
  message: string;
}

/**
 * Reguły spójności `rating`, których nie wyrazi JSON Schema:
 *  - `dunno` ⇒ `grade: Again`;
 *  - `item_ids` tylko w grze 2, a gra 2 nie ma `item_id` ani `target_lemma`;
 *  - gry ≠ 2: `target_lemma` wymagane; gdy `item_id` ≠ null, jego lemat = `target_lemma`.
 */
export function checkRatingPayload(p: EventPayload<'rating'>): RatingIssue[] {
  const out: RatingIssue[] = [];
  const add = (code: RatingIssue['code'], message: string) => out.push({ code, message });
  if (p.outcome === 'dunno' && p.grade !== 'Again') {
    add('dunno_grade', '`outcome: dunno` wymaga `grade: Again`');
  }
  if (p.item_ids !== undefined && p.game !== 2) {
    add('item_ids_game', '`item_ids` dotyczy wyłącznie Rozsypanki (gra 2)');
  }
  if (p.game === 2) {
    if (p.item_id !== null || p.target_lemma !== null) {
      add(
        'scramble_subject',
        'Rozsypanka: `item_id` i `target_lemma` muszą być null (podmiot = zdanie)',
      );
    }
  } else {
    if (p.target_lemma === null)
      add('target_lemma_missing', '`target_lemma` jest wymagane poza grą 2');
    else if (p.item_id !== null && !itemIdMatchesLemma(p.item_id, p.target_lemma)) {
      add('item_lemma_mismatch', '`item_id` nie odpowiada `target_lemma`');
    }
  }
  return out;
}
