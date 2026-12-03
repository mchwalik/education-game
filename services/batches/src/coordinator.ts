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

export interface DailyUsage {
  day: string;
  batches: number;
  dispatches: number;
  est_usd: number;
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

export type CatalogRow = {
  book: string;
  title: string;
  author: string;
  ready: number;
  total: number;
  pct: number;
  checked: number;
};

export type NoteStatus = 'nowa' | 'zrobione';

export interface NoteInput {
  id: string;
  created_at: string;
  screen_id: string;
  screen_name: string;
  text: string;
  /** obiekt kontekstu jako tekst JSON (≤ 4 KB) */
  context: string;
  app_version: string;
  /** data URL zrzutu ekranu albo null */
  shot: string | null;
}

export type NoteAdd =
  | { ok: true; created: boolean; id: string; number: string }
  | { ok: false; code: 'not_owner' }
  | { ok: false; code: 'notes_rate_limited'; retryAfter: number };

export type NoteRow = {
  seq: number;
  id: string;
  received_at: number;
  created_at: string;
  screen_id: string;
  screen_name: string;
  text: string;
  context: string;
  app_version: string;
  shot: string | null;
  status: NoteStatus;
  done_at: number | null;
};

/** Uwaga (bez zrzutu) w postaci dla narzędzi MCP. */
export interface NoteView {
  number: string;
  id: string;
  created_at: string;
  received_at: string;
  screen: { id: string; name: string };
  text: string;
  context: unknown;
  app_version: string;
  status: NoteStatus;
  done_at: string | null;
  has_shot: boolean;
}

/** Uwagi „zrobione” są usuwane po tylu dobach od zmiany statusu (uwagi „nowa” nie wygasają). */
export const NOTES_DONE_RETENTION_DAYS = 90;

export function noteNumber(seq: number): string {
  return `U-P${String(seq).padStart(3, '0')}`;
}

export function noteView(r: NoteRow): NoteView {
  let context: unknown = {};
  try {
    context = JSON.parse(r.context);
  } catch {
    /* zapisany zawsze jako JSON — awaryjnie pusty obiekt */
  }
  return {
    number: noteNumber(r.seq),
    id: r.id,
    created_at: r.created_at,
    received_at: new Date(r.received_at).toISOString(),
    screen: { id: r.screen_id, name: r.screen_name },
    text: r.text,
    context,
    app_version: r.app_version,
    status: r.status,
    done_at: r.done_at === null ? null : new Date(r.done_at).toISOString(),
    has_shot: !!r.shot,
  };
}

/** Ile pełnych dób UTC wstecz (poza bieżącą) trzymamy wpisy z identyfikatorem urządzenia i IP. */
export const TITLES_RETENTION_DAYS = 2;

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
      -- publiczne API /p/v1 (04.12.2026): zlecone NOWE tytuły (doba UTC) i podręczny katalog lektur
      CREATE TABLE IF NOT EXISTS titles (
        day TEXT NOT NULL, book TEXT NOT NULL, device TEXT NOT NULL, ip TEXT NOT NULL,
        PRIMARY KEY (day, book, device));
      CREATE INDEX IF NOT EXISTS titles_ip ON titles (day, ip);
      CREATE TABLE IF NOT EXISTS catalog (
        book TEXT PRIMARY KEY, title TEXT NOT NULL, author TEXT NOT NULL, ready INTEGER NOT NULL,
        total INTEGER NOT NULL, pct REAL NOT NULL, checked INTEGER NOT NULL);
      -- uwagi głosowe właściciela (03.12.2026): numer U-P<seq>, bez retencji 4 dób; usuwane NOTES_DONE_RETENTION_DAYS
      -- po statusie „zrobione”. notes_meta: owner = skrót SHA-256 urządzenia właściciela (TOFU), seq = licznik numerów.
      CREATE TABLE IF NOT EXISTS notes (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, received_at INTEGER NOT NULL, created_at TEXT NOT NULL,
        screen_id TEXT NOT NULL, screen_name TEXT NOT NULL, text TEXT NOT NULL, context TEXT NOT NULL,
        app_version TEXT NOT NULL, shot TEXT, status TEXT NOT NULL DEFAULT 'nowa', done_at INTEGER);
      CREATE INDEX IF NOT EXISTS notes_received ON notes (received_at);
      CREATE TABLE IF NOT EXISTS notes_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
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
      .exec<{ batches: number; dispatches: number }>(
        'SELECT batches, dispatches FROM daily WHERE day = ?',
        day,
      )
      .toArray()[0];
    const batches = r?.batches ?? 0;
    return {
      day,
      batches,
      dispatches: r?.dispatches ?? 0,
      est_usd: Math.round(batches * est * 100) / 100,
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

  // ---------- publiczne API /p/v1 ----------

  /** Czy ktokolwiek już zlecił batche tej książki (wiersz w requests) — wtedy koszt startu jest wspólny. */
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
   * Retencja (Data safety): wpisy z identyfikatorem urządzenia i adresem IP (już w postaci skrótów — patrz
   * public.ts) starsze niż TITLES_RETENTION_DAYS dób UTC są usuwane przy każdym zapisie oraz alarmem DO.
   * Limity liczą się tylko z bieżącej doby, więc usunięcie starszych nie zmienia ich działania.
   */
  purgeTitles(now: number): void {
    this.sql.exec(
      'DELETE FROM titles WHERE day < ?',
      utcDay(now - TITLES_RETENTION_DAYS * 86400000),
    );
  }

  private scheduleTitlePurge(now: number): void {
    // alarm co ~24 h, dopóki są wpisy (bez zapisów nic nie wisi w pamięci); błąd alarmu nie blokuje limitów
    void this.ctx.storage
      .getAlarm()
      .then((a) => (a === null ? this.ctx.storage.setAlarm(now + 86_400_000) : undefined))
      .catch(() => undefined);
  }

  async alarm(): Promise<void> {
    this.purgeTitles(Date.now());
    this.notesPurge(Date.now());
    const left = this.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM titles').one().c;
    const done = this.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM notes WHERE status = 'zrobione'")
      .one().c;
    if (left > 0 || done > 0) await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
  }

  // ---------- uwagi głosowe właściciela (/p/v1/notes + narzędzia MCP notes_*) ----------

  private meta(k: string): string | null {
    return (
      this.sql.exec<{ v: string }>('SELECT v FROM notes_meta WHERE k = ?', k).toArray()[0]?.v ??
      null
    );
  }
  private setMeta(k: string, v: string): void {
    this.sql.exec(
      'INSERT INTO notes_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
      k,
      v,
    );
  }

  /** Czy urządzenie (skrót) jest właścicielem i czy właściciel w ogóle jest ustalony. */
  notesOwner(device: string | null): { owner: boolean; claimed: boolean } {
    const o = this.meta('owner');
    return { owner: o !== null && device !== null && o === device, claimed: o !== null };
  }

  /** Zwalnia właściciela: następne urządzenie wysyłające uwagę zostanie nowym właścicielem (TOFU). */
  notesResetOwner(): { was_claimed: boolean } {
    const was = this.meta('owner') !== null;
    this.sql.exec("DELETE FROM notes_meta WHERE k = 'owner'");
    return { was_claimed: was };
  }

  /**
   * Zapis uwagi — synchronicznie, więc dwa równoczesne POST nie zajmą właściciela dwa razy ani nie zdublują id.
   * Kolejność: właściciel (TOFU: pierwszy zapis zajmuje) -> idempotencja po id -> limit na godzinę -> zapis.
   */
  notesAdd(device: string, n: NoteInput, now: number, perHour: number): NoteAdd {
    const owner = this.meta('owner');
    if (owner !== null && owner !== device) return { ok: false, code: 'not_owner' };
    const dup = this.sql
      .exec<{ seq: number }>('SELECT seq FROM notes WHERE id = ?', n.id)
      .toArray()[0];
    if (dup) {
      if (owner === null) this.setMeta('owner', device);
      return { ok: true, created: false, id: n.id, number: noteNumber(dup.seq) };
    }
    const hour = this.sql
      .exec<{ c: number; first: number | null }>(
        'SELECT COUNT(*) AS c, MIN(received_at) AS first FROM notes WHERE received_at > ? AND received_at <= ?',
        now - 3_600_000,
        now,
      )
      .one();
    if (perHour <= 0 || hour.c >= perHour)
      return {
        ok: false,
        code: 'notes_rate_limited',
        retryAfter: Math.max(1, Math.ceil(((hour.first ?? now) + 3_600_000 - now) / 1000)),
      };
    if (owner === null) this.setMeta('owner', device);
    const seq = Number(this.meta('seq') ?? '0') + 1;
    this.setMeta('seq', String(seq));
    this.sql.exec(
      `INSERT INTO notes (seq, id, received_at, created_at, screen_id, screen_name, text, context, app_version,
       shot, status, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'nowa', NULL)`,
      seq,
      n.id,
      now,
      n.created_at,
      n.screen_id,
      n.screen_name,
      n.text,
      n.context,
      n.app_version,
      n.shot,
    );
    this.notesPurge(now);
    return { ok: true, created: true, id: n.id, number: noteNumber(seq) };
  }

  /** Lista uwag (bez zrzutów), od najstarszej. */
  notesList(status: NoteStatus | 'wszystkie', limit: number, now: number): NoteView[] {
    this.notesPurge(now);
    const cols =
      'seq, id, received_at, created_at, screen_id, screen_name, text, context, app_version, ' +
      'CASE WHEN shot IS NULL THEN NULL ELSE 1 END AS shot, status, done_at';
    const rows =
      status === 'wszystkie'
        ? this.sql.exec<NoteRow>(`SELECT ${cols} FROM notes ORDER BY seq LIMIT ?`, limit)
        : this.sql.exec<NoteRow>(
            `SELECT ${cols} FROM notes WHERE status = ? ORDER BY seq LIMIT ?`,
            status,
            limit,
          );
    return rows.toArray().map(noteView);
  }

  notesCount(): { nowa: number; zrobione: number } {
    const c = (st: string) =>
      this.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM notes WHERE status = ?', st).one().c;
    return { nowa: c('nowa'), zrobione: c('zrobione') };
  }

  /** Pełny rekord (ze zrzutem) po numerze (seq) albo id. */
  notesGet(key: { seq?: number; id?: string }): NoteRow | null {
    const r =
      key.seq !== undefined
        ? this.sql.exec<NoteRow>('SELECT * FROM notes WHERE seq = ?', key.seq)
        : this.sql.exec<NoteRow>('SELECT * FROM notes WHERE id = ?', key.id ?? '');
    return r.toArray()[0] ?? null;
  }

  notesSetStatus(
    key: { seq?: number; id?: string },
    status: NoteStatus,
    now: number,
  ): NoteRow | null {
    const r = this.notesGet(key);
    if (!r) return null;
    const done = status === 'zrobione' ? (r.status === 'zrobione' ? r.done_at : now) : null;
    this.sql.exec('UPDATE notes SET status = ?, done_at = ? WHERE seq = ?', status, done, r.seq);
    if (status === 'zrobione') this.scheduleTitlePurge(now);
    return { ...r, status, done_at: done };
  }

  /** Retencja: uwagi „zrobione” dłużej niż NOTES_DONE_RETENTION_DAYS dób są usuwane (razem ze zrzutem). */
  notesPurge(now: number): void {
    this.sql.exec(
      "DELETE FROM notes WHERE status = 'zrobione' AND done_at IS NOT NULL AND done_at < ?",
      now - NOTES_DONE_RETENTION_DAYS * 86_400_000,
    );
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
    return {
      requests: rows.map((r) => ({ ...r, at: new Date(r.at).toISOString() })),
      usage: this.usage(utcDay(now), est),
    };
  }
}
