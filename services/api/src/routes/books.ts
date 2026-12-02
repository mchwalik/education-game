import { validateBookManifest } from '@eg/contracts';
import type { AppEnv, Limits } from '../env';
import { dispatchImportBook } from '../github';
import {
  HttpError,
  json,
  nowIso,
  readBodyLimited,
  readJsonLimited,
  sha256Hex,
  uuidv7,
} from '../http';
import {
  chapterKey,
  createBookAndJob,
  getBook,
  getChapter as getChapterRow,
  getJob,
  latestOpenJob,
  liveChapters,
  listBooks,
  listChapters,
  listJobs,
  manifestKey,
  markDispatch,
  upsertChapterStmt,
  wipeChaptersStmts,
  type BookRow,
  type ChapterRow,
} from '../store/books';
import { appendServerEvent } from '../store/events';
import { BOOK_ID_RE, SHA256_RE } from '../validate';

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Limit manifestu: decyzja projektowa (manifest to kilka KB; ~300 B na rozdzial), nie pomiar Cloudflare. */
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_CHAPTER_NUMBER = 10000;
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function publicBook(b: BookRow) {
  return {
    book_id: b.book_id,
    title: b.title,
    author: b.author,
    status: b.status,
    status_detail: b.status_detail,
    chapters_ready: b.chapters_ready,
    chapters_total: b.chapters_total,
    text_hash: b.text_hash,
    schema_version: b.schema_version,
    epoch: b.epoch,
    manifest: b.manifest_key
      ? { sha256: b.manifest_sha256, size: b.manifest_size, uploaded_at: b.manifest_uploaded_at }
      : null,
    created_at: b.created_at,
    updated_at: b.updated_at,
  };
}

function optString(v: unknown, field: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length === 0 || v.length > max)
    throw new HttpError(400, 'validation_failed', `Pole ${field}: tekst 1-${max} znakow.`);
  return v;
}

export async function getBooks(db: D1Database): Promise<Response> {
  return json({ books: (await listBooks(db)).map(publicBook) });
}

/**
 * Status importu kazdego rozdzialu: pending (brak paczki) / uploaded (jest kandydat, brak wersji zatwierdzonej przez manifest)
 * / ready (manifest wymienil wersje; `update_pending` = wgrano juz nowszego kandydata, ktorego manifest jeszcze nie zatwierdzil).
 */
function chapterStatuses(book: BookRow, rows: ChapterRow[]) {
  const byN = new Map(rows.map((r) => [r.n, r]));
  const total = Math.max(book.chapters_total ?? 0, ...rows.map((r) => r.n));
  const out = [];
  for (let n = 1; n <= total; n++) {
    const r = byN.get(n);
    if (!r) {
      out.push({ n, status: 'pending', sha256: null, size: null, uploaded_at: null });
    } else if (r.announced_sha256 !== null) {
      out.push({
        n,
        status: 'ready',
        sha256: r.announced_sha256,
        size: r.live_size ?? r.size,
        sentence_count: r.sentence_count,
        update_pending: r.sha256 !== r.announced_sha256,
        uploaded_at: r.uploaded_at,
      });
    } else {
      out.push({
        n,
        status: 'uploaded',
        sha256: r.sha256,
        size: r.size,
        uploaded_at: r.uploaded_at,
      });
    }
  }
  return out;
}

export async function getBookOne(db: D1Database, bookId: string): Promise<Response> {
  const book = await getBook(db, bookId);
  if (!book) throw new HttpError(404, 'not_found', 'Nie ma takiej ksiazki.');
  return json({
    book: publicBook(book),
    jobs: await listJobs(db, bookId),
    chapters: chapterStatuses(book, await listChapters(db, bookId)),
  });
}

/**
 * POST /v1/books { book_id, title?, author?, reimport?, new_edition? }
 * reimport=true: jawna zgoda, by manifest mogl oznaczyc gotowe rozdzialy jako niegotowe (A5; bez niej 409 chapter_regression).
 * new_edition=true (implikuje reimport): jawna zgoda na ZMIANE text_hash (A6) - nowa epoka, rozdzialy kasowane (bez niej 409 text_hash_changed).
 * Zapisuje ksiazke + zadanie importu i wysyla repository_dispatch (event_type "import_book", client_payload {book_id, job_id}).
 * Idempotentnie: ksiazka juz gotowa albo w toku nie jest wysylana ponownie (chyba ze reimport=true).
 * Jeden ksztalt odpowiedzi: { book, job, dispatched } (+ note, gdy nic nie wyslano); 502 niesie { book, job }.
 */
export async function postBook(
  request: Request,
  env: AppEnv,
  limits: Limits,
  doFetch: typeof fetch,
): Promise<Response> {
  const body = await readJsonLimited(request, 8 * 1024);
  if (!isObj(body)) throw new HttpError(400, 'invalid_body', 'Oczekiwano obiektu JSON.');
  const bookId = body.book_id;
  if (typeof bookId !== 'string' || !BOOK_ID_RE.test(bookId))
    throw new HttpError(400, 'validation_failed', 'Niepoprawny book_id (np. gutenberg:45).');
  const title = optString(body.title, 'title', 300);
  const author = optString(body.author, 'author', 300);
  const newEdition = body.new_edition === true;
  const reimport = body.reimport === true || newEdition;

  const existing = await getBook(env.DB, bookId);
  if (
    existing &&
    !reimport &&
    (existing.status === 'ready' || existing.status === 'importing' || existing.status === 'queued')
  ) {
    return json(
      {
        book: publicBook(existing),
        job: null,
        dispatched: false,
        note: `already_${existing.status}`,
      },
      200,
    );
  }

  const { jobId } = await createBookAndJob(env.DB, {
    book_id: bookId,
    title,
    author,
    reimport,
    newEdition,
  });
  const result = await dispatchImportBook(env, doFetch, { book_id: bookId, job_id: jobId });
  await markDispatch(env.DB, bookId, jobId, result.ok, result.httpStatus, result.error);
  const book = (await getBook(env.DB, bookId))!;
  const job = (await getJob(env.DB, jobId))!;

  if (!result.ok) {
    return json(
      {
        error: 'dispatch_failed',
        message: 'Nie udalo sie uruchomic importu w GitHub Actions.',
        reason: result.error,
        book: publicBook(book),
        job,
      },
      502,
    );
  }
  await appendServerEvent(env.DB, {
    event_id: uuidv7(),
    type: 'import_started',
    book_id: bookId,
    payload: { job_id: jobId },
  });
  return json({ book: publicBook(book), job, dispatched: true }, 202);
}

/**
 * POST /v1/books/:id/status  (pipeline, Bearer PIPELINE_TOKEN)
 * { state: "started" | "error", chapters_total?, message?, title?, author?, text_hash?, schema_version?, event_id?, include_ready_chapters? }
 * include_ready_chapters=true (tylko przy `started`): odpowiedz dostaje tez `ready_chapters: [{n, sha256, size, sentence_count}]`.
 * "started" oznacza zadanie jako running i zapisuje metadane; "error" dopisuje zdarzenie import_error do dziennika.
 * Gotowosc rozdzialow NIE jest zglaszana tutaj - wynika z manifestu (PUT /manifest).
 */
export async function postBookStatus(
  request: Request,
  env: AppEnv,
  bookId: string,
): Promise<Response> {
  const book = await getBook(env.DB, bookId);
  if (!book) throw new HttpError(404, 'not_found', 'Nie ma takiej ksiazki.');
  const body = await readJsonLimited(request, 16 * 1024);
  if (!isObj(body)) throw new HttpError(400, 'invalid_body', 'Oczekiwano obiektu JSON.');
  const state = body.state;
  if (state !== 'started' && state !== 'error') {
    throw new HttpError(
      400,
      'validation_failed',
      'state musi byc jednym z: "started", "error" (gotowosc rozdzialow wynika z manifestu).',
    );
  }
  const title = optString(body.title, 'title', 300);
  const author = optString(body.author, 'author', 300);
  const textHash = optString(body.text_hash, 'text_hash', 64);
  if (textHash !== null && !SHA256_RE.test(textHash))
    throw new HttpError(400, 'validation_failed', 'text_hash: oczekiwano sha256 (hex).');
  const schemaVersion = optString(body.schema_version, 'schema_version', 32);
  const message = optString(body.message, 'message', 500);
  let eventId = uuidv7();
  if (body.event_id !== undefined) {
    if (typeof body.event_id !== 'string' || !UUID_V7_RE.test(body.event_id))
      throw new HttpError(400, 'validation_failed', 'event_id: wymagany UUID v7.');
    eventId = body.event_id.toLowerCase();
  }
  let chaptersTotal: number | null = null;
  if (body.chapters_total !== undefined) {
    if (
      !Number.isInteger(body.chapters_total) ||
      (body.chapters_total as number) < 1 ||
      (body.chapters_total as number) > MAX_CHAPTER_NUMBER
    ) {
      throw new HttpError(
        400,
        'validation_failed',
        `chapters_total: liczba calkowita 1-${MAX_CHAPTER_NUMBER}.`,
      );
    }
    chaptersTotal = body.chapters_total as number;
  }

  const now = nowIso();
  const job = await latestOpenJob(env.DB, bookId);
  const stmts: D1PreparedStatement[] = [];
  const metaCommon =
    'title = COALESCE(?, title), author = COALESCE(?, author), schema_version = COALESCE(?, schema_version), ' +
    'chapters_total = COALESCE(?, chapters_total), updated_at = ?';
  const metaCommonArgs = [title, author, schemaVersion, chaptersTotal, now];
  if (state === 'started') {
    // A6: zmiana text_hash przy ksiazce z gotowymi rozdzialami przenumerowalaby sentence_id pod klientami -> 409,
    // chyba ze jawna nowa edycja (POST /v1/books {new_edition:true}): wtedy nowa epoka i rozdzialy kasowane.
    const chapterRows = await listChapters(env.DB, bookId);
    const live = liveChapters(chapterRows);
    const textChanged = textHash !== null && book.text_hash !== null && book.text_hash !== textHash;
    let epoch = book.epoch;
    let wipe = false;
    if (textChanged) {
      if (live.length > 0 || book.chapters_ready > 0) {
        if (!book.new_edition_authorized) {
          throw new HttpError(
            409,
            'text_hash_changed',
            'text_hash rozni sie od text_hash ksiazki z gotowymi rozdzialami: zmiana tekstu przenumerowalaby sentence_id. ' +
              'Wymagany jawny reimport nowej edycji (POST /v1/books {book_id, new_edition: true}).',
            { current: book.text_hash, received: textHash, epoch: book.epoch },
          );
        }
        epoch = book.epoch + 1;
      }
      wipe = true; // rozdzialy (takze kandydaci) i manifest dotycza starego tekstu
    }
    if (wipe) {
      stmts.push(...wipeChaptersStmts(env.DB, bookId));
    }
    stmts.push(
      env.DB.prepare(
        `UPDATE books SET status = 'importing', status_detail = NULL, text_hash = COALESCE(?, text_hash), epoch = ?, ` +
          `new_edition_authorized = 0, ${metaCommon} WHERE book_id = ?`,
      ).bind(textHash, epoch, ...metaCommonArgs, bookId),
    );
    if (job)
      stmts.push(
        env.DB.prepare(
          "UPDATE book_jobs SET status = 'running', updated_at = ? WHERE job_id = ?",
        ).bind(now, job.job_id),
      );
    await env.DB.batch(stmts);
    if (wipe) {
      const keys = chapterRows.flatMap(
        (r) => [r.r2_key, r.live_r2_key].filter((k) => !!k) as string[],
      );
      if (keys.length) await env.BUCKET.delete([...new Set(keys)]);
    }
    const after = (await getBook(env.DB, bookId))!;
    // Pipeline (include_ready_chapters: true) dostaje liste rozdzialow juz gotowych: do pominiecia i do zachowania w manifescie
    // (A5, wznowienie). Pole opcjonalne, zeby nie zmieniac ksztaltu odpowiedzi dla pozostalych wywolujacych (kontrakt).
    const payload: Record<string, unknown> = { book: publicBook(after) };
    if (body.include_ready_chapters === true) {
      payload.ready_chapters = liveChapters(await listChapters(env.DB, bookId)).map((r) => ({
        n: r.n,
        sha256: r.announced_sha256,
        size: r.live_size ?? r.size,
        sentence_count: r.sentence_count,
      }));
    }
    return json(payload);
  }
  // error: text_hash tylko gdy ksiazka jeszcze go nie ma (blad nie moze podmienic tekstu ksiazki)
  stmts.push(
    env.DB.prepare(
      `UPDATE books SET status = 'error', status_detail = ?, text_hash = COALESCE(text_hash, ?), ${metaCommon} WHERE book_id = ?`,
    ).bind(message ?? 'import_error', textHash, ...metaCommonArgs, bookId),
  );
  if (job)
    stmts.push(
      env.DB.prepare(
        "UPDATE book_jobs SET status = 'error', detail = ?, updated_at = ?, finished_at = ? WHERE job_id = ?",
      ).bind(message ?? 'import_error', now, now, job.job_id),
    );
  await env.DB.batch(stmts);
  await appendServerEvent(env.DB, {
    event_id: eventId,
    type: 'import_error',
    book_id: bookId,
    payload: { message: message ?? 'import_error', job_id: job?.job_id ?? null },
  });
  return json({ book: publicBook((await getBook(env.DB, bookId))!) });
}

/** Wspolne sprawdzenia ciala JSON wgrywanego przez pipeline: typ, niepuste, obiekt, suma kontrolna. Zwraca bajty i sha256. */
async function readPipelineJson(
  request: Request,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; sha: string }> {
  const ctype = (request.headers.get('content-type') ?? '').toLowerCase();
  if (!ctype.startsWith('application/json'))
    throw new HttpError(415, 'unsupported_media_type', 'Wymagany Content-Type: application/json.');
  const bytes = await readBodyLimited(request, maxBytes);
  if (bytes.byteLength === 0) throw new HttpError(400, 'empty_body', 'Puste cialo.');
  const first = bytes.find(
    (b) =>
      b !== 0x20 &&
      b !== 0x0a &&
      b !== 0x0d &&
      b !== 0x09 &&
      b !== 0xef &&
      b !== 0xbb &&
      b !== 0xbf,
  );
  if (first !== 0x7b) throw new HttpError(400, 'invalid_package', 'Cialo musi byc obiektem JSON.');
  const sha = await sha256Hex(bytes);
  const claimed = request.headers.get('x-content-sha256');
  if (claimed !== null && claimed.toLowerCase() !== sha) {
    throw new HttpError(422, 'checksum_mismatch', 'X-Content-Sha256 nie zgadza sie z trescia.', {
      computed: sha,
    });
  }
  return { bytes, sha };
}

export function chapterParam(s: string): number {
  if (!/^[1-9][0-9]{0,4}$/.test(s) || Number(s) > MAX_CHAPTER_NUMBER) {
    throw new HttpError(
      400,
      'validation_failed',
      `Niepoprawny numer rozdzialu (1-${MAX_CHAPTER_NUMBER}).`,
    );
  }
  return Number(s);
}

/**
 * PUT /v1/books/:id/chapters/:n  (pipeline, Bearer PIPELINE_TOKEN)
 * Cialo = JSON paczki rozdzialu (Content-Type: application/json). Opcjonalne naglowki: X-Content-Sha256 (weryfikowany),
 * X-Text-Hash (porownywany z text_hash ksiazki, gdy ten jest znany), X-Schema-Version.
 * CELOWO nie parsujemy JSON-a w Workerze (limit CPU na planie Free); schemat i spojnosc sprawdza pipeline.
 * Idempotentny. Wgrana paczka to KANDYDAT (osobny obiekt R2 z sha256 w kluczu); wersja serwowana klientom nie zmienia sie,
 * dopoki manifest wymieniajacy ten sha256 nie zostanie przyjety (A5).
 */
export async function putChapter(
  request: Request,
  env: AppEnv,
  limits: Limits,
  bookId: string,
  n: number,
): Promise<Response> {
  const book = await getBook(env.DB, bookId);
  if (!book)
    throw new HttpError(404, 'not_found', 'Nie ma takiej ksiazki (najpierw POST /v1/books).');
  if (book.chapters_total !== null && n > book.chapters_total) {
    throw new HttpError(
      400,
      'validation_failed',
      `Rozdzial ${n} poza zakresem 1..${book.chapters_total}.`,
    );
  }
  const { bytes, sha } = await readPipelineJson(request, limits.maxPackageBytes);
  const textHash = request.headers.get('x-text-hash');
  if (textHash !== null) {
    if (!SHA256_RE.test(textHash))
      throw new HttpError(400, 'validation_failed', 'X-Text-Hash: oczekiwano sha256 (hex).');
    if (book.text_hash !== null && book.text_hash !== textHash) {
      throw new HttpError(
        409,
        'text_hash_mismatch',
        'text_hash paczki rozni sie od text_hash ksiazki (inna edycja tekstu?).',
      );
    }
  }
  const schemaVersion = request.headers.get('x-schema-version');
  if (schemaVersion !== null && !/^[0-9A-Za-z._-]{1,32}$/.test(schemaVersion))
    throw new HttpError(400, 'validation_failed', 'X-Schema-Version: niepoprawny format.');

  // A5: obiekt pod kluczem z sha256 tresci - nie nadpisuje wersji, ktora moze wskazywac zatwierdzony manifest.
  const key = chapterKey(bookId, n, sha);
  await env.BUCKET.put(key, bytes, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { book_id: bookId, chapter: String(n), sha256: sha },
  });
  await upsertChapterStmt(env.DB, {
    book_id: bookId,
    n,
    r2_key: key,
    sha256: sha,
    size: bytes.byteLength,
    schema_version: schemaVersion,
    uploaded_at: nowIso(),
  }).run();
  return json(
    { book_id: bookId, chapter: n, status: 'uploaded', sha256: sha, size: bytes.byteLength },
    201,
  );
}

/** GET /v1/books/:id/chapters/:n - JSON paczki rozdzialu z R2 (ETag = sha256, If-None-Match -> 304). */
export async function getChapter(
  request: Request,
  env: AppEnv,
  bookId: string,
  n: number,
): Promise<Response> {
  const row = await getChapterRow(env.DB, bookId, n);
  // serwujemy WYLACZNIE wersje zatwierdzona przez manifest (A5), nie ostatnio wgranego kandydata
  if (!row || row.announced_sha256 === null)
    throw new HttpError(404, 'not_found', 'Paczka tego rozdzialu nie jest jeszcze dostepna.');
  return serveR2Json(
    request,
    env,
    row.live_r2_key ?? row.r2_key,
    row.announced_sha256,
    'Obiekt rozdzialu nie istnieje w R2.',
  );
}

/** GET /v1/books/:id/manifest - manifest z R2 (ETag = sha256, If-None-Match -> 304). */
export async function getManifest(
  request: Request,
  env: AppEnv,
  bookId: string,
): Promise<Response> {
  const book = await getBook(env.DB, bookId);
  if (!book?.manifest_key || !book.manifest_sha256)
    throw new HttpError(404, 'not_found', 'Manifest tej ksiazki nie jest jeszcze dostepny.');
  return serveR2Json(
    request,
    env,
    book.manifest_key,
    book.manifest_sha256,
    'Obiekt manifestu nie istnieje w R2.',
  );
}

async function serveR2Json(
  request: Request,
  env: AppEnv,
  key: string,
  sha: string,
  missing: string,
): Promise<Response> {
  const etag = `"${sha}"`;
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: { etag, 'cache-control': 'private, no-cache' },
    });
  }
  const obj = await env.BUCKET.get(key);
  if (!obj) throw new HttpError(404, 'not_found', missing);
  return new Response(obj.body, {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'private, no-cache', etag },
  });
}

/**
 * PUT /v1/books/:id/manifest  (pipeline, Bearer PIPELINE_TOKEN)
 * Manifest jest MALY, wiec w odroznieniu od rozdzialow API go PARSUJE i waliduje (schemat + spojnosc z @eg/contracts),
 * a potem sprawdza krzyzowo: kazdy rozdzial "ready" musi miec wgrana paczke o tym samym sha256 i rozmiarze (409 chapter_mismatch).
 * Skutki: zapis w R2 + D1; ksiazka "ready" i zadanie "done" (zdarzenie import_done), gdy nie ma rozdzialow "pending";
 * dla kazdego rozdzialu, ktory dopiero teraz stal sie "ready" (albo zmienil tresc) - zdarzenie import_chapter_ready.
 */
export async function putManifest(
  request: Request,
  env: AppEnv,
  bookId: string,
): Promise<Response> {
  const book = await getBook(env.DB, bookId);
  if (!book)
    throw new HttpError(404, 'not_found', 'Nie ma takiej ksiazki (najpierw POST /v1/books).');
  const { bytes, sha } = await readPipelineJson(request, MAX_MANIFEST_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Manifest nie jest poprawnym JSON-em UTF-8.');
  }
  const checked = validateBookManifest(parsed);
  if (!checked.ok)
    throw new HttpError(
      400,
      'validation_failed',
      'Manifest niezgodny z kontraktem book-manifest.',
      checked.issues.slice(0, 20),
    );
  const manifest = checked.value;
  if (manifest.book.book_id !== bookId)
    throw new HttpError(
      400,
      'validation_failed',
      'book_id manifestu rozni sie od book_id w sciezce.',
    );

  // A6: manifest nie zmienia text_hash ksiazki (zmiane przyjmuje tylko POST status `started` po jawnym new_edition).
  if (book.text_hash !== null && manifest.book.text_hash !== book.text_hash) {
    throw new HttpError(
      409,
      'text_hash_changed',
      'text_hash manifestu rozni sie od text_hash ksiazki (zmiana tekstu wymaga jawnego reimportu nowej edycji).',
      { current: book.text_hash, received: manifest.book.text_hash },
    );
  }

  const rows = new Map((await listChapters(env.DB, bookId)).map((r) => [r.n, r]));
  const readyNs = new Set(manifest.chapters.filter((c) => c.status === 'ready').map((c) => c.n));

  // A5: manifest nie cofa gotowych rozdzialow (ready -> pending / zniknal) bez jawnego reimportu
  const regressions = [...rows.values()]
    .filter((r) => r.announced_sha256 !== null && !readyNs.has(r.n))
    .map((r) => ({ chapter: r.n, reason: 'ready_to_pending' }));
  if (regressions.length && !book.reimport_authorized) {
    throw new HttpError(
      409,
      'chapter_regression',
      'Manifest oznacza gotowe rozdzialy jako niegotowe. Ponowny przebieg ma zachowac gotowe rozdzialy; ' +
        'cofniecie wymaga jawnego reimportu (POST /v1/books {book_id, reimport: true}).',
      regressions.slice(0, 50),
    );
  }

  // kazdy rozdzial `ready` musi wskazywac wersje zywa (bez zmian) albo ostatnio wgranego kandydata
  const mismatches: { chapter: number; reason: string }[] = [];
  for (const c of manifest.chapters) {
    if (c.status !== 'ready' || !c.package) continue;
    const r = rows.get(c.n);
    if (!r) mismatches.push({ chapter: c.n, reason: 'not_uploaded' });
    else if (r.announced_sha256 === c.package.sha256) {
      if ((r.live_size ?? r.size) !== c.package.size)
        mismatches.push({ chapter: c.n, reason: 'size_differs' });
    } else if (r.sha256 !== c.package.sha256)
      mismatches.push({ chapter: c.n, reason: 'sha256_differs' });
    else if (r.size !== c.package.size) mismatches.push({ chapter: c.n, reason: 'size_differs' });
  }
  if (mismatches.length)
    throw new HttpError(
      409,
      'chapter_mismatch',
      'Manifest wymienia rozdzialy, ktorych paczki nie ma w R2 albo sa inne.',
      mismatches.slice(0, 50),
    );

  const key = manifestKey(bookId);
  await env.BUCKET.put(key, bytes, {
    httpMetadata: { contentType: 'application/json' },
    customMetadata: { book_id: bookId, sha256: sha },
  });

  const ready = manifest.chapters.filter((c) => c.status === 'ready');
  const total = manifest.chapters.length;
  const allReady = ready.length === total;
  const now = nowIso();
  const job = await latestOpenJob(env.DB, bookId);
  const newlyReady = ready.filter((c) => rows.get(c.n)!.announced_sha256 !== c.package!.sha256);
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      'UPDATE books SET manifest_key = ?, manifest_sha256 = ?, manifest_size = ?, manifest_uploaded_at = ?, ' +
        'title = ?, author = ?, text_hash = ?, schema_version = ?, chapters_total = ?, chapters_ready = ?, ' +
        'status = ?, status_detail = NULL, reimport_authorized = CASE WHEN ? THEN 0 ELSE reimport_authorized END, ' +
        'updated_at = ? WHERE book_id = ?',
    ).bind(
      key,
      sha,
      bytes.byteLength,
      now,
      manifest.book.title,
      manifest.book.author,
      manifest.book.text_hash,
      manifest.schema_version,
      total,
      ready.length,
      allReady ? 'ready' : 'importing',
      allReady ? 1 : 0,
      now,
      bookId,
    ),
  ];
  for (const c of newlyReady) {
    // kandydat (r2_key/size) staje sie wersja zywa DOPIERO teraz (A5)
    stmts.push(
      env.DB.prepare(
        'UPDATE book_chapters SET announced_sha256 = ?, live_r2_key = r2_key, live_size = size, sentence_count = ? ' +
          'WHERE book_id = ? AND n = ?',
      ).bind(c.package!.sha256, c.sentence_count ?? null, bookId, c.n),
    );
  }
  for (const c of ready) {
    // uzupelnienie sentence_count dla rozdzialow zywych sprzed migracji
    if (
      rows.get(c.n)!.announced_sha256 === c.package!.sha256 &&
      rows.get(c.n)!.sentence_count === null
    ) {
      stmts.push(
        env.DB.prepare(
          'UPDATE book_chapters SET sentence_count = ? WHERE book_id = ? AND n = ? AND sentence_count IS NULL',
        ).bind(c.sentence_count ?? null, bookId, c.n),
      );
    }
  }
  for (const r of regressions) {
    // dozwolone tylko przy jawnym reimporcie: wersja zywa zostaje wyczyszczona
    stmts.push(
      env.DB.prepare(
        'UPDATE book_chapters SET announced_sha256 = NULL, live_r2_key = NULL, live_size = NULL, sentence_count = NULL ' +
          'WHERE book_id = ? AND n = ?',
      ).bind(bookId, r.chapter),
    );
  }
  if (job) {
    stmts.push(
      allReady
        ? env.DB.prepare(
            "UPDATE book_jobs SET status = 'done', updated_at = ?, finished_at = ? WHERE job_id = ?",
          ).bind(now, now, job.job_id)
        : env.DB.prepare(
            "UPDATE book_jobs SET status = 'running', updated_at = ? WHERE job_id = ?",
          ).bind(now, job.job_id),
    );
  }
  await env.DB.batch(stmts);

  for (const c of newlyReady) {
    await appendServerEvent(env.DB, {
      event_id: uuidv7(),
      type: 'import_chapter_ready',
      book_id: bookId,
      payload: {
        job_id: job?.job_id ?? null,
        chapter: c.n,
        chapters_total: total,
        sentence_count: c.sentence_count,
      },
    });
  }
  // import_done tylko przy przejsciu na "ready" albo zmianie tresci (nowo "ready" rozdzialy); powtorzenie identycznego manifestu nic nie dopisuje
  if (allReady && (book.status !== 'ready' || newlyReady.length > 0)) {
    const sentenceCount = ready.reduce((a, c) => a + (c.sentence_count ?? 0), 0);
    const totalBytes = ready.reduce((a, c) => a + (c.package?.size ?? 0), 0) + bytes.byteLength;
    await appendServerEvent(env.DB, {
      event_id: uuidv7(),
      type: 'import_done',
      book_id: bookId,
      payload: {
        job_id: job?.job_id ?? null,
        package_sha256: sha,
        size: totalBytes,
        text_hash: manifest.book.text_hash,
        sentence_count: sentenceCount,
        chapter_count: total,
        schema_version: manifest.schema_version,
      },
    });
  }
  return json(
    {
      book_id: bookId,
      status: allReady ? 'ready' : 'importing',
      sha256: sha,
      size: bytes.byteLength,
      chapters_ready: ready.length,
      chapters_total: total,
    },
    201,
  );
}
