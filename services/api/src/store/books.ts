import { nowIso, uuidv7 } from '../http';

export type BookStatus = 'queued' | 'importing' | 'ready' | 'error';

export interface BookRow {
  book_id: string;
  title: string | null;
  author: string | null;
  status: BookStatus;
  status_detail: string | null;
  chapters_ready: number;
  chapters_total: number | null;
  text_hash: string | null;
  schema_version: string | null;
  manifest_key: string | null;
  manifest_sha256: string | null;
  manifest_size: number | null;
  manifest_uploaded_at: string | null;
  /** Epoka tekstu (A6): rosnie tylko przez jawne new_edition; sentence_id sa stabilne w obrebie epoki. */
  epoch: number;
  /** Jawna zgoda na reimport: manifest moze oznaczyc rozdzialy `ready` jako niegotowe (A5). */
  reimport_authorized: number;
  /** Jawna zgoda na nowa edycje tekstu: wolno zmienic text_hash (A6). */
  new_edition_authorized: number;
  created_at: string;
  updated_at: string;
}

export interface JobRow {
  job_id: string;
  book_id: string;
  status: string;
  dispatch_http_status: number | null;
  detail: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

/**
 * Wiersz rozdzialu = DWIE wersje (A5): kandydat (r2_key/sha256/size - ostatnio wgrany) i wersja zywa
 * (announced_sha256/live_r2_key/live_size/sentence_count - zatwierdzona przez manifest; tylko ja serwuje GET).
 */
export interface ChapterRow {
  book_id: string;
  n: number;
  r2_key: string;
  sha256: string;
  size: number;
  schema_version: string | null;
  uploaded_at: string;
  announced_sha256: string | null;
  live_r2_key: string | null;
  live_size: number | null;
  sentence_count: number | null;
}

export const manifestKey = (bookId: string): string => `books/${bookId}/manifest.json`;
/**
 * Klucz R2 wersji rozdzialu: numer dopelniony do 2 cyfr (jak w `sentence_id`, c04) + sha256 tresci (A5) - nowa tresc nigdy
 * nie nadpisuje obiektu, ktory moze byc wskazywany przez zatwierdzony manifest.
 */
export const chapterKey = (bookId: string, n: number, sha256: string): string =>
  `books/${bookId}/chapters/${String(n).padStart(2, '0')}/${sha256}.json`;

export async function listBooks(db: D1Database): Promise<BookRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM books ORDER BY created_at ASC')
    .all<BookRow>();
  return results ?? [];
}

export async function getBook(db: D1Database, bookId: string): Promise<BookRow | null> {
  return db.prepare('SELECT * FROM books WHERE book_id = ?').bind(bookId).first<BookRow>();
}

export async function listJobs(db: D1Database, bookId: string): Promise<JobRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM book_jobs WHERE book_id = ? ORDER BY created_at ASC, job_id ASC')
    .bind(bookId)
    .all<JobRow>();
  return results ?? [];
}

/** Tworzy ksiazke (jesli brak) i nowe zadanie importu w jednej transakcji. */
export async function createBookAndJob(
  db: D1Database,
  b: {
    book_id: string;
    title: string | null;
    author: string | null;
    reimport?: boolean;
    newEdition?: boolean;
  },
): Promise<{ jobId: string }> {
  const now = nowIso();
  const jobId = uuidv7();
  await db.batch([
    db
      .prepare(
        'INSERT INTO books (book_id, title, author, status, reimport_authorized, new_edition_authorized, created_at, updated_at) ' +
          "VALUES (?, ?, ?, 'queued', ?, ?, ?, ?) " +
          "ON CONFLICT(book_id) DO UPDATE SET status = 'queued', status_detail = NULL, " +
          'reimport_authorized = excluded.reimport_authorized, new_edition_authorized = excluded.new_edition_authorized, ' +
          'title = COALESCE(excluded.title, books.title), author = COALESCE(excluded.author, books.author), updated_at = excluded.updated_at',
      )
      .bind(
        b.book_id,
        b.title,
        b.author,
        b.reimport || b.newEdition ? 1 : 0,
        b.newEdition ? 1 : 0,
        now,
        now,
      ),
    db
      .prepare(
        "INSERT INTO book_jobs (job_id, book_id, status, created_at, updated_at) VALUES (?, ?, 'dispatching', ?, ?)",
      )
      .bind(jobId, b.book_id, now, now),
  ]);
  return { jobId };
}

export async function markDispatch(
  db: D1Database,
  bookId: string,
  jobId: string,
  ok: boolean,
  httpStatus: number | null,
  error?: string,
): Promise<void> {
  const now = nowIso();
  const stmts = [
    db
      .prepare(
        'UPDATE book_jobs SET status = ?, dispatch_http_status = ?, detail = ?, updated_at = ? WHERE job_id = ?',
      )
      .bind(ok ? 'dispatched' : 'dispatch_failed', httpStatus, error ?? null, now, jobId),
  ];
  if (!ok) {
    stmts.push(
      db
        .prepare(
          "UPDATE books SET status = 'error', status_detail = ?, updated_at = ? WHERE book_id = ?",
        )
        .bind(error ?? 'dispatch_failed', now, bookId),
    );
  }
  await db.batch(stmts);
}

/** Najnowsze otwarte zadanie importu ksiazki (do aktualizacji statusu przez pipeline). */
export async function latestOpenJob(db: D1Database, bookId: string): Promise<JobRow | null> {
  return db
    .prepare(
      "SELECT * FROM book_jobs WHERE book_id = ? AND status IN ('dispatched','running') ORDER BY created_at DESC, job_id DESC LIMIT 1",
    )
    .bind(bookId)
    .first<JobRow>();
}

export async function getJob(db: D1Database, jobId: string): Promise<JobRow | null> {
  return db.prepare('SELECT * FROM book_jobs WHERE job_id = ?').bind(jobId).first<JobRow>();
}

export async function listChapters(db: D1Database, bookId: string): Promise<ChapterRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM book_chapters WHERE book_id = ? ORDER BY n ASC')
    .bind(bookId)
    .all<ChapterRow>();
  return results ?? [];
}

export async function getChapter(
  db: D1Database,
  bookId: string,
  n: number,
): Promise<ChapterRow | null> {
  return db
    .prepare('SELECT * FROM book_chapters WHERE book_id = ? AND n = ?')
    .bind(bookId, n)
    .first<ChapterRow>();
}

/** Zapis (lub podmiana) KANDYDATA; wersja zywa (announced_sha256, live_*) zostaje - decyduje o niej wylacznie manifest. */
export function upsertChapterStmt(
  db: D1Database,
  c: Pick<
    ChapterRow,
    'book_id' | 'n' | 'r2_key' | 'sha256' | 'size' | 'schema_version' | 'uploaded_at'
  >,
): D1PreparedStatement {
  return db
    .prepare(
      'INSERT INTO book_chapters (book_id, n, r2_key, sha256, size, schema_version, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(book_id, n) DO UPDATE SET r2_key = excluded.r2_key, sha256 = excluded.sha256, size = excluded.size, ' +
        'schema_version = excluded.schema_version, uploaded_at = excluded.uploaded_at',
    )
    .bind(c.book_id, c.n, c.r2_key, c.sha256, c.size, c.schema_version, c.uploaded_at);
}

/** Rozdzialy z wersja zywa (zatwierdzona przez manifest). */
export const liveChapters = (rows: ChapterRow[]): ChapterRow[] =>
  rows.filter((r) => r.announced_sha256 !== null);

/** Kasuje wiersze rozdzialow i zeruje wskaznik manifestu ksiazki (nowa edycja tekstu albo przestarzali kandydaci). */
export function wipeChaptersStmts(db: D1Database, bookId: string): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM book_chapters WHERE book_id = ?').bind(bookId),
    db
      .prepare(
        'UPDATE books SET manifest_key = NULL, manifest_sha256 = NULL, manifest_size = NULL, manifest_uploaded_at = NULL, ' +
          'chapters_ready = 0 WHERE book_id = ?',
      )
      .bind(bookId),
  ];
}
