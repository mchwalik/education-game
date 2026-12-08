import { DurableObject } from 'cloudflare:workers';
import { toRanges } from './plan';

/**
 * Jeden obiekt Durable Object („global”) = jedno miejsce prawdy dla:
 *  - blokady przed podwójnym uruchomieniem tego samego batcha (tabela requests),
 *  - dziennych limitów uruchomień i kosztu (tabela daily, doba UTC),
 *  - limitów zapytań na minutę (tabela rate).
 * Obiekt przetwarza wywołania po kolei, a każda metoda poniżej wykonuje SQL synchronicznie (bez await),
 * więc dwa równoczesne POST /progress nie zarezerwują tego samego batcha dwa razy.
 * Magazyn SQLite — jedyny dostępny w planie Workers Free
 * (https://developers.cloudflare.com/durable-objects/platform/pricing/).
 */

export interface ReserveOptions {
  now: number;
  lockTtlMs: number;
  /** jak długo batch „failed” (po ostatniej próbie) nie jest zlecany ponownie */
  failedHoldMs?: number;
  maxPerCall: number;
  maxBatchesPerDay: number;
  maxDispatchesPerDay: number;
  maxUsdPerDay: number;
  estUsdPerBatch: number;
}

export interface ReserveResult {
  /** batche zarezerwowane w tym wywołaniu (do uruchomienia) */
  reserved: number[];
  /** to samo jako zakresy — jeden zakres = jedno uruchomienie workflow */
  ranges: string[];
  /** batche już wysłane wcześniej (blokada jeszcze ważna) */
  inFlight: number[];
  /** batche pominięte przez limity */
  deferred: number[];
  /** batche wstrzymane po nieudanych próbach (status failed) */
  failed: number[];
  limited: null | 'per_call' | 'daily_batches' | 'daily_usd' | 'daily_dispatches';
  usage: DailyUsage;
}

/** Limity nowych tytułów (publiczne API /p/v1): na urządzenie, na IP i globalnie, na dobę UTC. */
export interface TitleLimits {
  perDevice: number;
  perIp: number;
  global: number;
}

export type TitleReserve =
  | { ok: true; charged: boolean }
  | {
      ok: false;
      code: 'limit_device_new_titles' | 'limit_ip_new_titles' | 'limit_global_new_titles';
    };

export interface TitleUsage {
  device: number;
  ip: number;
  global: number;
}

/** Wiersz podręcznego katalogu lektur (publiczne API: /p/v1/catalog). */
export type CatalogRow = {
  book: string;
  title: string;
  author: string;
  ready: number;
  total: number;
  pct: number;
  checked: number;
};

/** Po tylu dobach UTC wpisy zleconych tytułów (urządzenie/IP) są usuwane — ochrona danych. */
export const TITLES_RETENTION_DAYS = 2;

export interface DailyUsage {
  day: string;
  batches: number;
  dispatches: number;
  est_usd: number;
  /** batche audio zlecone dziś (book.yml z audio=true + audio.yml) — osobny limit MAX_AUDIO_BATCHES_PER_DAY */
  audio_batches: number;
}

export interface ReserveAudioOptions {
  now: number;
  lockTtlMs: number;
  failedHoldMs: number;
  maxPerCall: number;
  maxAudioPerDay: number;
  /** true = wszystkie kandydaty albo żaden (audio razem z tekstem w jednym runie book.yml) */
  allOrNothing?: boolean;
  /**
   * Tryb „cała książka”: najwyżej tyle batchy audio zleconych naraz (wszystkie książki, blokada jeszcze ważna) —
   * limit równoległych jobów konta GitHub. Brak = bez limitu (okno czytelnika ma zawsze pierwszeństwo).
   */
  maxInFlight?: number;
}

export interface ReserveAudioResult {
  reserved: number[];
  ranges: string[];
  inFlight: number[];
  deferred: number[];
  failed: number[];
  limited: null | 'per_call' | 'daily_audio' | 'in_flight';
}

export interface AudioSettleItem {
  range: string;
  batches: number[];
  ok: boolean;
  runId?: string | null;
  /** który workflow wytwarza audio: book.yml (razem z tekstem) albo audio.yml (uzupełnienie) */
  via: 'book' | 'audio';
}

export interface SettleItem {
  range: string;
  batches: number[];
  ok: boolean;
  runId?: string | null;
}

export interface RateKey {
  key: string;
  limit: number;
}

export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export class Coordinator extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS requests (
        book TEXT NOT NULL, n INTEGER NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL,
        run_id TEXT, range TEXT, PRIMARY KEY (book, n));
      CREATE TABLE IF NOT EXISTS daily (
        day TEXT PRIMARY KEY, batches INTEGER NOT NULL DEFAULT 0, dispatches INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS rate (
        bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, minute INTEGER NOT NULL);
    `);
    // 04.12.2026: audio Kokoro — osobne blokady i osobny licznik dzienny (niezależny od limitu USD modelu)
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS audio_requests (
        book TEXT NOT NULL, n INTEGER NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL,
        run_id TEXT, range TEXT, via TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        checked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (book, n));
      CREATE TABLE IF NOT EXISTS audio_books (
        book TEXT PRIMARY KEY, k INTEGER NOT NULL, at INTEGER NOT NULL);
    `);
    // 04.12.2026 „Czytaj dalej”: zapamiętana pozycja czytelnika KAŻDEJ książki (bez wygasania) — cron pilnuje gotowego
    // audio batcha z tą pozycją i następnego; ok_k/ok_at = ostatnie sprawdzenie, w którym oba były gotowe
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS reader_books (
        book TEXT PRIMARY KEY, sid TEXT, at INTEGER NOT NULL,
        ok_sid TEXT, ok_at INTEGER NOT NULL DEFAULT 0);
    `);
    // publiczne API /p/v1 (04.12.2026): zlecone NOWE tytuły (doba UTC) i podręczny katalog lektur
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS titles (
        day TEXT NOT NULL, book TEXT NOT NULL, device TEXT NOT NULL, ip TEXT NOT NULL,
        PRIMARY KEY (day, book, device));
      CREATE INDEX IF NOT EXISTS titles_ip ON titles (day, ip);
      CREATE TABLE IF NOT EXISTS catalog (
        book TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, ready INTEGER NOT NULL,
        total INTEGER NOT NULL, pct REAL NOT NULL, checked INTEGER NOT NULL);
    `);
    try {
      this.sql.exec('ALTER TABLE daily ADD COLUMN audio_batches INTEGER NOT NULL DEFAULT 0');
    } catch {
      /* kolumna już jest */
    }
    // migracja 03.12.2026: liczba prób (auto-ponowienie nieudanego przebiegu) i czas ostatniego sprawdzenia runu
    for (const col of [
      'attempts INTEGER NOT NULL DEFAULT 0',
      'checked INTEGER NOT NULL DEFAULT 0',
    ]) {
      try {
        this.sql.exec(`ALTER TABLE requests ADD COLUMN ${col}`);
      } catch {
        /* kolumna już jest */
      }
    }
  }

  /**
   * Wysłane batche z run_id do sprawdzenia w GitHubie (najwyżej raz na checkEveryMs na batch; ostatnie 6 h).
   * Oznacza je jako sprawdzane teraz.
   */
  runsToCheck(book: string, now: number, checkEveryMs: number): { n: number; run_id: string }[] {
    const rows = this.sql
      .exec<{ n: number; run_id: string }>(
        `SELECT n, run_id FROM requests WHERE book = ? AND status = 'dispatched' AND run_id IS NOT NULL
         AND at > ? AND checked < ? ORDER BY n`,
        book,
        now - 6 * 3_600_000,
        now - checkEveryMs,
      )
      .toArray();
    for (const r of rows)
      this.sql.exec('UPDATE requests SET checked = ? WHERE book = ? AND n = ?', now, book, r.n);
    return rows;
  }

  /** Przebieg wciąż trwa: przedłuż blokadę (krótki LOCK_TTL nie wyśle drugi raz batcha z trwającego runu). */
  touch(book: string, ns: number[], now: number): void {
    for (const n of ns)
      this.sql.exec(
        "UPDATE requests SET at = ? WHERE book = ? AND n = ? AND status = 'dispatched'",
        now,
        book,
        n,
      );
  }

  /**
   * Przebieg zakończony, a batch niegotowy: zwolnij blokadę natychmiast. Próba < maxAttempts -> status „retry”
   * (wolny do ponownego zlecenia), inaczej „failed” (blokuje przez failedHoldMs, widoczne w aplikacji).
   */
  markFailed(
    book: string,
    ns: number[],
    now: number,
    maxAttempts: number,
  ): { retry: number[]; failed: number[] } {
    const retry: number[] = [];
    const failed: number[] = [];
    for (const n of ns) {
      const r = this.sql
        .exec<{ attempts: number; status: string }>(
          'SELECT attempts, status FROM requests WHERE book = ? AND n = ?',
          book,
          n,
        )
        .toArray()[0];
      if (!r || r.status !== 'dispatched') continue;
      const attempts = r.attempts + 1;
      const st = attempts >= maxAttempts ? 'failed' : 'retry';
      this.sql.exec(
        'UPDATE requests SET status = ?, attempts = ?, at = ? WHERE book = ? AND n = ?',
        st,
        attempts,
        now,
        book,
        n,
      );
      (st === 'failed' ? failed : retry).push(n);
    }
    return { retry, failed };
  }

  /** Batche ze statusem „failed” jeszcze w okresie wstrzymania. */
  failedBatches(book: string, now: number, failedHoldMs: number): number[] {
    return this.sql
      .exec<{ n: number }>(
        "SELECT n FROM requests WHERE book = ? AND status = 'failed' AND at > ? ORDER BY n",
        book,
        now - failedHoldMs,
      )
      .toArray()
      .map((r) => r.n);
  }

  /** Limity zapytań: stałe okno minutowe. Zwraca ok=false, gdy którykolwiek klucz przekroczył limit. */
  rateCheck(keys: RateKey[], now: number): { ok: boolean; retryAfter: number } {
    const minute = Math.floor(now / 60000);
    this.sql.exec('DELETE FROM rate WHERE minute < ?', minute - 1);
    let ok = true;
    for (const k of keys) {
      if (k.limit <= 0) continue;
      const bucket = `${k.key}:${minute}`;
      const row = this.sql
        .exec<{ count: number }>('SELECT count FROM rate WHERE bucket = ?', bucket)
        .toArray()[0];
      const count = (row?.count ?? 0) + 1;
      if (count > k.limit) ok = false;
      this.sql.exec(
        'INSERT INTO rate (bucket, count, minute) VALUES (?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET count = excluded.count',
        bucket,
        count,
        minute,
      );
    }
    return { ok, retryAfter: ok ? 0 : 60 - Math.floor((now % 60000) / 1000) };
  }

  private usage(day: string, est: number): DailyUsage {
    const r = this.sql
      .exec<{ batches: number; dispatches: number; audio_batches: number }>(
        'SELECT batches, dispatches, audio_batches FROM daily WHERE day = ?',
        day,
      )
      .toArray()[0];
    const batches = r?.batches ?? 0;
    return {
      day,
      batches,
      dispatches: r?.dispatches ?? 0,
      est_usd: Math.round(batches * est * 100) / 100,
      audio_batches: r?.audio_batches ?? 0,
    };
  }

  // ---------------- audio ----------------

  /**
   * Rezerwuje batche audio (idempotentnie): blokada AUDIO_LOCK_TTL, wstrzymanie po porażkach, dzienny limit audio.
   * Nie dotyka limitów tekstu (batches/dispatches/USD).
   */
  reserveAudio(book: string, candidates: number[], o: ReserveAudioOptions): ReserveAudioResult {
    const day = utcDay(o.now);
    const cands = [...new Set(candidates)].filter((n) => Number.isInteger(n) && n > 0);
    const inFlight: number[] = [];
    const free: number[] = [];
    const failed: number[] = [];
    for (const n of cands) {
      const r = this.sql
        .exec<{ status: string; at: number }>(
          'SELECT status, at FROM audio_requests WHERE book = ? AND n = ?',
          book,
          n,
        )
        .toArray()[0];
      if (
        r &&
        (r.status === 'dispatching' || r.status === 'dispatched') &&
        r.at > o.now - o.lockTtlMs
      )
        inFlight.push(n);
      else if (r && r.status === 'failed' && r.at > o.now - o.failedHoldMs) failed.push(n);
      else free.push(n);
    }
    const used = this.usage(day, 0).audio_batches;
    let limited: ReserveAudioResult['limited'] = null;
    let allowed = free.length;
    if (allowed > o.maxPerCall) {
      allowed = o.maxPerCall;
      limited = 'per_call';
    }
    const left = Math.max(0, o.maxAudioPerDay - used);
    if (allowed > left) {
      allowed = left;
      limited = 'daily_audio';
    }
    if (o.maxInFlight !== undefined) {
      const leftFlight = Math.max(0, o.maxInFlight - this.audioInFlightAll(o.now, o.lockTtlMs));
      if (allowed > leftFlight) {
        allowed = leftFlight;
        limited = 'in_flight';
      }
    }
    if (o.allOrNothing && (allowed < free.length || inFlight.length || failed.length)) allowed = 0;
    const chosen = free.slice(0, allowed);
    for (const n of chosen) {
      this.sql.exec(
        `INSERT INTO audio_requests (book, n, status, at, run_id, range, via) VALUES (?, ?, 'dispatching', ?, NULL, NULL, NULL)
         ON CONFLICT(book, n) DO UPDATE SET status = 'dispatching', at = excluded.at, run_id = NULL, range = NULL,
         via = NULL, checked = 0`,
        book,
        n,
        o.now,
      );
    }
    if (chosen.length)
      this.sql.exec(
        `INSERT INTO daily (day, batches, dispatches, audio_batches) VALUES (?, 0, 0, ?)
         ON CONFLICT(day) DO UPDATE SET audio_batches = audio_batches + excluded.audio_batches`,
        day,
        chosen.length,
      );
    const deferred = free.filter((n) => !chosen.includes(n));
    return {
      reserved: chosen,
      ranges: toRanges(chosen),
      inFlight,
      deferred,
      failed,
      limited: deferred.length ? limited : null,
    };
  }

  /** Liczba batchy audio zleconych i niezakończonych (wszystkie książki; blokada ważna, nie z „przyszłości”). */
  audioInFlightAll(now: number, lockTtlMs: number): number {
    const r = this.sql
      .exec<{ c: number }>(
        `SELECT COUNT(*) AS c FROM audio_requests WHERE status IN ('dispatching', 'dispatched') AND at > ? AND at <= ?`,
        now - lockTtlMs,
        now,
      )
      .toArray()[0];
    return r?.c ?? 0;
  }

  /**
   * Tryb „cała książka”: zapamiętaj książkę i miejsce czytelnika (k) — cron Workera dokończy audio, gdy aplikacja
   * jest zamknięta. Wpis wygasa po AUDIO_WHOLE_BOOK_HOURS od ostatniego postępu.
   */
  wantWholeBook(book: string, k: number, now: number): void {
    this.sql.exec(
      `INSERT INTO audio_books (book, k, at) VALUES (?, ?, ?)
       ON CONFLICT(book) DO UPDATE SET k = excluded.k, at = excluded.at`,
      book,
      k,
      now,
    );
  }

  /** Książki do dokończenia audio przez cron (postęp nie starszy niż maxAgeMs), najświeższe najpierw. */
  wholeBooks(now: number, maxAgeMs: number, limit: number): { book: string; k: number }[] {
    this.sql.exec('DELETE FROM audio_books WHERE at < ?', now - maxAgeMs);
    return this.sql
      .exec<{ book: string; k: number }>(
        'SELECT book, k FROM audio_books WHERE at <= ? ORDER BY at DESC LIMIT ?',
        now,
        limit,
      )
      .toArray();
  }

  /** Książka ma już całe audio (albo nic do zrobienia) — cron przestaje ją odwiedzać. */
  doneWholeBook(book: string): void {
    this.sql.exec('DELETE FROM audio_books WHERE book = ?', book);
  }

  // ---------------- „Czytaj dalej”: pozycja czytelnika ----------------

  /** Pozycja czytelnika (zdanie z postępu). Pusty sid niczego nie nadpisuje. */
  readerSet(book: string, sid: string, now: number): void {
    this.sql.exec(
      `INSERT INTO reader_books (book, sid, at) VALUES (?, ?, ?)
       ON CONFLICT(book) DO UPDATE SET sid = excluded.sid, at = excluded.at`,
      book,
      sid,
      now,
    );
  }

  /** Książki znalezione na gałęzi wyników bez zgłoszonej pozycji: początek książki (sid NULL), na końcu kolejki. */
  readerDiscover(books: string[]): void {
    for (const b of books)
      this.sql.exec(
        'INSERT INTO reader_books (book, sid, at) VALUES (?, NULL, 0) ON CONFLICT(book) DO NOTHING',
        b,
      );
  }

  readerGet(book: string): { sid: string | null; at: number } | null {
    return (
      this.sql
        .exec<{ sid: string | null; at: number }>(
          'SELECT sid, at FROM reader_books WHERE book = ?',
          book,
        )
        .toArray()[0] ?? null
    );
  }

  /**
   * Książki do sprawdzenia przez cron: bez świeżego „ok” dla bieżącej pozycji; najpierw ostatnio czytane
   * (wpisy z „przyszłości” pomijane — zegar testów). Pozycja zmieniona po „ok” = sprawdzenie od razu.
   */
  readerDue(now: number, okMs: number, limit: number): { book: string; sid: string | null }[] {
    return this.sql
      .exec<{ book: string; sid: string | null }>(
        `SELECT book, sid FROM reader_books
         WHERE at <= ? AND NOT (ok_at > ? AND ok_at <= ? AND COALESCE(ok_sid, '') = COALESCE(sid, ''))
         ORDER BY at DESC LIMIT ?`,
        now,
        now - okMs,
        now,
        limit,
      )
      .toArray();
  }

  /** Audio w miejscu czytelnika gotowe (dla tej pozycji). */
  readerOk(book: string, sid: string | null, now: number): void {
    this.sql.exec('UPDATE reader_books SET ok_sid = ?, ok_at = ? WHERE book = ?', sid, now, book);
  }

  /** Po wywołaniu GitHuba: udane -> „dispatched” (z run_id), nieudane -> zwolnienie blokady i zwrot limitu audio. */
  settleAudio(book: string, items: AudioSettleItem[], now: number): number {
    const day = utcDay(now);
    for (const it of items) {
      if (it.ok) {
        for (const n of it.batches)
          this.sql.exec(
            "UPDATE audio_requests SET status = 'dispatched', run_id = ?, range = ?, via = ? WHERE book = ? AND n = ?",
            it.runId ?? null,
            it.range,
            it.via,
            book,
            n,
          );
      } else {
        for (const n of it.batches)
          this.sql.exec(
            "DELETE FROM audio_requests WHERE book = ? AND n = ? AND status = 'dispatching'",
            book,
            n,
          );
        this.sql.exec(
          'UPDATE daily SET audio_batches = MAX(0, audio_batches - ?) WHERE day = ?',
          it.batches.length,
          day,
        );
      }
    }
    return this.usage(day, 0).audio_batches;
  }

  /** Zlecone audio z run_id do sprawdzenia w GitHubie (najwyżej raz na checkEveryMs; ostatnie 12 h). */
  audioRunsToCheck(
    book: string,
    now: number,
    checkEveryMs: number,
  ): { n: number; run_id: string }[] {
    const rows = this.sql
      .exec<{ n: number; run_id: string }>(
        `SELECT n, run_id FROM audio_requests WHERE book = ? AND status = 'dispatched' AND run_id IS NOT NULL
         AND at > ? AND checked < ? ORDER BY n`,
        book,
        now - 12 * 3_600_000,
        now - checkEveryMs,
      )
      .toArray();
    for (const r of rows)
      this.sql.exec(
        'UPDATE audio_requests SET checked = ? WHERE book = ? AND n = ?',
        now,
        book,
        r.n,
      );
    return rows;
  }

  touchAudio(book: string, ns: number[], now: number): void {
    for (const n of ns)
      this.sql.exec(
        "UPDATE audio_requests SET at = ? WHERE book = ? AND n = ? AND status = 'dispatched'",
        now,
        book,
        n,
      );
  }

  /** Run zakończony, a audio niegotowe: < maxAttempts -> „retry” (wolne), inaczej „failed” (wstrzymane). */
  markAudioFailed(
    book: string,
    ns: number[],
    now: number,
    maxAttempts: number,
  ): { retry: number[]; failed: number[] } {
    const retry: number[] = [];
    const failed: number[] = [];
    for (const n of ns) {
      const r = this.sql
        .exec<{ attempts: number; status: string }>(
          'SELECT attempts, status FROM audio_requests WHERE book = ? AND n = ?',
          book,
          n,
        )
        .toArray()[0];
      if (!r || r.status !== 'dispatched') continue;
      const attempts = r.attempts + 1;
      const st = attempts >= maxAttempts ? 'failed' : 'retry';
      this.sql.exec(
        'UPDATE audio_requests SET status = ?, attempts = ?, at = ? WHERE book = ? AND n = ?',
        st,
        attempts,
        now,
        book,
        n,
      );
      (st === 'failed' ? failed : retry).push(n);
    }
    return { retry, failed };
  }

  /** Audio gotowe w manifeście: wyczyść licznik prób (kolejna regeneracja zaczyna od zera). */
  audioDone(book: string, ns: number[]): void {
    for (const n of ns)
      this.sql.exec(
        "DELETE FROM audio_requests WHERE book = ? AND n = ? AND status IN ('dispatched', 'retry', 'failed')",
        book,
        n,
      );
  }

  audioState(
    book: string,
    now: number,
    lockTtlMs: number,
    failedHoldMs: number,
  ): { in_flight: number[]; failed: number[] } {
    const rows = this.sql
      .exec<{ n: number; status: string; at: number }>(
        'SELECT n, status, at FROM audio_requests WHERE book = ? ORDER BY n',
        book,
      )
      .toArray();
    return {
      in_flight: rows
        .filter(
          (r) =>
            (r.status === 'dispatching' || r.status === 'dispatched') && r.at > now - lockTtlMs,
        )
        .map((r) => r.n),
      failed: rows
        .filter((r) => r.status === 'failed' && r.at > now - failedHoldMs)
        .map((r) => r.n),
    };
  }

  /** Rezerwuje batche do uruchomienia (idempotentnie) i nalicza dzienne limity. */
  reserve(book: string, candidates: number[], o: ReserveOptions): ReserveResult {
    const day = utcDay(o.now);
    this.sql.exec('DELETE FROM daily WHERE day < ?', utcDay(o.now - 7 * 86400000));
    const cands = [...new Set(candidates)]
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b);
    const inFlight: number[] = [];
    const free: number[] = [];
    const failedHeld: number[] = [];
    for (const n of cands) {
      const r = this.sql
        .exec<{ status: string; at: number }>(
          'SELECT status, at FROM requests WHERE book = ? AND n = ?',
          book,
          n,
        )
        .toArray()[0];
      if (
        r &&
        (r.status === 'dispatching' || r.status === 'dispatched') &&
        r.at > o.now - o.lockTtlMs
      )
        inFlight.push(n);
      else if (r && r.status === 'failed' && r.at > o.now - (o.failedHoldMs ?? 6 * 3_600_000))
        failedHeld.push(n);
      else free.push(n);
    }
    const u = this.usage(day, o.estUsdPerBatch);
    let limited: ReserveResult['limited'] = null;
    let allowed = free.length;
    if (allowed > o.maxPerCall) {
      allowed = o.maxPerCall;
      limited = 'per_call';
    }
    const leftBatches = Math.max(0, o.maxBatchesPerDay - u.batches);
    if (allowed > leftBatches) {
      allowed = leftBatches;
      limited = 'daily_batches';
    }
    if (o.estUsdPerBatch > 0) {
      const leftUsd = Math.max(
        0,
        Math.floor((o.maxUsdPerDay + 1e-9) / o.estUsdPerBatch) - u.batches,
      );
      if (allowed > leftUsd) {
        allowed = leftUsd;
        limited = 'daily_usd';
      }
    }
    let chosen = free.slice(0, allowed);
    const leftDispatches = Math.max(0, o.maxDispatchesPerDay - u.dispatches);
    while (chosen.length && toRanges(chosen).length > leftDispatches) {
      chosen = chosen.slice(0, -1);
      limited = 'daily_dispatches';
    }
    const ranges = toRanges(chosen);
    const deferred = free.filter((n) => !chosen.includes(n));
    if (chosen.length) {
      for (const n of chosen) {
        this.sql.exec(
          `INSERT INTO requests (book, n, status, at, run_id, range) VALUES (?, ?, 'dispatching', ?, NULL, NULL)
           ON CONFLICT(book, n) DO UPDATE SET status = 'dispatching', at = excluded.at, run_id = NULL, range = NULL,
           checked = 0`,
          book,
          n,
          o.now,
        );
      }
      this.sql.exec(
        `INSERT INTO daily (day, batches, dispatches) VALUES (?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET batches = batches + excluded.batches, dispatches = dispatches + excluded.dispatches`,
        day,
        chosen.length,
        ranges.length,
      );
    }
    return {
      reserved: chosen,
      ranges,
      inFlight,
      deferred,
      failed: failedHeld,
      limited: deferred.length ? limited : null,
      usage: this.usage(day, o.estUsdPerBatch),
    };
  }

  /** Po wywołaniu GitHuba: udane -> „dispatched”, nieudane -> zwolnienie blokady i zwrot limitu dziennego. */
  settle(book: string, items: SettleItem[], now: number): void {
    const day = utcDay(now);
    for (const it of items) {
      if (it.ok) {
        for (const n of it.batches) {
          this.sql.exec(
            "UPDATE requests SET status = 'dispatched', run_id = ?, range = ? WHERE book = ? AND n = ?",
            it.runId ?? null,
            it.range,
            book,
            n,
          );
        }
      } else {
        for (const n of it.batches)
          this.sql.exec('DELETE FROM requests WHERE book = ? AND n = ?', book, n);
        this.sql.exec(
          'UPDATE daily SET batches = MAX(0, batches - ?), dispatches = MAX(0, dispatches - 1) WHERE day = ?',
          it.batches.length,
          day,
        );
      }
    }
  }

  /** Czy książka była kiedykolwiek zlecana (ma wpisy w requests). */
  bookStarted(book: string): boolean {
    return (
      this.sql.exec('SELECT 1 FROM requests WHERE book = ? LIMIT 1', book).toArray().length > 0
    );
  }

  /** Numery książek, które Worker kiedykolwiek zlecał (do katalogu). */
  knownBooks(): string[] {
    return this.sql
      .exec<{ book: string }>('SELECT DISTINCT book FROM requests ORDER BY book')
      .toArray()
      .map((r) => r.book);
  }

  /**
   * Rezerwuje limit NOWEGO tytułu (doba UTC): na urządzenie, na IP i globalnie (liczone w tytułach, nie w
   * żądaniach). Powtórzenie tego samego (urządzenie, tytuł) tego samego dnia jest darmowe (idempotentne);
   * tytuł zlecony już dziś przez kogoś innego nie zwiększa licznika globalnego ani licznika tego IP, jeśli IP
   * go już ma. Wywołanie jest synchroniczne, więc równoległe żądania nie przekroczą limitów.
   */
  reserveTitle(
    book: string,
    device: string,
    ip: string,
    now: number,
    lim: TitleLimits,
  ): TitleReserve {
    const day = utcDay(now);
    this.purgeTitles(now);
    const own = this.sql
      .exec('SELECT 1 FROM titles WHERE day = ? AND book = ? AND device = ?', day, book, device)
      .toArray();
    if (own.length) return { ok: true, charged: false };
    const dev = this.sql
      .exec<{ c: number }>(
        'SELECT COUNT(*) AS c FROM titles WHERE day = ? AND device = ?',
        day,
        device,
      )
      .one().c;
    if (dev >= lim.perDevice) return { ok: false, code: 'limit_device_new_titles' };
    const ipHas =
      this.sql
        .exec('SELECT 1 FROM titles WHERE day = ? AND book = ? AND ip = ? LIMIT 1', day, book, ip)
        .toArray().length > 0;
    if (!ipHas) {
      const n = this.sql
        .exec<{ c: number }>(
          'SELECT COUNT(DISTINCT book) AS c FROM titles WHERE day = ? AND ip = ?',
          day,
          ip,
        )
        .one().c;
      if (n >= lim.perIp) return { ok: false, code: 'limit_ip_new_titles' };
    }
    const globalHas =
      this.sql.exec('SELECT 1 FROM titles WHERE day = ? AND book = ? LIMIT 1', day, book).toArray()
        .length > 0;
    if (!globalHas) {
      const g = this.sql
        .exec<{ c: number }>('SELECT COUNT(DISTINCT book) AS c FROM titles WHERE day = ?', day)
        .one().c;
      if (g >= lim.global) return { ok: false, code: 'limit_global_new_titles' };
    }
    this.sql.exec(
      'INSERT INTO titles (day, book, device, ip) VALUES (?, ?, ?, ?)',
      day,
      book,
      device,
      ip,
    );
    this.scheduleTitlePurge(now);
    return { ok: true, charged: true };
  }

  /**
   * Retencja: wpisy z identyfikatorem urządzenia i adresem IP (już jako skróty, patrz public.ts) starsze niż
   * TITLES_RETENTION_DAYS dób UTC są usuwane przy każdym zapisie oraz alarmem Durable Object.
   * Limity liczą się tylko z bieżącej doby, więc usunięcie starszych nie zmienia ich działania.
   */
  purgeTitles(now: number): void {
    this.sql.exec(
      'DELETE FROM titles WHERE day < ?',
      utcDay(now - TITLES_RETENTION_DAYS * 86400000),
    );
  }

  private scheduleTitlePurge(now: number): void {
    // alarm co ~24 h, dopóki są wpisy; błąd alarmu nie blokuje limitów
    void this.ctx.storage
      .getAlarm()
      .then((a) => (a === null ? this.ctx.storage.setAlarm(now + 86_400_000) : undefined))
      .catch(() => undefined);
  }

  async alarm(): Promise<void> {
    this.purgeTitles(Date.now());
    const left = this.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM titles').one().c;
    if (left > 0) await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
  }

  /** Liczba wierszy w titles, opcjonalnie dla jednego (zahaszowanego) urządzenia — diagnostyka / testy retencji. */
  titleRows(device?: string): number {
    return device
      ? this.sql
          .exec<{ c: number }>('SELECT COUNT(*) AS c FROM titles WHERE device = ?', device)
          .one().c
      : this.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM titles').one().c;
  }

  /** Zwrot limitu, gdy zlecenie nowego tytułu się nie powiodło (nic nie uruchomiono). */
  releaseTitle(book: string, device: string, now: number): void {
    this.sql.exec(
      'DELETE FROM titles WHERE day = ? AND book = ? AND device = ?',
      utcDay(now),
      book,
      device,
    );
  }

  /** Dzisiejsze zużycie limitów nowych tytułów (urządzenie, IP, globalnie). */
  titleUsage(device: string | null, ip: string, now: number): TitleUsage {
    const day = utcDay(now);
    const c = (sql: string, ...a: string[]) => this.sql.exec<{ c: number }>(sql, ...a).one().c;
    return {
      device: device
        ? c('SELECT COUNT(*) AS c FROM titles WHERE day = ? AND device = ?', day, device)
        : 0,
      ip: c('SELECT COUNT(DISTINCT book) AS c FROM titles WHERE day = ? AND ip = ?', day, ip),
      global: c('SELECT COUNT(DISTINCT book) AS c FROM titles WHERE day = ?', day),
    };
  }

  /** Dzisiejsze zużycie dziennych limitów kosztu (bez książki). */
  dailyUsage(now: number, est: number): DailyUsage {
    return this.usage(utcDay(now), est);
  }

  catalogRows(): CatalogRow[] {
    return this.sql.exec<CatalogRow>('SELECT * FROM catalog ORDER BY book').toArray();
  }

  /** Zapisuje odświeżone wpisy katalogu i usuwa książki spoza `keep`. */
  catalogPut(rows: CatalogRow[], keep: string[]): void {
    for (const r of rows)
      this.sql.exec(
        `INSERT INTO catalog (book, title, author, ready, total, pct, checked) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(book) DO UPDATE SET title = excluded.title, author = excluded.author, ready = excluded.ready,
         total = excluded.total, pct = excluded.pct, checked = excluded.checked`,
        r.book,
        r.title,
        r.author,
        r.ready,
        r.total,
        r.pct,
        r.checked,
      );
    const k = new Set(keep);
    for (const r of this.sql.exec<{ book: string }>('SELECT book FROM catalog').toArray())
      if (!k.has(r.book)) this.sql.exec('DELETE FROM catalog WHERE book = ?', r.book);
  }

  /** Podgląd stanu (diagnostyka). */
  snapshot(book: string, now: number, est: number) {
    const rows = this.sql
      .exec<{
        n: number;
        status: string;
        at: number;
        run_id: string | null;
        range: string | null;
        attempts: number;
      }>(
        'SELECT n, status, at, run_id, range, attempts FROM requests WHERE book = ? ORDER BY n',
        book,
      )
      .toArray();
    const audio = this.sql
      .exec<{
        n: number;
        status: string;
        at: number;
        run_id: string | null;
        range: string | null;
        via: string | null;
        attempts: number;
      }>(
        'SELECT n, status, at, run_id, range, via, attempts FROM audio_requests WHERE book = ? ORDER BY n',
        book,
      )
      .toArray();
    return {
      requests: rows.map((r) => ({ ...r, at: new Date(r.at).toISOString() })),
      audio_requests: audio.map((r) => ({ ...r, at: new Date(r.at).toISOString() })),
      usage: this.usage(utcDay(now), est),
    };
  }
}
