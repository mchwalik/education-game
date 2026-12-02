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

export interface ChapterRow {
  book_id: string;
  n: number;
  r2_key: string;
  sha256: string;
  size: number;
  schema_version: string | null;
  uploaded_at: string;
  announced_sha256: string | null;
}

export const manifestKey = (bookId: string): string => `books/${bookId}/manifest.json`;
/** Numer rozdzialu dopelniony do 2 cyfr, jak w `sentence_id` (c04); powyzej 99 - tyle cyfr, ile trzeba. */
export const chapterKey = (bookId: string, n: number): string =>
  `books/${bookId}/chapters/${String(n).padStart(2, '0')}.json`;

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
  b: { book_id: string; title: string | null; author: string | null },
): Promise<{ jobId: string }> {
  const now = nowIso();
  const jobId = uuidv7();
  await db.batch([
    db
      .prepare(
        "INSERT INTO books (book_id, title, author, status, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?) " +
          "ON CONFLICT(book_id) DO UPDATE SET status = 'queued', status_detail = NULL, " +
          'title = COALESCE(excluded.title, books.title), author = COALESCE(excluded.author, books.author), updated_at = excluded.updated_at',
      )
      .bind(b.book_id, b.title, b.author, now, now),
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

/** Zapis (lub podmiana) wgranego rozdzialu; `announced_sha256` zostaje - decyduje o nim wylacznie manifest. */
export function upsertChapterStmt(
  db: D1Database,
  c: Omit<ChapterRow, 'announced_sha256'>,
): D1PreparedStatement {
  return db
    .prepare(
      'INSERT INTO book_chapters (book_id, n, r2_key, sha256, size, schema_version, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(book_id, n) DO UPDATE SET r2_key = excluded.r2_key, sha256 = excluded.sha256, size = excluded.size, ' +
        'schema_version = excluded.schema_version, uploaded_at = excluded.uploaded_at',
    )
    .bind(c.book_id, c.n, c.r2_key, c.sha256, c.size, c.schema_version, c.uploaded_at);
}
