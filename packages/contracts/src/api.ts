/**
 * Kontrakt API synchronizacji (Cloudflare Worker + D1 + R2) — opis KSZTAŁTÓW HTTP faktycznie
 * zwracanych przez `services/api` (decyzja koordynatora z 02.12.2026: kod API jest wzorcem,
 * kontrakty za nim podążają). Każdy endpoint ma schematy żądania/odpowiedzi i wpis w rejestrze
 * `ENDPOINTS` (metoda, ścieżka, bramka, nagłówki, kody odpowiedzi).
 *
 * Bramki: `access` = Cloudflare Access (JWT w `Cf-Access-Jwt-Assertion`; w dev wyłączalne flagą),
 * `pipeline` = `Authorization: Bearer <PIPELINE_TOKEN>` (sekret Workera), `none` = bez uwierzytelnienia.
 * Błędy mają zawsze kształt płaski `{ "error": "<kod>", "message": "...", "details"?: ... }`.
 */
import {
  Type,
  int,
  lit,
  nullable,
  obj,
  opt,
  strEnum,
  BookId,
  EventId,
  IsoTimestamp,
  SentenceId,
  Sha256Hex,
  type Static,
} from './common.ts';
import { EventEnvelope, StoredEvent } from './events.ts';
import { BookChapterStatus, BookJob } from './import-job.ts';

/**
 * Domyślny limit zdarzeń w jednej partii `POST /v1/events` (decyzja projektowa, nie pomiar).
 * To samo co `MAX_EVENTS_PER_BATCH` w `services/api/wrangler.toml`; API może go zmienić zmienną,
 * schemat opisuje wartość domyślną.
 */
export const MAX_EVENTS_PER_REQUEST = 100;
/** Domyślny i maksymalny rozmiar strony `GET /v1/events` (`EVENTS_PAGE_DEFAULT`/`EVENTS_PAGE_MAX` w API). */
export const DEFAULT_EVENTS_PAGE = 200;
export const MAX_EVENTS_PAGE = 500;

/** Kody błędów emitowane przez API dziś (źródło: `HttpError(...)` w `services/api/src`). Lista informacyjna. */
export const API_ERROR_CODES = [
  'bad_path',
  'empty_body',
  'invalid_body',
  'invalid_cursor',
  'invalid_json',
  'invalid_limit',
  'invalid_package',
  'validation_failed',
  'unauthorized',
  'not_found',
  'method_not_allowed',
  'batch_too_large',
  'payload_too_large',
  'unsupported_media_type',
  'checksum_mismatch',
  'chapter_mismatch',
  'text_hash_mismatch',
  'internal_error',
  'auth_not_configured',
  'auth_unavailable',
  'dispatch_failed',
] as const;

const ErrorCode = Type.String({
  pattern: '^[a-z][a-z0-9_]*$',
  description: 'Kod błędu snake_case; znane kody: `API_ERROR_CODES`.',
});

/** Płaski format błędu: `{ error: "<kod>", message, details? }`. */
export const ApiError = obj(
  { error: ErrorCode, message: Type.String(), details: opt(Type.Unknown()) },
  { title: 'ApiError' },
);

/** `details` błędu `validation_failed` dla partii zdarzeń (maks. 50 pozycji). */
export const ValidationDetails = Type.Array(
  obj({ index: int({ minimum: 0 }), field: Type.String(), message: Type.String() }),
  { maxItems: 50 },
);

// ---- GET /v1/health ----------------------------------------------------------------------------
export const HealthResponse = obj(
  { ok: Type.Boolean(), service: lit('eg-api'), time: IsoTimestamp },
  { title: 'HealthResponse' },
);

// ---- POST /v1/events ----------------------------------------------------------------------------
/** Partia: przyjmowana w całości albo odrzucana w całości (400 + `details`), więc klient może ponawiać. */
export const PostEventsRequest = obj(
  { events: Type.Array(EventEnvelope, { minItems: 1, maxItems: MAX_EVENTS_PER_REQUEST }) },
  { title: 'PostEventsRequest' },
);
export const PostEventsResponse = obj(
  {
    accepted: int({ minimum: 0, description: 'Nowe zdarzenia zapisane w tej partii.' }),
    duplicates: int({
      minimum: 0,
      description: 'Zdarzenia o znanym `event_id` (idempotencja) — to NIE jest błąd.',
    }),
    server_cursor: int({ minimum: 0, description: 'Największy `seq` w dzienniku po zapisie.' }),
    results: Type.Array(
      obj({
        event_id: EventId,
        seq: int({ minimum: 0, description: '`seq` zapisanego (lub istniejącego) wiersza.' }),
        duplicate: Type.Boolean(),
      }),
    ),
  },
  { title: 'PostEventsResponse' },
);

// ---- GET /v1/events?since=&limit= ---------------------------------------------------------------
/** Parametry zapytania są tekstami (URL); `since` = `seq`, od którego (wyłącznie) czytamy, domyślnie 0. */
export const GetEventsQuery = obj(
  {
    since: opt(Type.String({ pattern: '^[0-9]{1,15}$' })),
    limit: opt(
      Type.String({
        pattern: '^[0-9]{1,6}$',
        description: `Dodatnia liczba całkowita; serwer obcina do ${MAX_EVENTS_PAGE}.`,
      }),
    ),
  },
  { title: 'GetEventsQuery' },
);
export const GetEventsResponse = obj(
  {
    events: Type.Array(StoredEvent),
    next_cursor: int({
      minimum: 0,
      description:
        '`seq` ostatniego zwróconego zdarzenia (albo `since`, gdy brak); podaj jako `since`.',
    }),
    has_more: Type.Boolean(),
  },
  { title: 'GetEventsResponse' },
);

// ---- Książki ------------------------------------------------------------------------------------
export const BOOK_STATUS_VALUES = ['queued', 'importing', 'ready', 'error'] as const;
export const BookStatus = strEnum(BOOK_STATUS_VALUES);

/** Książka w odpowiedziach API (`publicBook` w `routes/books.ts`). */
export const Book = obj(
  {
    book_id: BookId,
    title: nullable(Type.String()),
    author: nullable(Type.String()),
    status: BookStatus,
    status_detail: nullable(Type.String()),
    chapters_ready: int({
      minimum: 0,
      description:
        'Liczba rozdziałów `ready` w ostatnim manifeście (0 przed pierwszym manifestem).',
    }),
    chapters_total: nullable(int({ minimum: 0 })),
    text_hash: nullable(Sha256Hex),
    schema_version: nullable(Type.String()),
    epoch: int({
      minimum: 1,
      description:
        'Epoka tekstu książki: `sentence_id` są stabilne w obrębie epoki; rośnie tylko przy jawnej nowej edycji (`new_edition`), ' +
        'kiedy rozdziały są kasowane. Klient po zmianie epoki traktuje książkę jak nową (zapisane `sentence_id` nie wskazują już tych zdań).',
    }),
    manifest: nullable(
      obj(
        {
          sha256: Sha256Hex,
          size: int({ minimum: 0, description: 'Bajty.' }),
          uploaded_at: IsoTimestamp,
        },
        { description: 'Ostatni wgrany manifest książki (null przed pierwszym `PUT …/manifest`).' },
      ),
    ),
    created_at: IsoTimestamp,
    updated_at: IsoTimestamp,
  },
  { title: 'Book' },
);

// ---- GET /v1/books ------------------------------------------------------------------------------
export const GetBooksResponse = obj({ books: Type.Array(Book) }, { title: 'GetBooksResponse' });

// ---- GET /v1/books/:id --------------------------------------------------------------------------
export const GetBookResponse = obj(
  {
    book: Book,
    jobs: Type.Array(BookJob, { description: 'Historia prób importu, od najstarszej.' }),
    chapters: Type.Array(BookChapterStatus, {
      description:
        'Status importu każdego rozdziału 1..`chapters_total` (przed `started` — tylko wgrane); rosnąco po `n`.',
    }),
  },
  { title: 'GetBookResponse' },
);

// ---- POST /v1/books -----------------------------------------------------------------------------
const OptText = (max: number) => opt(nullable(Type.String({ minLength: 1, maxLength: max })));
export const PostBooksRequest = obj(
  {
    book_id: BookId,
    title: OptText(300),
    author: OptText(300),
    reimport: opt(
      Type.Boolean({
        description:
          'Wymuś nowy import mimo książki gotowej / w toku / w kolejce. Jawna zgoda, by manifest oznaczył gotowe rozdziały jako niegotowe (inaczej 409 `chapter_regression`).',
      }),
    ),
    new_edition: opt(
      Type.Boolean({
        description:
          'Jawna nowa edycja tekstu (implikuje `reimport`): zezwala na zmianę `text_hash` (inaczej 409 `text_hash_changed`); epoka rośnie, rozdziały są kasowane.',
      }),
    ),
  },
  { title: 'PostBooksRequest' },
);
/**
 * Jeden kształt dla 202 i 200: `{ book, job, dispatched }` (+ `note`, gdy nic nie wysłano).
 *  - 202: `dispatched: true`, `job` = nowe zadanie (po udanym `repository_dispatch`);
 *  - 200: `dispatched: false`, `job: null`, `note` = powód (książka już gotowa / w toku / w kolejce).
 */
export const PostBooksResponse = obj(
  {
    book: Book,
    job: nullable(BookJob),
    dispatched: Type.Boolean(),
    note: opt(strEnum(['already_ready', 'already_importing', 'already_queued'] as const)),
  },
  { title: 'PostBooksResponse' },
);
/** 502: dispatch do GitHub Actions się nie udał (np. `reason: dispatch_not_configured`); `job.status = dispatch_failed`. */
export const DispatchFailed = obj(
  {
    error: lit('dispatch_failed'),
    message: Type.String(),
    reason: opt(nullable(Type.String())),
    book: Book,
    job: BookJob,
  },
  { title: 'DispatchFailed' },
);

// ---- POST /v1/books/:id/status  (pipeline) -------------------------------------------------------
export const BOOK_STATUS_STATES = ['started', 'error'] as const;
export const PostBookStatusRequest = obj(
  {
    state: strEnum(BOOK_STATUS_STATES),
    chapters_total: opt(int({ minimum: 1, maximum: 10000 })),
    message: OptText(500),
    title: OptText(300),
    author: OptText(300),
    text_hash: opt(nullable(Sha256Hex)),
    schema_version: OptText(32),
    event_id: opt(EventId),
    include_ready_chapters: opt(
      Type.Boolean({
        description:
          'Tylko `started`: odpowiedź zawiera `ready_chapters` (gotowe rozdziały do pominięcia i zachowania w manifeście).',
      }),
    ),
  },
  {
    title: 'PostBookStatusRequest',
    description:
      '`started` oznacza zadanie jako `running` i zapisuje metadane; `error` dopisuje do dziennika zdarzenie ' +
      'serwerowe `import_error` (`event_id`, UUID v7, pozwala pipeline’owi ponawiać idempotentnie). ' +
      'Gotowość rozdziału NIE jest zgłaszana tu — wynika z manifestu (`PUT …/manifest`).',
  },
);
export const PostBookStatusResponse = obj(
  {
    book: Book,
    ready_chapters: opt(
      Type.Array(
        obj({
          n: int({ minimum: 1 }),
          sha256: Sha256Hex,
          size: int({ minimum: 0, description: 'Bajty.' }),
          sentence_count: nullable(int({ minimum: 0 })),
        }),
        {
          description:
            'Rozdziały z wersją zatwierdzoną przez manifest (tylko przy `include_ready_chapters`).',
        },
      ),
    ),
  },
  { title: 'PostBookStatusResponse' },
);

// ---- PUT /v1/books/:id/manifest, PUT /v1/books/:id/chapters/:n  (pipeline) ------------------------
export const PutManifestResponse = obj(
  {
    book_id: BookId,
    status: strEnum(['importing', 'ready'] as const, {
      description: '`ready`, gdy WSZYSTKIE rozdziały manifestu są `ready` (import zakończony).',
    }),
    sha256: Sha256Hex,
    size: int({ minimum: 0, description: 'Bajty.' }),
    chapters_ready: int({ minimum: 0 }),
    chapters_total: int({ minimum: 1 }),
  },
  { title: 'PutManifestResponse' },
);
export const PutChapterResponse = obj(
  {
    book_id: BookId,
    chapter: int({ minimum: 1 }),
    status: lit('uploaded'),
    sha256: Sha256Hex,
    size: int({ minimum: 0, description: 'Bajty.' }),
  },
  { title: 'PutChapterResponse' },
);

// ---- PUT /v1/audio/:sentence_id  (body = bajty audio) --------------------------------------------
export const PutAudioResponse = obj(
  { sentence_id: SentenceId, size: int({ minimum: 0, description: 'Bajty.' }), sha256: Sha256Hex },
  { title: 'PutAudioResponse' },
);

// ---------------------------------------------------------------------------------------------
// Rejestr endpointów
// ---------------------------------------------------------------------------------------------

export type HttpMethod = 'GET' | 'POST' | 'PUT';
export type AuthKind = 'none' | 'access' | 'pipeline';

export interface HeaderSpec {
  readonly name: string;
  readonly required: boolean;
  readonly description: string;
}
export interface QueryParamSpec {
  readonly name: string;
  readonly description: string;
}

export interface EndpointSpec {
  readonly id: string;
  readonly method: HttpMethod;
  /** Ścieżka z parametrami `:nazwa`. Parametr `:id` to `book_id` (np. `gutenberg:45`). */
  readonly path: string;
  readonly auth: AuthKind;
  readonly summary: string;
  readonly request: {
    /** Schemat całego zapytania (`?since=&limit=`). */
    readonly query?: string;
    /** Parametry zapytania bez osobnego schematu. */
    readonly queryParams?: readonly QueryParamSpec[];
    readonly headers?: readonly HeaderSpec[];
    readonly body?: string | { readonly binary: true; readonly contentTypes: string };
  };
  /** Kod HTTP → nazwa schematu (z rejestru `SCHEMAS`) albo opis w nawiasach. */
  readonly responses: Readonly<Record<number, string>>;
  readonly optional?: boolean;
}

export const ENDPOINTS: readonly EndpointSpec[] = [
  {
    id: 'health',
    method: 'GET',
    path: '/v1/health',
    auth: 'none',
    summary: 'Sprawdza, że Worker i D1 odpowiadają.',
    request: {},
    responses: { 200: 'api.health.response' },
  },
  {
    id: 'post-events',
    method: 'POST',
    path: '/v1/events',
    auth: 'access',
    summary:
      'Partia zdarzeń, idempotentnie po `event_id`; cała partia albo nic (400 + `details`). Koperta walidowana, payload dowolnym obiektem.',
    request: { body: 'api.post-events.request' },
    responses: {
      200: 'api.post-events.response',
      400: 'api.error',
      401: 'api.error',
      413: 'api.error',
    },
  },
  {
    id: 'get-events',
    method: 'GET',
    path: '/v1/events',
    auth: 'access',
    summary: 'Zdarzenia o `seq > since`, rosnąco; kolejne zapytanie: `since=next_cursor`.',
    request: { query: 'api.get-events.query' },
    responses: { 200: 'api.get-events.response', 400: 'api.error', 401: 'api.error' },
  },
  {
    id: 'get-books',
    method: 'GET',
    path: '/v1/books',
    auth: 'access',
    summary: 'Lista lektur ze statusem importu i informacją o paczce.',
    request: {},
    responses: { 200: 'api.get-books.response', 401: 'api.error' },
  },
  {
    id: 'post-books',
    method: 'POST',
    path: '/v1/books',
    auth: 'access',
    summary:
      'Zapis książki + zadanie importu + `repository_dispatch`. Jeden kształt `{ book, job, dispatched }`: 202 po wysłaniu (`dispatched: true`); 200, gdy książka już gotowa/w toku (`dispatched: false`, `job: null`, `note`); 502, gdy dispatch się nie udał.',
    request: { body: 'api.post-books.request' },
    responses: {
      200: 'api.post-books.response',
      202: 'api.post-books.response',
      400: 'api.error',
      401: 'api.error',
      502: 'api.dispatch-failed',
    },
  },
  {
    id: 'get-book',
    method: 'GET',
    path: '/v1/books/:id',
    auth: 'access',
    summary: 'Książka, historia zadań importu i status każdego rozdziału.',
    request: {},
    responses: {
      200: 'api.get-book.response',
      400: 'api.error',
      401: 'api.error',
      404: 'api.error',
    },
  },
  {
    id: 'post-book-status',
    method: 'POST',
    path: '/v1/books/:id/status',
    auth: 'pipeline',
    summary:
      'Postęp importu z pipeline’u (`started` / `error`); `error` dopisuje zdarzenie serwerowe do dziennika. Gotowość rozdziałów wynika z manifestu.',
    request: { body: 'api.post-book-status.request' },
    responses: {
      200: 'api.post-book-status.response',
      400: 'api.error',
      401: 'api.error',
      404: 'api.error',
      413: 'api.error',
    },
  },
  {
    id: 'put-chapter',
    method: 'PUT',
    path: '/v1/books/:id/chapters/:n',
    auth: 'pipeline',
    summary:
      'Upload paczki jednego rozdziału (`chapter-package`) do R2; idempotentny (ten sam `n` nadpisuje). API NIE parsuje JSON-a (limit CPU Workera) — schemat i spójność sprawdza pipeline przed wysyłką. Rozdział staje się `ready` dopiero, gdy manifest go wymieni.',
    request: {
      headers: [
        { name: 'Content-Type', required: true, description: '`application/json`' },
        {
          name: 'X-Content-Sha256',
          required: false,
          description: 'sha256 (hex) ciała; serwer weryfikuje (422 `checksum_mismatch`).',
        },
        {
          name: 'X-Text-Hash',
          required: false,
          description:
            '`text_hash` książki; różny od znanego serwerowi → 409 `text_hash_mismatch`.',
        },
        {
          name: 'X-Schema-Version',
          required: false,
          description: 'Wersja formatu paczki rozdziału, np. `2.0`.',
        },
      ],
      body: 'chapter-package',
    },
    responses: {
      201: 'api.put-chapter.response',
      400: 'api.error',
      401: 'api.error',
      404: 'api.error',
      409: 'api.error',
      413: 'api.error',
      415: 'api.error',
      422: 'api.error',
    },
  },
  {
    id: 'get-chapter',
    method: 'GET',
    path: '/v1/books/:id/chapters/:n',
    auth: 'access',
    summary:
      'Pobranie paczki rozdziału z R2; `ETag` = `"<sha256>"`, obsługa `If-None-Match` (304). ETag różny od `sha256` z manifestu = manifest jest nieaktualny — pobierz go ponownie.',
    request: {
      headers: [
        { name: 'If-None-Match', required: false, description: 'ETag z poprzedniego pobrania.' },
      ],
    },
    responses: {
      200: 'chapter-package',
      304: '(brak treści)',
      400: 'api.error',
      401: 'api.error',
      404: 'api.error',
    },
  },
  {
    id: 'put-manifest',
    method: 'PUT',
    path: '/v1/books/:id/manifest',
    auth: 'pipeline',
    summary:
      'Zapis manifestu (`book-manifest`). API PARSUJE i waliduje manifest (schemat + spójność) i sprawdza, że każdy rozdział `ready` ma w R2 paczkę o tym samym `sha256` i rozmiarze (409 `chapter_mismatch`). Nowo `ready` rozdziały dopisują zdarzenie `import_chapter_ready`; manifest bez rozdziałów `pending` kończy import (`ready`, zdarzenie `import_done`).',
    request: {
      headers: [
        { name: 'Content-Type', required: true, description: '`application/json`' },
        {
          name: 'X-Content-Sha256',
          required: false,
          description: 'sha256 (hex) ciała; serwer weryfikuje (422 `checksum_mismatch`).',
        },
      ],
      body: 'book-manifest',
    },
    responses: {
      201: 'api.put-manifest.response',
      400: 'api.error',
      401: 'api.error',
      404: 'api.error',
      409: 'api.error',
      413: 'api.error',
      415: 'api.error',
      422: 'api.error',
    },
  },
  {
    id: 'get-manifest',
    method: 'GET',
    path: '/v1/books/:id/manifest',
    auth: 'access',
    summary: 'Pobranie manifestu z R2; `ETag` = `"<sha256>"`, obsługa `If-None-Match` (304).',
    request: {
      headers: [
        { name: 'If-None-Match', required: false, description: 'ETag z poprzedniego pobrania.' },
      ],
    },
    responses: {
      200: 'book-manifest',
      304: '(brak treści)',
      400: 'api.error',
      401: 'api.error',
      404: 'api.error',
    },
  },
  {
    id: 'put-audio',
    method: 'PUT',
    path: '/v1/audio/:sentence_id',
    auth: 'access',
    summary: 'Opcjonalne (plan awaryjny TTS): bajty audio zdania wygenerowane na komputerze.',
    request: {
      headers: [
        { name: 'Content-Type', required: true, description: '`audio/*`' },
        { name: 'X-Audio-Voice', required: false, description: 'Nazwa głosu (do metadanych R2).' },
        { name: 'X-Audio-Model', required: false, description: 'Nazwa modelu (do metadanych R2).' },
      ],
      body: { binary: true, contentTypes: 'audio/*' },
    },
    responses: {
      201: 'api.put-audio.response',
      400: 'api.error',
      401: 'api.error',
      413: 'api.error',
      415: 'api.error',
    },
    optional: true,
  },
  {
    id: 'get-audio',
    method: 'GET',
    path: '/v1/audio/:sentence_id',
    auth: 'access',
    summary: 'Opcjonalne (plan awaryjny TTS): bajty audio zdania; ETag / `If-None-Match` (304).',
    request: {},
    responses: {
      200: '(bajty audio)',
      304: '(brak treści)',
      400: 'api.error',
      401: 'api.error',
      404: 'api.error',
    },
    optional: true,
  },
  {
    id: 'put-audio-meta',
    method: 'PUT',
    path: '/v1/audio/:sentence_id/meta',
    auth: 'access',
    summary:
      'Opcjonalne (plan awaryjny TTS): metadane audio zdania (znaczniki słów w sekundach); ' +
      '`sentence_id` w treści musi równać się ścieżce. Walidacja schematem `audio-meta` + kontrola znaczników.',
    request: {
      headers: [{ name: 'Content-Type', required: true, description: '`application/json`' }],
      body: 'audio-meta',
    },
    responses: {
      201: 'api.put-audio.response',
      400: 'api.error',
      401: 'api.error',
      413: 'api.error',
      415: 'api.error',
    },
    optional: true,
  },
  {
    id: 'get-audio-meta',
    method: 'GET',
    path: '/v1/audio/:sentence_id/meta',
    auth: 'access',
    summary: 'Opcjonalne (plan awaryjny TTS): metadane audio zdania; ETag / `If-None-Match` (304).',
    request: {},
    responses: {
      200: 'audio-meta',
      304: '(brak treści)',
      400: 'api.error',
      401: 'api.error',
      404: 'api.error',
    },
    optional: true,
  },
];

export type PostEventsRequest = Static<typeof PostEventsRequest>;
export type PostEventsResponse = Static<typeof PostEventsResponse>;
export type GetEventsQuery = Static<typeof GetEventsQuery>;
export type GetEventsResponse = Static<typeof GetEventsResponse>;
export type Book = Static<typeof Book>;
export type GetBooksResponse = Static<typeof GetBooksResponse>;
export type GetBookResponse = Static<typeof GetBookResponse>;
export type PostBooksRequest = Static<typeof PostBooksRequest>;
export type PostBooksResponse = Static<typeof PostBooksResponse>;
export type DispatchFailed = Static<typeof DispatchFailed>;
export type PostBookStatusRequest = Static<typeof PostBookStatusRequest>;
export type PostBookStatusResponse = Static<typeof PostBookStatusResponse>;
export type PutManifestResponse = Static<typeof PutManifestResponse>;
export type PutChapterResponse = Static<typeof PutChapterResponse>;
export type PutAudioResponse = Static<typeof PutAudioResponse>;
export type HealthResponse = Static<typeof HealthResponse>;
export type ApiError = Static<typeof ApiError>;
