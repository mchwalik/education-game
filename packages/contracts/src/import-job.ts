/**
 * Status importu książki — dokładnie to, co zwraca API.
 *
 *  - `BookJob` (schemat `import-job`): jedna próba importu = wiersz `book_jobs` (`GET /v1/books/:id` → `jobs[]`,
 *    `POST /v1/books` → `job`). Cykl życia: `dispatching` → `dispatched` (po `repository_dispatch`) → `running`
 *    (pipeline zgłosił `started`) → `done` (manifest ze wszystkimi rozdziałami `ready`) albo `error` /
 *    `dispatch_failed`.
 *  - `BookChapterStatus`: stan jednego rozdziału (`GET /v1/books/:id` → `chapters[]`).
 *
 * Postęp pipeline'u urządzenia czytają ze zdarzeń serwerowych `import_*` (events.ts) albo z tych odpowiedzi.
 */
import {
  Type,
  int,
  nullable,
  obj,
  opt,
  strEnum,
  BookId,
  IsoTimestamp,
  Sha256Hex,
  Uuid,
  type Static,
} from './common.ts';

/** Etapy pipeline'u wg BRIEF: tekst → czyszczenie → zdania → tagowanie/lematy → model → paczka → upload. */
export const IMPORT_STAGE_VALUES = [
  'download',
  'clean',
  'sentences',
  'tagging',
  'enrich',
  'package',
  'upload',
] as const;
export const ImportStage = strEnum(IMPORT_STAGE_VALUES);

export const BOOK_JOB_STATUS_VALUES = [
  'dispatching',
  'dispatched',
  'running',
  'done',
  'error',
  'dispatch_failed',
] as const;
export const BookJobStatus = strEnum(BOOK_JOB_STATUS_VALUES);

/** Jedna próba importu (wiersz `book_jobs`). */
export const BookJob = obj(
  {
    job_id: Uuid,
    book_id: BookId,
    status: BookJobStatus,
    dispatch_http_status: nullable(int()),
    detail: nullable(Type.String()),
    created_at: IsoTimestamp,
    updated_at: IsoTimestamp,
    finished_at: nullable(IsoTimestamp),
  },
  { title: 'BookJob' },
);

export const CHAPTER_IMPORT_STATUS_VALUES = ['pending', 'uploaded', 'ready'] as const;
/**
 * Stan rozdziału w imporcie: `pending` = brak paczki; `uploaded` = paczka wgrana (`PUT …/chapters/:n`),
 * ale manifest jeszcze jej nie wymienia jako `ready`; `ready` = manifest wymienia ją z tym samym `sha256`
 * (to od tego momentu aplikacja ma ją czytać, a serwer dopisał zdarzenie `import_chapter_ready`).
 */
export const ChapterImportStatus = strEnum(CHAPTER_IMPORT_STATUS_VALUES);

export const BookChapterStatus = obj(
  {
    n: int({ minimum: 1 }),
    status: ChapterImportStatus,
    sha256: nullable(Sha256Hex),
    size: nullable(int({ minimum: 0, description: 'Bajty.' })),
    uploaded_at: nullable(IsoTimestamp),
    sentence_count: opt(
      nullable(
        int({ minimum: 0, description: 'Liczba zdań zatwierdzonej wersji (tylko `ready`).' }),
      ),
    ),
    update_pending: opt(
      Type.Boolean({
        description:
          'Tylko `ready`: wgrano nowszego kandydata, którego manifest jeszcze nie zatwierdził (klient dostaje wersję zatwierdzoną).',
      }),
    ),
  },
  { title: 'BookChapterStatus' },
);

export type BookJob = Static<typeof BookJob>;
export type BookChapterStatus = Static<typeof BookChapterStatus>;
export type ImportStageValue = Static<typeof ImportStage>;
