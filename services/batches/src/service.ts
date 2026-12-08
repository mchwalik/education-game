import { config, type AppEnv, type Config } from './env';
import type {
  AudioSettleItem,
  CatalogRow,
  Coordinator,
  DailyUsage,
  ReserveResult,
} from './coordinator';
import {
  dispatchAudio,
  dispatchBatches,
  getFile,
  getRun,
  GitHubError,
  invalidate,
  listBookDirs,
  type Fetcher,
} from './github';
import {
  assetBytes,
  assetEtag,
  audioPath,
  findAsset,
  metaProblem,
  toBase64,
  type AudioMeta,
} from './audio';
import {
  audioCandidates,
  audioWholeBook,
  batchOf,
  expandRange,
  parseSid,
  plan,
  planAhead,
  planFrom,
  readBatches,
  readyFront,
  type ManifestBatch,
} from './plan';
import { checkBook, searchBooks, type BookCheck } from './books';

/** Logika wspólna dla trasy REST (/v1/...) i narzędzi MCP. */

/** Batche zlecane, gdy książka nie ma jeszcze manifestu (pierwsze czytanie). */
export const BOOTSTRAP_BATCHES = [1, 2, 3];

/** Pamięć pliku częściowego batcha (NNN.partial.json): krótko — wersja EN podmieniana na wersję z tłumaczeniem. */
const PARTIAL_CACHE_MS = 3000;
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

/** Odświeżanie katalogu: ważność wpisu i limit podzapytań GitHuba na jedno wywołanie (plan Free: 50). */
export const CATALOG_TTL_MS = 300_000;
export const CATALOG_REFRESH_PER_CALL = 20;
export const CATALOG_MAX_BOOKS = 200;

export interface CatalogBook {
  num: string;
  title: string;
  author: string;
  batches_ready: number;
  batches_total: number;
  progress_pct: number;
  lang: 'en';
}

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

export class Service {
  readonly cfg: Config;
  constructor(
    private env: AppEnv,
    private deps: Deps,
  ) {
    this.cfg = config(env);
  }

  /** Koordynator (Durable Object) — publiczne API /p/v1 też z niego korzysta (limity, katalog). */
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
    // od 03.12.2026: OPEN_BOOKS="true" — książki spoza listy przechodzą walidację (GITenberg) przy pierwszym
    // zleceniu przetwarzania (bootstrap / book_add); odczyty manifestu i batchy są bezpieczne (404, gdy brak)
    if (!this.cfg.allowedBooks.has(s) && !this.cfg.openBooks)
      throw new ServiceError('book_not_allowed', 403, 'Ta książka nie jest na liście dozwolonych.');
    return s;
  }

  /** Walidacja nowej książki (pomijana dla ALLOWED_BOOKS); błąd = ServiceError 403/502 z powodem. */
  async validateNewBook(num: string): Promise<BookCheck> {
    if (this.cfg.publicBlockedBooks.has(num))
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
        'Katalog książek (Project Gutenberg / GITenberg) nie odpowiada — spróbuj za chwilę.',
      );
    const msg: Record<string, string> = {
      not_in_gitenberg: 'Tej książki nie ma w lustrze GITenberg (pipeline nie pobierze tekstu).',
      not_found: 'Nie ma książki o tym numerze w Project Gutenberg.',
      not_english: 'To nie jest książka po angielsku.',
      too_small: 'Tekst jest za krótki.',
      too_large: 'Tekst jest za długi (limit MAX_BOOK_BYTES).',
      no_text: 'Brak pliku tekstowego tej książki.',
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

  /**
   * Katalog lektur dla aplikacji (/p/v1/catalog): książki dozwolone, znane Workerowi i podkatalogi gałęzi wyników.
   * Wpisy (tytuł, autor, gotowe batche) trzymane w tabeli `catalog` Durable Object; odświeżane najwyżej
   * CATALOG_REFRESH_PER_CALL książek na wywołanie (limit podzapytań Workera), nie częściej niż co CATALOG_TTL_MS.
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
    let keep = [...cand].filter((b) => BOOK_RE.test(b));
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

  async search(query: unknown) {
    if (typeof query !== 'string' || query.trim().length < 2)
      throw new ServiceError('bad_query', 400, 'Podaj co najmniej 2 znaki tytułu albo autora.');
    try {
      return await searchBooks(query, this.deps.fetch, this.deps.now());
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
      throw ghError(e);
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

  async batchText(
    num: string,
    n: unknown,
    partial = false,
  ): Promise<{ body: string; etag: string | null }> {
    const nn = typeof n === 'string' ? Number(n) : n;
    if (typeof nn !== 'number' || !Number.isInteger(nn) || nn < 1 || nn > 999) {
      throw new ServiceError('bad_batch', 400, 'Niepoprawny numer batcha (1–999).');
    }
    const base = `books/${num}/batches/${String(nn).padStart(3, '0')}`;
    if (partial) {
      // Plik częściowy (przeskok czytelnika, 04.12.2026): okno zdań od jego miejsca — najpierw sam angielski
      // (partial.en_only), po chwili z tłumaczeniem, a po pełnym batchu znika. Krótka pamięć (zapytania warunkowe
      // 304 nie zużywają limitu GitHuba), żeby kolejne wersje były widoczne od razu.
      const f = await this.fetchFile(`${base}.partial.json`, PARTIAL_CACHE_MS);
      if (!f)
        throw new ServiceError(
          'batch_partial_not_found',
          404,
          'Brak pliku częściowego tego batcha (jeszcze nie powstał albo pełny batch jest już gotowy).',
        );
      return f;
    }
    const f = await this.fetchFile(`${base}.json`, this.cfg.batchCacheMs);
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
  async progress(
    num: string,
    sentenceId: unknown,
    validated = false,
    opts: { ahead?: number } = {},
  ): Promise<ProgressResult> {
    const ahead =
      Number.isInteger(opts.ahead) && (opts.ahead as number) > 0
        ? Math.min(opts.ahead as number, this.cfg.maxBatchesPerCall)
        : 0;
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
        // Pierwszy dźwięk nowej książki (04.12.2026): batch 1 osobnym runem book.yml z from_sid = pierwsze zdanie książki
        // -> audio_quick (szybki start 8 zdań) rusza równolegle z tekstem, bez czekania na całą macierz 1–3. Manifestu
        // jeszcze nie ma, więc zdanie z konwencji pipeline'u (batches.sid: c{rozdział:02d}:s{numer:04d}, rozdziały i zdania
        // od 1 — tak zaczynają się wszystkie książki na gałęzi wyników); inne -> quick pomija (sid-not-found), pełne audio
        // batcha bez zmian.
        const boot = await this.dispatchPending(
          num,
          0,
          { window: BOOTSTRAP_BATCHES, pending: BOOTSTRAP_BATCHES, processing: [] },
          token,
          true,
          this.cfg.audioEnabled ? { first: 1, fromSid: `g${num}:c01:s0001` } : {},
        );
        // cała książka od razu (audio równolegle z tekstem, 07.12.2026)
        if (this.cfg.audioEnabled && this.cfg.audioWholeBook && boot.requested.length) {
          try {
            await this.coord().wantWholeBook(num, 1, this.deps.now());
          } catch {
            // best effort
          }
        }
        return boot;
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
    // Bezpiecznik kosztów (J8, 03.12.2026) + przeskok (04.12.2026): czytelnik za frontem gotowych batchy (najwyższe m,
    // dla którego 1..m są ready) dostaje tekst SWOJEGO batcha i k+1…k+LOOKAHEAD (planFrom), nigdy dziur 1…k-1 — więc bez
    // kaskady w głąb książki. Batch czytelnika jedzie osobnym runem book.yml z audio=true i from_sid (szybki start audio
    // zaraz po tekście); limity USD/batchy/dispatchy jak zawsze.
    const chk = await this.checkRuns(num, batches);
    const front = readyFront(batches);
    const k = kSid;
    const jump = k > front;
    let p = jump ? planFrom(batches, k, this.cfg.lookahead) : plan(batches, k, this.cfg.lookahead);
    // „Przygotuj dalej” (07.12.2026): dodatkowo pierwsze `ahead` niegotowych batchy niezależnie od pozycji czytelnika
    let aheadTargets: number[] | undefined;
    if (ahead > 0) {
      const ap = planAhead(batches, ahead);
      aheadTargets = ap.window;
      const uniq = (a: number[], b: number[]) => [...new Set([...a, ...b])].sort((x, y) => x - y);
      p = {
        ...p,
        window: uniq(p.window, ap.window),
        pending: uniq(p.pending, ap.pending),
        processing: uniq(p.processing, ap.processing),
      };
    }
    const kBatch = batches.find((b) => b.n === k);
    const readerText = kBatch?.status === 'ready';
    const r = await this.dispatchPending(num, k, p, token, false, {
      first: jump ? k : undefined,
      fromSid: sid && !readerText ? String(sentenceId) : undefined,
    });
    if (this.cfg.audioEnabled) {
      // „Czytaj dalej” (04.12.2026): pozycja czytelnika zapamiętana na stałe (cron pilnuje audio w tym miejscu); zgłoszenie
      // bez zdania (otwarcie lektury) — audio liczone od zapamiętanej pozycji, nie od początku książki. Tekst bez zmian (k).
      const reader = await this.readerPosition(num, batches, sid ? String(sentenceId) : null);
      const ka = reader.k;
      const aText = batches.find((b) => b.n === ka)?.status === 'ready';
      await this.checkAudioRuns(num, batches).catch(() => undefined);
      // szybki start audio.yml tylko, gdy batch czytelnika ma gotowy tekst (inaczej from_sid idzie z book.yml)
      const fromSid = reader.sid && aText ? reader.sid : undefined;
      r.audio = await this.dispatchAudioBackfill(num, batches, ka, token, r, fromSid);
      if (this.cfg.audioWholeBook) await this.coord().wantWholeBook(num, ka, this.deps.now());
    }
    const runInfo = chk.retried.length ? { retried: chk.retried } : {};
    const aheadInfo =
      ahead > 0
        ? { ahead: { asked: ahead, targets: aheadTargets, max: this.cfg.maxBatchesPerCall } }
        : {};
    return jump
      ? { ...r, ...runInfo, ...aheadInfo, jump: { front } }
      : { ...r, ...runInfo, ...aheadInfo };
  }

  /**
   * Cron Workera (tryb „cała książka”): dla książek z postępem z ostatnich AUDIO_WHOLE_BOOK_HOURS sprawdza runy audio
   * i zleca kolejne batche audio (gotowy tekst, audio pending) w granicach MAX_AUDIO_IN_FLIGHT i dziennego limitu.
   * Tekstu NIE zleca (koszt modelu tylko z postępu czytelnika). Błędy jednej książki nie przerywają pozostałych.
   */
  async audioTick(maxBooks = 3): Promise<{ book: string; requested: number[]; error?: string }[]> {
    if (!this.cfg.audioEnabled || !this.cfg.audioWholeBook || !this.env.GITHUB_TOKEN) return [];
    const now = this.deps.now();
    const books = await this.coord().wholeBooks(now, this.cfg.audioWholeBookMs, maxBooks);
    const out: { book: string; requested: number[]; error?: string }[] = [];
    for (const { book, k } of books) {
      try {
        const m = await this.manifestText(book, 0);
        const batches = readBatches(JSON.parse(m.body));
        if (!batches) continue;
        await this.checkAudioRuns(book, batches);
        const text: ProgressResult = {
          book_id: `gutenberg:${book}`,
          k,
          window: [],
          requested: [],
          in_progress: [],
          deferred: [],
          limited: null,
          runs: [],
          failed: [],
          usage: { day: '', batches: 0, dispatches: 0, est_usd: 0, audio_batches: 0 },
          failed_batches: [],
          audio: emptyAudio(),
        };
        const a = await this.dispatchAudioBackfill(book, batches, k, this.token(), text);
        out.push({ book, requested: a.requested });
        // nic do zrobienia i nic w toku: całe audio (z gotowego tekstu) jest albo wstrzymane po porażkach
        const left = batches.some(
          (b) => b.status !== 'ready' || (b.audio !== 'ready' && b.audio !== 'failed'),
        );
        if (!left) await this.coord().doneWholeBook(book);
      } catch (e) {
        out.push({ book, requested: [], error: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  }

  /** Rezerwuje w Durable Object (blokada + limity) batche `p.pending` i uruchamia dla nich workflow. */
  private async dispatchPending(
    num: string,
    k: number,
    p: { window: number[]; pending: number[]; processing: number[] },
    token: string,
    bootstrap: boolean,
    opts: { first?: number; fromSid?: string } = {},
  ): Promise<ProgressResult> {
    const now = this.deps.now();
    const ro = {
      now,
      lockTtlMs: this.cfg.lockTtlMs,
      failedHoldMs: this.cfg.failedHoldMs,
      maxPerCall: this.cfg.maxBatchesPerCall,
      maxBatchesPerDay: this.cfg.maxBatchesPerDay,
      maxDispatchesPerDay: this.cfg.maxDispatchesPerDay,
      maxUsdPerDay: this.cfg.maxUsdPerDay,
      estUsdPerBatch: this.cfg.estUsdPerBatch,
    };
    // przeskok: batch czytelnika osobnym runem (jego audio rusza zaraz po jego tekście, nie po całej macierzy)
    const first = opts.first !== undefined && p.pending.includes(opts.first) ? opts.first : null;
    let r: ReserveResult = await this.coord().reserve(
      num,
      first !== null ? [first] : p.pending,
      ro,
    );
    if (first !== null) {
      const rest = p.pending.filter((n) => n !== first);
      const left = this.cfg.maxBatchesPerCall - r.reserved.length;
      if (rest.length) {
        const r2 = await this.coord().reserve(num, rest, { ...ro, maxPerCall: Math.max(0, left) });
        r = {
          reserved: [...r.reserved, ...r2.reserved],
          ranges: [...r.ranges, ...r2.ranges],
          inFlight: [...r.inFlight, ...r2.inFlight],
          deferred: [...r.deferred, ...r2.deferred],
          failed: [...r.failed, ...r2.failed],
          limited: r.limited ?? r2.limited,
          usage: r2.usage,
        };
      }
    }
    const runs: { range: string; run_id: string | null }[] = [];
    const failed: { range: string; error: string }[] = [];
    const settle = [];
    const audioSettle: AudioSettleItem[] = [];
    const audioWithText: number[] = [];
    for (const range of r.ranges) {
      const ns = expandRange(range);
      // audio razem z tekstem (book.yml, input audio): cały zakres albo nic — w ramach dziennego limitu audio
      let audio: boolean | undefined;
      if (this.cfg.audioEnabled) {
        const ar = await this.coord().reserveAudio(num, ns, {
          now,
          lockTtlMs: this.cfg.audioLockTtlMs,
          failedHoldMs: this.cfg.failedHoldMs,
          maxPerCall: ns.length,
          maxAudioPerDay: this.cfg.maxAudioBatchesPerDay,
          allOrNothing: true,
        });
        audio = ar.reserved.length === ns.length;
      }
      const fromSid =
        audio && opts.fromSid && opts.first !== undefined && ns.includes(opts.first)
          ? opts.fromSid
          : undefined;
      let d = await dispatchBatches(this.cfg, token, this.deps.fetch, num, range, audio, fromSid);
      if (!d.ok && d.status === 422 && fromSid) {
        // book.yml bez wejścia `from_sid` -> ponów z audio, bez szybkiego startu
        d = await dispatchBatches(this.cfg, token, this.deps.fetch, num, range, audio);
      }
      let audioSent = audio === true && d.ok;
      if (!d.ok && d.status === 422 && audio !== undefined) {
        // book.yml bez wejścia `audio` (workflow sprzed audio) -> „Unexpected inputs”; ponów bez niego
        d = await dispatchBatches(this.cfg, token, this.deps.fetch, num, range);
        audioSent = false;
      }
      if (audio)
        audioSettle.push({ range, batches: ns, ok: audioSent, runId: d.runId, via: 'book' });
      if (audioSent) audioWithText.push(...ns);
      settle.push({ range, batches: ns, ok: d.ok, runId: d.runId });
      if (d.ok) runs.push({ range, run_id: d.runId });
      else failed.push({ range, error: d.error ?? 'dispatch_failed' });
    }
    if (audioSettle.length)
      r.usage.audio_batches = await this.coord().settleAudio(num, audioSettle, now);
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
      ...(this.cfg.audioEnabled ? { audio: { ...emptyAudio(), with_text: audioWithText } } : {}),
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
   * Uzupełnianie audio (audio.yml) dla batchy gotowych tekstowo bez audio:
   *  1) okno czytelnika max(1,k)…k+LOOKAHEAD — zawsze pierwsze, bez limitu równoległości (tylko dzienny limit audio);
   *  2) tryb „cała książka” (AUDIO_WHOLE_BOOK) — reszta książki od miejsca czytelnika, najwyżej MAX_AUDIO_IN_FLIGHT batchy
   *     naraz (wszystkie książki) i z dziennego limitu pomniejszonego o rezerwę na okno (LOOKAHEAD+1).
   * Razem najwyżej MAX_AUDIO_BATCHES_PER_CALL na wywołanie. Błąd zlecenia audio nigdy nie psuje odpowiedzi tekstowej.
   */
  private async dispatchAudioBackfill(
    num: string,
    batches: ManifestBatch[],
    k: number,
    token: string,
    text: ProgressResult,
    fromSid?: string,
  ): Promise<AudioProgress> {
    const out: AudioProgress = text.audio ?? emptyAudio();
    const now = this.deps.now();
    const skip = new Set([...text.requested, ...out.with_text]);
    const near = audioCandidates(batches, k, this.cfg.lookahead).filter((n) => !skip.has(n));
    const far = this.cfg.audioWholeBook
      ? audioWholeBook(batches, k, this.cfg.lookahead).filter((n) => !skip.has(n))
      : [];
    if (!near.length && !far.length) return out;
    const base = {
      now,
      lockTtlMs: this.cfg.audioLockTtlMs,
      failedHoldMs: this.cfg.failedHoldMs,
    };
    const perCall = this.cfg.maxAudioBatchesPerCall;
    const ar = near.length
      ? await this.coord().reserveAudio(num, near, {
          ...base,
          maxPerCall: perCall,
          maxAudioPerDay: this.cfg.maxAudioBatchesPerDay,
        })
      : null;
    const left = perCall - (ar?.reserved.length ?? 0);
    const wr =
      far.length && left > 0
        ? await this.coord().reserveAudio(num, far, {
            ...base,
            maxPerCall: left,
            maxAudioPerDay: Math.max(0, this.cfg.maxAudioBatchesPerDay - (this.cfg.lookahead + 1)),
            maxInFlight: this.cfg.maxAudioInFlight,
          })
        : null;
    const settle: AudioSettleItem[] = [];
    const ranges = [...(ar?.ranges ?? []), ...(wr?.ranges ?? [])];
    for (const range of ranges) {
      const withReader = fromSid !== undefined && expandRange(range).includes(k);
      const d = await dispatchAudio(
        this.cfg,
        token,
        this.deps.fetch,
        num,
        range,
        withReader ? fromSid : undefined,
      );
      settle.push({ range, batches: expandRange(range), ok: d.ok, runId: d.runId, via: 'audio' });
      if (d.ok) {
        out.runs.push({ range, run_id: d.runId });
        out.requested.push(...expandRange(range));
      } else out.failed.push({ range, error: d.error ?? 'dispatch_failed' });
    }
    if (settle.length) text.usage.audio_batches = await this.coord().settleAudio(num, settle, now);
    out.in_progress = [
      ...new Set([...out.in_progress, ...(ar?.inFlight ?? []), ...(wr?.inFlight ?? [])]),
    ].sort((a, b) => a - b);
    if (ar) {
      out.deferred = ar.deferred;
      out.limited = ar.limited;
    }
    out.failed_batches = [...new Set([...(ar?.failed ?? []), ...(wr?.failed ?? [])])].sort(
      (a, b) => a - b,
    );
    if (this.cfg.audioWholeBook) {
      // reszta książki czekająca na wolne miejsce (MAX_AUDIO_IN_FLIGHT / per call / dzienny limit) — dokończy cron
      const reserved = new Set(wr?.reserved ?? []);
      const flying = new Set(wr?.inFlight ?? []);
      const held = new Set(wr?.failed ?? []);
      out.whole_book = {
        queued: far.filter((n) => !reserved.has(n) && !flying.has(n) && !held.has(n)),
        limited: wr ? wr.limited : far.length ? 'per_call' : null,
      };
    }
    return out;
  }

  /**
   * Pozycja czytelnika dla audio: zgłoszone zdanie (zapisywane na stałe w Durable Object) albo — bez zdania —
   * ostatnio zapamiętane. k = batch tego zdania w bieżącym manifeście (0 = brak pozycji / zdanie spoza manifestu).
   */
  private async readerPosition(
    num: string,
    batches: ManifestBatch[],
    sid: string | null,
  ): Promise<{ sid: string | null; k: number }> {
    if (sid) {
      const ps = parseSid(sid);
      const k = ps ? batchOf(batches, ps) : 0;
      if (k > 0) await this.coord().readerSet(num, sid, this.deps.now());
      return { sid: k > 0 ? sid : null, k };
    }
    const st = await this.coord().readerGet(num);
    const ps = st?.sid ? parseSid(st.sid) : null;
    const k = ps && ps.book === num ? batchOf(batches, ps) : 0;
    return { sid: k > 0 ? st!.sid : null, k };
  }

  /**
   * Czy aplikacja zagra audio batcha: manifest „ready” albo pełne metadane zgodne z kontraktem na gałęzi wyników
   * (np. regeneracja w toku — manifest „processing”, a stare pełne nagranie nadal jest). Aplikacja (EG.audio) gra każdy
   * plik MP3 z metadanymi {sentences, bytes} — także starsze wersje (24/32 kb/s, bez gap_s, bez encoder_delay) — więc
   * stare audio NIE jest traktowane jak brak. Brak/niepoprawne metadane albo tylko szybki start (partial) = brak.
   */
  private async audioPlayable(num: string, b: ManifestBatch): Promise<boolean> {
    if (b.audio === 'ready') return true;
    try {
      const f = await this.fetchFile(audioPath(num, b.n), this.cfg.audioMetaCacheMs);
      if (!f) return false;
      const m = JSON.parse(f.body) as AudioMeta;
      return metaProblem(m, num, b.n) === null && m.partial !== true;
    } catch {
      return false;
    }
  }

  /**
   * „Czytaj dalej” (04.12.2026): audio batcha z pozycją czytelnika (k; 0 = początek książki -> 1) i następnego.
   * Tylko batche z gotowym tekstem (tekstu nie zleca — koszt modelu). Brakujące zleca audio.yml (batch czytelnika
   * z from_sid = szybki start kilku zdań od pozycji), z blokadą, wstrzymaniem po porażkach i dziennym limitem audio.
   */
  private async ensureResumeAudio(
    num: string,
    batches: ManifestBatch[],
    k: number,
    sid: string | null,
    token: string,
    lim: { maxPerCall: number; maxInFlight?: number },
  ): Promise<ResumeAudio> {
    const now = this.deps.now();
    const k0 = Math.max(1, k);
    const inBook = [k0, k0 + 1].filter((n) => batches.some((b) => b.n === n));
    const withText = inBook.filter((n) => batches.find((b) => b.n === n)!.status === 'ready');
    const out: ResumeAudio = {
      targets: inBook,
      ready: [],
      text_pending: inBook.filter((n) => !withText.includes(n)),
      requested: [],
      runs: [],
      failed: [],
      in_progress: [],
      deferred: [],
      failed_batches: [],
      limited: null,
    };
    const need: number[] = [];
    for (const n of withText) {
      if (
        await this.audioPlayable(
          num,
          batches.find((b) => b.n === n)!,
        )
      )
        out.ready.push(n);
      else need.push(n);
    }
    if (!need.length) return out;
    const ar = await this.coord().reserveAudio(num, need, {
      now,
      lockTtlMs: this.cfg.audioLockTtlMs,
      failedHoldMs: this.cfg.failedHoldMs,
      maxPerCall: lim.maxPerCall,
      maxAudioPerDay: this.cfg.maxAudioBatchesPerDay,
      ...(lim.maxInFlight !== undefined ? { maxInFlight: lim.maxInFlight } : {}),
    });
    const settle: AudioSettleItem[] = [];
    for (const range of ar.ranges) {
      const ns = expandRange(range);
      const fromSid = sid && k > 0 && ns.includes(k) ? sid : undefined;
      const d = await dispatchAudio(this.cfg, token, this.deps.fetch, num, range, fromSid);
      settle.push({ range, batches: ns, ok: d.ok, runId: d.runId, via: 'audio' });
      if (d.ok) {
        out.runs.push({ range, run_id: d.runId });
        out.requested.push(...ns);
      } else out.failed.push({ range, error: d.error ?? 'dispatch_failed' });
    }
    if (settle.length) await this.coord().settleAudio(num, settle, now);
    out.in_progress = ar.inFlight;
    out.deferred = ar.deferred;
    out.failed_batches = ar.failed;
    out.limited = ar.limited;
    return out;
  }

  /**
   * book_progress z audio_only=true (aplikacja przy otwarciu Biblioteki, dla każdej książki z zapisaną pozycją):
   * zapamiętuje pozycję i dogrywa audio batcha z tą pozycją i następnego. Tekstu NIE zleca (bez kosztów modelu).
   */
  async resumeAudio(num: string, sentenceId: unknown) {
    let sid: string | null = null;
    if (sentenceId !== null && sentenceId !== undefined && sentenceId !== '') {
      const ps = parseSid(sentenceId);
      if (!ps)
        throw new ServiceError(
          'bad_sentence_id',
          400,
          'Niepoprawny sentence_id (oczekiwano np. g45:c01:s0001).',
        );
      if (ps.book !== num)
        throw new ServiceError('sentence_other_book', 400, 'sentence_id należy do innej książki.');
      sid = String(sentenceId);
    }
    const base = { book_id: `gutenberg:${num}`, audio_only: true as const };
    if (!this.cfg.audioEnabled) return { ...base, k: 0, audio: null };
    const token = this.token();
    const m = await this.manifestText(num);
    let batches: ManifestBatch[] | null = null;
    try {
      batches = readBatches(JSON.parse(m.body));
    } catch {
      throw new ServiceError(
        'manifest_invalid',
        502,
        'Manifest na gałęzi wyników nie jest poprawnym JSON-em.',
      );
    }
    if (!batches)
      throw new ServiceError('manifest_no_batches', 409, 'Manifest nie ma listy batches.');
    if (sid && batchOf(batches, parseSid(sid)!) === 0)
      throw new ServiceError(
        'unknown_sentence',
        400,
        'Tego zdania nie ma w żadnym batchu manifestu.',
      );
    const reader = await this.readerPosition(num, batches, sid);
    await this.checkAudioRuns(num, batches).catch(() => undefined);
    const audio = await this.ensureResumeAudio(num, batches, reader.k, reader.sid, token, {
      maxPerCall: 2,
    });
    return { ...base, k: reader.k, sentence_id: reader.sid, audio };
  }

  /**
   * Cron „Czytaj dalej”: dla KAŻDEJ książki (pozycje zgłoszone kiedykolwiek + książki z gałęzi wyników, te od początku)
   * pilnuje gotowego audio batcha z pozycją czytelnika i następnego. Najpierw ostatnio czytane; książka z gotowym audio
   * w tym miejscu wraca do sprawdzania po AUDIO_RESUME_OK_HOURS albo po zmianie pozycji. Tekstu nie zleca.
   */
  async resumeTick(): Promise<ResumeTickItem[]> {
    if (!this.cfg.audioEnabled || !this.cfg.audioResume || !this.env.GITHUB_TOKEN) return [];
    const now = this.deps.now();
    try {
      const f = await this.fetchFile('books', 3_600_000);
      const list = f ? (JSON.parse(f.body) as { name?: unknown; type?: unknown }[]) : [];
      const names = Array.isArray(list)
        ? list
            .filter(
              (x) => x && x.type === 'dir' && typeof x.name === 'string' && BOOK_RE.test(x.name),
            )
            .map((x) => x.name as string)
        : [];
      if (names.length) await this.coord().readerDiscover(names);
    } catch {
      /* lista książek niedostępna — zostają zapamiętane pozycje */
    }
    const due = await this.coord().readerDue(
      now,
      this.cfg.audioResumeOkMs,
      this.cfg.audioResumeBooksPerTick,
    );
    const out: ResumeTickItem[] = [];
    let budget = this.cfg.audioResumePerTick;
    for (const { book, sid } of due) {
      try {
        const m = await this.manifestText(book);
        const batches = readBatches(JSON.parse(m.body));
        if (!batches) {
          out.push({
            book,
            k: 0,
            targets: [],
            ready: [],
            requested: [],
            error: 'manifest_no_batches',
          });
          continue;
        }
        const ps = sid ? parseSid(sid) : null;
        const k = ps && ps.book === book ? batchOf(batches, ps) : 0;
        await this.checkAudioRuns(book, batches).catch(() => undefined);
        const r = await this.ensureResumeAudio(book, batches, k, k > 0 ? sid : null, this.token(), {
          maxPerCall: budget,
          maxInFlight: this.cfg.audioResumeMaxInFlight,
        });
        budget = Math.max(0, budget - r.requested.length);
        const withText = r.targets.filter((n) => !r.text_pending.includes(n));
        if (withText.every((n) => r.ready.includes(n))) {
          await this.coord().readerOk(book, sid, now);
          // miejsce czytelnika gotowe -> reszta książki z gotowym tekstem: tryb „cała książka” (audioTick, limit
          // MAX_AUDIO_IN_FLIGHT), także dla książek nieczytanych od dawna (wpis odnawiany co AUDIO_RESUME_OK_HOURS)
          const rest = batches.some(
            (b) => b.status === 'ready' && b.audio !== 'ready' && b.audio !== 'processing',
          );
          if (this.cfg.audioWholeBook && rest) await this.coord().wantWholeBook(book, k, now);
        }
        out.push({
          book,
          k,
          targets: r.targets,
          ready: r.ready,
          requested: r.requested,
          ...(r.in_progress.length ? { in_progress: r.in_progress } : {}),
          ...(r.limited ? { limited: r.limited } : {}),
          ...(r.failed_batches.length ? { failed_batches: r.failed_batches } : {}),
        });
      } catch (e) {
        const code =
          e instanceof ServiceError ? e.code : e instanceof Error ? e.message : String(e);
        out.push({ book, k: 0, targets: [], ready: [], requested: [], error: code });
      }
    }
    return out;
  }

  /**
   * Stan runów, które wytwarzają audio (book.yml z audio=true albo audio.yml): trwa -> przedłużenie blokady;
   * zakończony z audio ready -> wyczyszczenie; zakończony bez audio -> ponowienie przy następnym postępie
   * (do MAX_ATTEMPTS), potem „failed” na FAILED_HOLD_SECONDS.
   */
  async checkAudioRuns(num: string, batches: ManifestBatch[]): Promise<{ failed: number[] }> {
    if (!this.cfg.audioEnabled) return { failed: [] };
    const now = this.deps.now();
    const rows = await this.coord().audioRunsToCheck(num, now, this.cfg.runCheckMs);
    if (!rows.length) return { failed: [] };
    const token = this.token();
    const byRun = new Map<string, number[]>();
    for (const r of rows) byRun.set(r.run_id, [...(byRun.get(r.run_id) ?? []), r.n]);
    const running: number[] = [];
    const finished: number[] = [];
    for (const [runId, ns] of [...byRun].slice(0, 5)) {
      const st = await getRun(this.cfg, token, this.deps.fetch, runId);
      if (!st) continue;
      if (st.status === 'completed') finished.push(...ns);
      else running.push(...ns);
    }
    if (running.length) await this.coord().touchAudio(num, running, now);
    if (!finished.length) return { failed: [] };
    let fresh = batches;
    try {
      const m = await this.manifestText(num, 0);
      fresh = readBatches(JSON.parse(m.body)) ?? batches;
    } catch {
      /* zostaje manifest z wywołania */
    }
    const audio = new Map(fresh.map((b) => [b.n, b.audio]));
    const done = finished.filter((n) => audio.get(n) === 'ready');
    const notReady = finished.filter((n) => audio.get(n) !== 'ready');
    if (done.length) await this.coord().audioDone(num, done);
    if (!notReady.length) return { failed: [] };
    const r = await this.coord().markAudioFailed(num, notReady, now, this.cfg.maxAttempts);
    return { failed: r.failed };
  }

  /** Status audio batcha wg manifestu (brak pola przy gotowym tekście = pending; brak batcha = unknown). */
  private async audioStatusOf(
    num: string,
    n: number,
  ): Promise<{ status: string; batch_status: string | null; requested: boolean }> {
    let b: ManifestBatch | undefined;
    try {
      const m = await this.manifestText(num);
      b = readBatches(JSON.parse(m.body))?.find((x) => x.n === n);
    } catch {
      /* brak manifestu albo błąd — unknown */
    }
    let requested = false;
    try {
      const st = await this.coord().audioState(
        num,
        this.deps.now(),
        this.cfg.audioLockTtlMs,
        this.cfg.failedHoldMs,
      );
      requested = st.in_flight.includes(n);
    } catch {
      /* diagnostyka */
    }
    return {
      status: b ? (b.audio ?? 'pending') : 'unknown',
      batch_status: b ? String(b.status) : null,
      requested,
    };
  }

  /** book_audio_meta: books/<num>/audio/NNN.json z gałęzi wyników; brak = audio_not_ready (+ status z manifestu). */
  async audioMeta(
    num: string,
    n: unknown,
    maxAgeMs = this.cfg.audioMetaCacheMs,
  ): Promise<{ meta: AudioMeta; etag: string | null; n: number }> {
    const nn = batchNumber(n);
    const f = await this.fetchFile(audioPath(num, nn), maxAgeMs);
    if (!f) {
      const st = await this.audioStatusOf(num, nn);
      throw new ServiceError('audio_not_ready', 409, 'Audio tego batcha nie jest jeszcze gotowe.', {
        book: num,
        n: nn,
        ...st,
      });
    }
    let meta: unknown;
    try {
      meta = JSON.parse(f.body);
    } catch {
      throw new ServiceError('audio_meta_invalid', 502, 'Metadane audio nie są poprawnym JSON-em.');
    }
    const problem = metaProblem(meta, num, nn);
    if (problem)
      throw new ServiceError('audio_meta_invalid', 502, 'Metadane audio niezgodne z kontraktem.', {
        field: problem,
      });
    // Szybki start (partial: true): tymczasowe metadane kilku zdań, które scalanie wkrótce podmieni na pełne —
    // nie trzymamy ich w cache, żeby pełne metadane były widoczne od razu po publikacji.
    if ((meta as AudioMeta).partial === true) invalidate(audioPath(num, nn));
    return { meta: meta as AudioMeta, etag: f.etag, n: nn };
  }

  /**
   * book_audio: bajty [from, to) assetu MP3 z GitHub Release, maks. MCP_AUDIO_CHUNK_BYTES na wywołanie
   * (to przycinane do końca pliku i do limitu kawałka). ETag stały dla wersji assetu.
   */
  async audioBytes(num: string, n: unknown, fromRaw: unknown, toRaw: unknown) {
    const from = fromRaw === undefined ? 0 : fromRaw;
    if (typeof from !== 'number' || !Number.isInteger(from) || from < 0)
      throw new ServiceError('bad_range', 400, 'Niepoprawne from (liczba całkowita ≥ 0).');
    if (
      toRaw !== undefined &&
      toRaw !== null &&
      (typeof toRaw !== 'number' || !Number.isInteger(toRaw) || toRaw <= from)
    )
      throw new ServiceError('bad_range', 400, 'Niepoprawne to (liczba całkowita > from).');
    const first = await this.audioMeta(num, n);
    const nn = first.n;
    let meta = first.meta;
    const token = this.token();
    const now = this.deps.now();
    const find = (maxAge: number) =>
      findAsset(this.cfg, token, this.deps.fetch, meta.release, meta.asset, maxAge, now).catch(
        (e: unknown) => {
          throw ghError(e);
        },
      );
    let a = await find(this.cfg.audioMetaCacheMs);
    if (!a || a.size !== meta.bytes) a = await find(0);
    if (a && a.size !== meta.bytes) {
      // asset podmieniony (regeneracja) — może metadane w cache są starsze
      invalidate(audioPath(num, nn));
      meta = (await this.audioMeta(num, nn, 0)).meta;
    }
    if (!a)
      throw new ServiceError('audio_asset_missing', 502, 'Brak pliku audio w GitHub Release.', {
        release: meta.release,
        asset: meta.asset,
      });
    if (a.size !== meta.bytes)
      throw new ServiceError(
        'audio_stale',
        409,
        'Plik audio i metadane mają różne wersje (trwa regeneracja?) — pobierz metadane ponownie.',
        { asset_bytes: a.size, meta_bytes: meta.bytes },
      );
    const total = a.size;
    if (from > total)
      throw new ServiceError('bad_range', 400, 'from poza końcem pliku.', { total });
    const want = typeof toRaw === 'number' ? toRaw : from + this.cfg.mcpAudioChunkBytes;
    const to = Math.min(want, from + this.cfg.mcpAudioChunkBytes, total);
    let bytes: Uint8Array;
    try {
      bytes = (await assetBytes(this.cfg, token, this.deps.fetch, a, from, to, now)).bytes;
    } catch (e) {
      throw ghError(e);
    }
    return {
      book: num,
      n: nn,
      from,
      to,
      total,
      data_b64: toBase64(bytes),
      etag: assetEtag(a),
    };
  }

  /** book_audio_status: audio wszystkich batchy książki + blokady Workera + dzienny limit audio. */
  async audioStatus(num: string) {
    const m = await this.manifestText(num);
    let bs: ManifestBatch[] | null = null;
    try {
      bs = readBatches(JSON.parse(m.body));
    } catch {
      throw new ServiceError('manifest_invalid', 502, 'Manifest nie jest poprawnym JSON-em.');
    }
    if (!bs) throw new ServiceError('manifest_no_batches', 409, 'Manifest nie ma listy batches.');
    await this.checkAudioRuns(num, bs).catch(() => undefined);
    const now = this.deps.now();
    const st = await this.coord().audioState(
      num,
      now,
      this.cfg.audioLockTtlMs,
      this.cfg.failedHoldMs,
    );
    const snap = await this.coord().snapshot(num, now, this.cfg.estUsdPerBatch);
    const batches = bs.map((b) => ({
      n: b.n,
      status: b.status,
      audio: b.audio ?? 'pending',
      ...(typeof b.audio_bytes === 'number' ? { audio_bytes: b.audio_bytes } : {}),
    }));
    return {
      book_id: `gutenberg:${num}`,
      enabled: this.cfg.audioEnabled,
      batches,
      audio_ready: batches.filter((b) => b.audio === 'ready').length,
      batches_total: batches.length,
      worker: st,
      usage: {
        day: snap.usage.day,
        audio_batches: snap.usage.audio_batches,
        max_audio_batches_per_day: this.cfg.maxAudioBatchesPerDay,
      },
    };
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
  /** przeskok: czytelnik w batchu k za frontem gotowych batchy (front = najwyższe m z 1..m ready) */
  jump?: { front: number };
  /** z okna: batche wstrzymane po MAX_ATTEMPTS nieudanych przebiegach (status failed, FAILED_HOLD_SECONDS) */
  failed_batches: number[];
  /** batche ponowione automatycznie w tym wywołaniu po nieudanym runie */
  retried?: number[];
  /** audio Kokoro (tylko gdy AUDIO_ENABLED) */
  audio?: AudioProgress;
}

export interface AudioProgress {
  /** batche, których audio zlecono razem z tekstem (book.yml, audio=true) */
  with_text: number[];
  /** batche uzupełniane przez audio.yml w tym wywołaniu */
  requested: number[];
  runs: { range: string; run_id: string | null }[];
  failed: { range: string; error: string }[];
  in_progress: number[];
  deferred: number[];
  failed_batches: number[];
  limited: string | null;
  /** tryb „cała książka”: batche z gotowym tekstem czekające na audio (kolejność od czytelnika) i powód czekania */
  whole_book?: { queued: number[]; limited: string | null };
}

/** „Czytaj dalej”: audio batcha z pozycją czytelnika i następnego. */
export interface ResumeAudio {
  /** batch z pozycją (0 -> 1) i następny, o ile są w manifeście */
  targets: number[];
  /** z targets: audio, które aplikacja zagra (manifest ready albo pełne metadane) */
  ready: number[];
  /** z targets: tekst jeszcze niegotowy (audio zleci book.yml razem z tekstem przy czytaniu) */
  text_pending: number[];
  requested: number[];
  runs: { range: string; run_id: string | null }[];
  failed: { range: string; error: string }[];
  in_progress: number[];
  deferred: number[];
  failed_batches: number[];
  limited: string | null;
}

export interface ResumeTickItem {
  book: string;
  k: number;
  targets: number[];
  ready: number[];
  requested: number[];
  in_progress?: number[];
  limited?: string;
  failed_batches?: number[];
  error?: string;
}

function emptyAudio(): AudioProgress {
  return {
    with_text: [],
    requested: [],
    runs: [],
    failed: [],
    in_progress: [],
    deferred: [],
    failed_batches: [],
    limited: null,
  };
}

function batchNumber(n: unknown): number {
  const nn = typeof n === 'string' && /^\d{1,3}$/.test(n) ? Number(n) : n;
  if (typeof nn !== 'number' || !Number.isInteger(nn) || nn < 1 || nn > 999)
    throw new ServiceError('bad_batch', 400, 'Niepoprawny numer batcha (1–999).');
  return nn;
}

function ghError(e: unknown): unknown {
  if (e instanceof GitHubError) {
    if (e.code === 'audio_asset_missing')
      return new ServiceError(e.code, 502, 'Brak pliku audio w GitHub Release.', {
        status: e.status,
      });
    return new ServiceError(e.code, 502, 'GitHub nie odpowiedział poprawnie.', {
      status: e.status,
    });
  }
  return e;
}
