import { config, type AppEnv, type Config } from './env';
import type { CatalogRow, Coordinator, DailyUsage } from './coordinator';
import {
  dispatchBatches,
  getFile,
  getRun,
  GitHubError,
  invalidate,
  listBookDirs,
  type Fetcher,
} from './github';
import {
  batchOf,
  expandRange,
  parseSid,
  plan,
  readBatches,
  readyFront,
  type ManifestBatch,
} from './plan';
import { checkBook, searchBooks, type BookCheck } from './books';

/** Logika wspólna dla trasy REST (/v1/...) i narzędzi MCP. */

/** Batche zlecane, gdy książka nie ma jeszcze manifestu (pierwsze czytanie). */
export const BOOTSTRAP_BATCHES = [1, 2, 3];

export class ServiceError extends Error {
  constructor(
    public code: string,
    public http: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export interface Deps {
  fetch: Fetcher;
  now: () => number;
}

const BOOK_RE = /^[1-9]\d{0,6}$/;

export class Service {
  readonly cfg: Config;
  constructor(
    readonly env: AppEnv,
    private deps: Deps,
  ) {
    this.cfg = config(env);
  }

  coord(): DurableObjectStub<Coordinator> {
    return this.env.COORD.get(
      this.env.COORD.idFromName('global'),
    ) as DurableObjectStub<Coordinator>;
  }

  /** Lista dozwolonych książek — pusta lista = nic nie jest dozwolone (fail closed). */
  book(raw: unknown): string {
    const s =
      typeof raw === 'string'
        ? raw.replace(/^gutenberg:/, '')
        : typeof raw === 'number'
          ? String(raw)
          : '';
    if (!BOOK_RE.test(s)) throw new ServiceError('bad_book', 400, 'Niepoprawny numer książki.');
    // blokada (DEFAULT_BLOCKED_BOOKS + PUBLIC_BLOCKED_BOOKS) obejmuje też odczyty: zablokowany tytuł znika z
    // aplikacji (manifest, batche, postęp) bez kasowania danych na gałęzi wyników
    if (this.cfg.blockedBooks.has(s))
      throw new ServiceError(
        'book_not_allowed',
        403,
        'Ta książka jest zablokowana (filtr treści) i nie jest dostępna w aplikacji.',
      );
    // od 03.12.2026: OPEN_BOOKS="true" — książki spoza listy przechodzą walidację (GITenberg) przy pierwszym
    // zleceniu przetwarzania (bootstrap / book_add); odczyty manifestu i batchy są bezpieczne (404, gdy brak)
    if (!this.cfg.allowedBooks.has(s) && !this.cfg.openBooks)
      throw new ServiceError('book_not_allowed', 403, 'Ta książka nie jest na liście dozwolonych.');
    return s;
  }

  /** Walidacja nowej książki (pomijana dla ALLOWED_BOOKS); błąd = ServiceError 403/502 z powodem. */
  async validateNewBook(num: string): Promise<BookCheck> {
    if (this.cfg.blockedBooks.has(num))
      throw new ServiceError(
        'book_not_allowed',
        403,
        'Ta książka jest zablokowana i nie może zostać dodana jako nowy tytuł.',
      );
    if (this.cfg.allowedBooks.has(num)) return { ok: true };
    if (!this.cfg.openBooks)
      throw new ServiceError('book_not_allowed', 403, 'Ta książka nie jest na liście dozwolonych.');
    const c = await checkBook(num, this.deps.fetch, this.deps.now(), {
      minBytes: this.cfg.minBookBytes,
      maxBytes: this.cfg.maxBookBytes,
    });
    if (c.ok) return c;
    if (c.reason === 'source_unavailable')
      throw new ServiceError(
        'source_unavailable',
        502,
        'Katalog książek (Project Gutenberg / Gutendex / GITenberg) nie odpowiada, więc nie da się zweryfikować treści książki — spróbuj za chwilę.',
      );
    const msg: Record<string, string> = {
      not_in_gitenberg: 'Tej książki nie ma w lustrze GITenberg (pipeline nie pobierze tekstu).',
      not_found: 'Nie ma książki o tym numerze w Project Gutenberg.',
      not_english: 'To nie jest książka po angielsku.',
      too_small: 'Tekst jest za krótki.',
      too_large: 'Tekst jest za długi (limit MAX_BOOK_BYTES).',
      not_allowed:
        'Ta książka nie może zostać dodana — jej tematy w katalogu wskazują na treści nieodpowiednie dla aplikacji.',
      no_text: 'Brak pliku tekstowego tej książki.',
      unclassified:
        'Ta książka nie ma jeszcze tematów w katalogu Project Gutenberg — nie da się ocenić jej treści, więc nie może zostać dodana.',
    };
    throw new ServiceError(
      `book_${c.reason}`,
      403,
      msg[c.reason ?? ''] ?? 'Książka odrzucona.',
      c.info,
    );
  }

  /** book_add: walidacja + zlecenie batchy startowych (1–2) albo okna od początku, gdy manifest już jest. */
  async add(num: string) {
    const c = await this.validateNewBook(num);
    const r = await this.progress(num, null, true);
    return { ...r, ...(c.info ? { info: c.info } : {}) };
  }

  async search(query: unknown) {
    if (typeof query !== 'string' || query.trim().length < 2)
      throw new ServiceError('bad_query', 400, 'Podaj co najmniej 2 znaki tytułu albo autora.');
    try {
      const r = await searchBooks(query, this.deps.fetch, this.deps.now());
      return { ...r, hits: r.hits.filter((h) => !this.cfg.blockedBooks.has(h.num)) };
    } catch {
      throw new ServiceError(
        'source_unavailable',
        502,
        'Wyszukiwarka książek nie odpowiada — spróbuj za chwilę.',
      );
    }
  }

  private token(): string {
    if (!this.env.GITHUB_TOKEN || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(this.cfg.repo)) {
      throw new ServiceError(
        'not_configured',
        503,
        'Worker nie ma ustawionego GITHUB_TOKEN albo GITHUB_REPO.',
      );
    }
    return this.env.GITHUB_TOKEN;
  }

  async rateLimit(keys: { key: string; limit: number }[]): Promise<void> {
    const r = await this.coord().rateCheck(keys, this.deps.now());
    if (!r.ok)
      throw new ServiceError('rate_limited', 429, 'Za dużo zapytań — spróbuj za chwilę.', {
        retry_after: r.retryAfter,
      });
  }

  private async fetchFile(path: string, maxAgeMs: number) {
    try {
      return await getFile(
        this.cfg,
        this.token(),
        this.deps.fetch,
        path,
        maxAgeMs,
        this.deps.now(),
      );
    } catch (e) {
      if (e instanceof GitHubError)
        throw new ServiceError(e.code, 502, 'GitHub nie odpowiedział poprawnie.', {
          status: e.status,
        });
      throw e;
    }
  }

  async manifestText(
    num: string,
    maxAgeMs = this.cfg.manifestCacheMs,
  ): Promise<{ body: string; etag: string | null }> {
    const f = await this.fetchFile(`books/${num}/manifest.json`, maxAgeMs);
    if (!f)
      throw new ServiceError(
        'manifest_not_found',
        404,
        'Brak manifestu tej książki na gałęzi wyników.',
      );
    return f;
  }

  async batchText(num: string, n: unknown): Promise<{ body: string; etag: string | null }> {
    const nn = typeof n === 'string' ? Number(n) : n;
    if (typeof nn !== 'number' || !Number.isInteger(nn) || nn < 1 || nn > 999) {
      throw new ServiceError('bad_batch', 400, 'Niepoprawny numer batcha (1–999).');
    }
    const f = await this.fetchFile(
      `books/${num}/batches/${String(nn).padStart(3, '0')}.json`,
      this.cfg.batchCacheMs,
    );
    if (!f) throw new ServiceError('batch_not_found', 404, 'Ten batch nie jest jeszcze gotowy.');
    return f;
  }

  /**
   * Wykrywanie nieudanych przebiegów (03.12.2026): dla wysłanych batchy z run_id pyta GitHub o stan runu
   * (najwyżej raz na RUN_CHECK_SECONDS na batch). Run trwa -> przedłużenie blokady. Run zakończony, a batch
   * w świeżym manifeście niegotowy -> natychmiastowe zwolnienie blokady i jedno automatyczne ponowienie
   * (pipeline ma cache odpowiedzi modelu); po MAX_ATTEMPTS próbach status „failed” (widoczny w aplikacji).
   */
  async checkRuns(
    num: string,
    batches: ManifestBatch[],
  ): Promise<{ retried: number[]; failed: number[]; retry_result?: ProgressResult }> {
    const now = this.deps.now();
    const rows = await this.coord().runsToCheck(num, now, this.cfg.runCheckMs);
    const out: { retried: number[]; failed: number[]; retry_result?: ProgressResult } = {
      retried: [],
      failed: [],
    };
    if (!rows.length) return out;
    const token = this.token();
    const byRun = new Map<string, number[]>();
    for (const r of rows) byRun.set(r.run_id, [...(byRun.get(r.run_id) ?? []), r.n]);
    const running: number[] = [];
    const finished: number[] = [];
    for (const [runId, ns] of [...byRun].slice(0, 5)) {
      const st = await getRun(this.cfg, token, this.deps.fetch, runId);
      if (!st) continue; // nie wiadomo — zostaje zwykła blokada czasowa
      if (st.status === 'completed') finished.push(...ns);
      else running.push(...ns);
    }
    if (running.length) await this.coord().touch(num, running, now);
    if (!finished.length) return out;
    // świeży manifest: batch mógł zostać zapisany jako ready tuż przed końcem runu
    let fresh = batches;
    try {
      const m = await this.manifestText(num, 0);
      fresh = readBatches(JSON.parse(m.body)) ?? batches;
    } catch {
      /* zostaje manifest z wywołania */
    }
    const status = new Map(fresh.map((b) => [b.n, b.status]));
    const notReady = finished.filter((n) => status.get(n) !== 'ready');
    if (!notReady.length) return out;
    const r = await this.coord().markFailed(num, notReady, now, this.cfg.maxAttempts);
    out.failed = r.failed;
    if (r.retry.length) {
      const res = await this.dispatchPending(
        num,
        0,
        { window: r.retry, pending: r.retry, processing: [] },
        token,
        false,
      ).catch(() => undefined);
      if (res) {
        out.retried = res.requested;
        out.retry_result = res;
      }
    }
    return out;
  }

  /** Stan Workera dla aplikacji: batche w toku (blokada), wstrzymane po porażkach. */
  async workerState(num: string): Promise<{ failed: number[] }> {
    return {
      failed: await this.coord().failedBatches(num, this.deps.now(), this.cfg.failedHoldMs),
    };
  }

  /**
   * POST /v1/books/<num>/progress {sentence_id}
   * Oblicza okno 1…k+2, wybiera batche pending, rezerwuje je w Durable Object (blokada + limity dzienne)
   * i uruchamia workflow tylko dla nich. Ponowne wywołanie z tym samym postępem niczego nie uruchamia.
   */
  async progress(num: string, sentenceId: unknown, validated = false): Promise<ProgressResult> {
    let sid = null;
    if (sentenceId !== null && sentenceId !== undefined && sentenceId !== '') {
      sid = parseSid(sentenceId);
      if (!sid)
        throw new ServiceError(
          'bad_sentence_id',
          400,
          'Niepoprawny sentence_id (oczekiwano np. g45:c01:s0001).',
        );
      if (sid.book !== num)
        throw new ServiceError('sentence_other_book', 400, 'sentence_id należy do innej książki.');
    }
    const token = this.token();
    // świeży manifest (krótki cache), bo od niego zależy, co jest pending
    let m: { body: string; etag: string | null };
    try {
      m = await this.manifestText(num);
    } catch (e) {
      // Nowa książka: manifestu jeszcze nie ma. Zlecamy batche 1-2 (BOOTSTRAP_BATCHES) — pipeline w trybie
      // batchy sam zakłada manifest. Blokada i limity jak zwykle (DO), więc ponowne wywołania nie dublują.
      if (e instanceof ServiceError && e.code === 'manifest_not_found') {
        if (!validated) await this.validateNewBook(num);
        // nieudany przebieg startowy (manifest nie powstał) -> od razu ponowienie / failed
        await this.checkRuns(num, []);
        return this.dispatchPending(
          num,
          0,
          { window: BOOTSTRAP_BATCHES, pending: BOOTSTRAP_BATCHES, processing: [] },
          token,
          true,
        );
      }
      throw e;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(m.body);
    } catch {
      throw new ServiceError(
        'manifest_invalid',
        502,
        'Manifest na gałęzi wyników nie jest poprawnym JSON-em.',
      );
    }
    const batches = readBatches(parsed);
    if (!batches)
      throw new ServiceError(
        'manifest_no_batches',
        409,
        'Manifest nie ma listy batches (książka sprzed podziału na batche?).',
      );
    const kSid = sid ? batchOf(batches, sid) : 0;
    if (sid && kSid === 0)
      throw new ServiceError(
        'unknown_sentence',
        400,
        'Tego zdania nie ma w żadnym batchu manifestu.',
      );
    // Bezpiecznik kosztów (J8, 03.12.2026): k nie może wyjść poza front gotowych batchy (najwyższe m, dla którego
    // batche 1..m są ready). Zdanie z batcha niegotowego (np. stary postęp z pełnych rozdziałów) = czytelnik na
    // froncie -> najwyżej batche front+1…front+1+LOOKAHEAD, nigdy kaskada w głąb książki.
    const chk = await this.checkRuns(num, batches);
    const front = readyFront(batches);
    const k = Math.min(kSid, front);
    const p = plan(batches, k, this.cfg.lookahead);
    const r = await this.dispatchPending(num, k, p, token, false);
    const runInfo = chk.retried.length ? { retried: chk.retried } : {};
    return k < kSid ? { ...r, ...runInfo, k_reported: kSid } : { ...r, ...runInfo };
  }

  /** Rezerwuje w Durable Object (blokada + limity) batche `p.pending` i uruchamia dla nich workflow. */
  private async dispatchPending(
    num: string,
    k: number,
    p: { window: number[]; pending: number[]; processing: number[] },
    token: string,
    bootstrap: boolean,
  ): Promise<ProgressResult> {
    const now = this.deps.now();
    const r = await this.coord().reserve(num, p.pending, {
      now,
      lockTtlMs: this.cfg.lockTtlMs,
      failedHoldMs: this.cfg.failedHoldMs,
      maxPerCall: this.cfg.maxBatchesPerCall,
      maxBatchesPerDay: this.cfg.maxBatchesPerDay,
      maxDispatchesPerDay: this.cfg.maxDispatchesPerDay,
      maxUsdPerDay: this.cfg.maxUsdPerDay,
      estUsdPerBatch: this.cfg.estUsdPerBatch,
    });
    const runs: { range: string; run_id: string | null }[] = [];
    const failed: { range: string; error: string }[] = [];
    const settle = [];
    for (const range of r.ranges) {
      const d = await dispatchBatches(this.cfg, token, this.deps.fetch, num, range);
      settle.push({ range, batches: expandRange(range), ok: d.ok, runId: d.runId });
      if (d.ok) runs.push({ range, run_id: d.runId });
      else failed.push({ range, error: d.error ?? 'dispatch_failed' });
    }
    if (settle.length) {
      await this.coord().settle(num, settle, now);
      invalidate(`books/${num}/manifest.json`);
    }
    const requested = runs.flatMap((x) => expandRange(x.range));
    const result: ProgressResult = {
      book_id: `gutenberg:${num}`,
      k,
      window: p.window,
      requested,
      in_progress: [...new Set([...p.processing, ...r.inFlight])].sort((a, b) => a - b),
      deferred: r.deferred,
      limited: r.limited,
      failed_batches: r.failed,
      runs,
      failed,
      usage: r.usage,
      ...(bootstrap ? { bootstrap: true } : {}),
    };
    if (failed.length && !requested.length) {
      throw new ServiceError(
        'dispatch_failed',
        502,
        'Nie udało się uruchomić przetwarzania w GitHub Actions.',
        result,
      );
    }
    return result;
  }

  /**
   * Katalog publiczny (/p/v1/catalog): lektury z >= 1 gotowym batchem.
   * Źródło kandydatów = suma: ALLOWED_BOOKS, książki zlecane przez Worker (Durable Object, tabela requests) i
   * podkatalogi books/<num> na gałęzi wyników (GitHub). Metadane (tytuł, autor, liczniki batchy) z manifestów,
   * trzymane w tabeli `catalog` Durable Object i odświeżane najwyżej CATALOG_REFRESH_PER_CALL książek na
   * wywołanie (limit podzapytań Workera), nie częściej niż co CATALOG_TTL_MS na książkę.
   */
  async catalog(): Promise<{ books: CatalogBook[]; generated_at: string }> {
    const now = this.deps.now();
    const coord = this.coord();
    const cand = new Set<string>(this.cfg.allowedBooks);
    for (const b of await coord.knownBooks()) cand.add(b);
    try {
      const dirs = await listBookDirs(this.cfg, this.token(), this.deps.fetch);
      for (const d of dirs ?? []) cand.add(d);
    } catch {
      /* brak konfiguracji GitHuba — zostają książki znane Workerowi */
    }
    let keep = [...cand].filter((b) => /^[1-9]\d{0,6}$/.test(b) && !this.cfg.blockedBooks.has(b));
    if (!this.cfg.openBooks) keep = keep.filter((b) => this.cfg.allowedBooks.has(b));
    keep = keep.sort((a, b) => Number(a) - Number(b)).slice(0, CATALOG_MAX_BOOKS);
    const rows = new Map<string, CatalogRow>((await coord.catalogRows()).map((r) => [r.book, r]));
    const stale = keep
      .filter((b) => !rows.has(b) || now - rows.get(b)!.checked >= CATALOG_TTL_MS)
      // najpierw książki bez wpisu, potem najdawniej sprawdzane
      .sort((a, b) => (rows.get(a)?.checked ?? 0) - (rows.get(b)?.checked ?? 0))
      .slice(0, CATALOG_REFRESH_PER_CALL);
    const fresh: CatalogRow[] = [];
    await Promise.all(
      stale.map(async (b) => {
        try {
          const m = await this.manifestText(b, CATALOG_TTL_MS);
          fresh.push(parseCatalogRow(b, m.body, now));
        } catch (e) {
          if (e instanceof ServiceError && e.code === 'manifest_not_found')
            fresh.push({
              book: b,
              title: '',
              author: '',
              ready: 0,
              total: 0,
              pct: 0,
              checked: now,
            });
          // inne błędy (GitHub niedostępny): zostaje stary wpis, spróbujemy przy następnym wywołaniu
        }
      }),
    );
    await coord.catalogPut(fresh, keep);
    for (const r of fresh) rows.set(r.book, r);
    const books = keep
      .map((b) => rows.get(b))
      .filter((r): r is CatalogRow => !!r && r.ready >= 1 && r.title !== '')
      .map((r) => ({
        num: r.book,
        title: r.title,
        author: r.author,
        batches_ready: r.ready,
        batches_total: r.total,
        progress_pct: r.pct,
        lang: 'en' as const,
      }))
      .sort((a, b) => a.title.localeCompare(b.title, 'en') || Number(a.num) - Number(b.num));
    return { books, generated_at: new Date(now).toISOString() };
  }

  async snapshot(num: string) {
    return this.coord().snapshot(num, this.deps.now(), this.cfg.estUsdPerBatch);
  }
}

export interface ProgressResult {
  book_id: string;
  k: number;
  window: number[];
  requested: number[];
  in_progress: number[];
  deferred: number[];
  limited: string | null;
  runs: { range: string; run_id: string | null }[];
  failed: { range: string; error: string }[];
  usage: DailyUsage;
  /** true = manifestu nie było; zlecono batche startowe (pipeline założy manifest) */
  bootstrap?: boolean;
  /** batch zgłoszonego zdania, gdy k przycięto do frontu gotowych batchy (J8) */
  k_reported?: number;
  /** z okna: batche wstrzymane po MAX_ATTEMPTS nieudanych przebiegach (status failed, FAILED_HOLD_SECONDS) */
  failed_batches: number[];
  /** batche ponowione automatycznie w tym wywołaniu po nieudanym runie */
  retried?: number[];
}

export interface CatalogBook {
  num: string;
  title: string;
  author: string;
  batches_ready: number;
  batches_total: number;
  progress_pct: number;
  lang: 'en';
}

/** Odświeżanie katalogu: ważność wpisu i limit podzapytań GitHuba na jedno wywołanie (plan Free: 50). */
export const CATALOG_TTL_MS = 300_000;
export const CATALOG_REFRESH_PER_CALL = 20;
export const CATALOG_MAX_BOOKS = 200;

/** Wiersz katalogu z treści manifestu (kształt: packages/contracts BookManifest). */
export function parseCatalogRow(book: string, body: string, now: number): CatalogRow {
  const empty = { book, title: '', author: '', ready: 0, total: 0, pct: 0, checked: now };
  let m: {
    book?: { title?: unknown; author?: unknown };
    batches?: { status?: string; sentences?: number }[];
    batches_total?: unknown;
    batches_ready?: unknown;
    progress_pct?: unknown;
  };
  try {
    m = JSON.parse(body);
  } catch {
    return empty;
  }
  const bs = Array.isArray(m.batches) ? m.batches : [];
  const ready =
    typeof m.batches_ready === 'number'
      ? m.batches_ready
      : bs.filter((b) => b.status === 'ready').length;
  const total = typeof m.batches_total === 'number' ? m.batches_total : bs.length;
  let pct = typeof m.progress_pct === 'number' ? m.progress_pct : NaN;
  if (!Number.isFinite(pct)) {
    const all = bs.reduce((a, b) => a + (b.sentences ?? 0), 0);
    const done = bs.filter((b) => b.status === 'ready').reduce((a, b) => a + (b.sentences ?? 0), 0);
    pct = all > 0 ? Math.round((done / all) * 1000) / 10 : 0;
  }
  const title = typeof m.book?.title === 'string' ? m.book.title.trim() : '';
  const author = typeof m.book?.author === 'string' ? m.book.author.trim() : '';
  return { book, title: title || `Gutenberg #${book}`, author, ready, total, pct, checked: now };
}
