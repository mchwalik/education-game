/**
 * Klient synchronizacji: wysyłka kolejki `POST /v1/events` (partie, idempotentnie po `event_id`)
 * i pobieranie `GET /v1/events?since=` z kursorem. Nigdy nie gubi zdarzeń: z kolejki znika tylko to,
 * co serwer potwierdził (zapis albo duplikat) lub co jawnie odłożono jako nieprawidłowe (`parked`).
 *
 * Wygaśnięcie sesji Cloudflare Access: `fetch` z `redirect: 'manual'` dostaje przekierowanie
 * (`opaqueredirect`) albo 401/403, albo stronę HTML zamiast JSON → status `reauth_required`,
 * kolejka nietknięta; po zalogowaniu `resume()` (albo następna synchronizacja) kontynuuje.
 */
import { isEventTs } from '@eg/contracts';
import { requestPersistentStorage, type PersistenceResult } from './persist.ts';
import type { SyncEvent, SyncResult, SyncStatus, SyncStore } from './types.ts';

/** Domyślne wartości zgodne z kontraktem API (`MAX_EVENTS_PER_REQUEST`, `DEFAULT_EVENTS_PAGE`). */
export const DEFAULT_BATCH_SIZE = 100;
export const DEFAULT_PAGE_LIMIT = 200;

export interface RetryPolicy {
  /** Pierwsze odczekanie, ms. */
  baseMs: number;
  maxMs: number;
  factor: number;
  /** Losowy rozrzut względny (0–1) dodawany do odczekania. */
  jitter: number;
  /** Łączna liczba prób `syncOnce` w `syncWithRetry`. */
  maxAttempts: number;
}

/** DO KALIBRACJI na realnej sieci; to wartości startowe, nie pomiary. */
export const DEFAULT_RETRY: RetryPolicy = {
  baseMs: 1000,
  maxMs: 60_000,
  factor: 2,
  jitter: 0.2,
  maxAttempts: 6,
};

export interface SyncClientOptions {
  store: SyncStore;
  /** Prefiks adresu API; pusty = ten sam origin. */
  baseUrl?: string;
  fetch?: typeof fetch;
  batchSize?: number;
  pageLimit?: number;
  retry?: Partial<RetryPolicy>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  onStatus?: (status: SyncStatus) => void;
}

class SyncFailure extends Error {
  constructor(
    readonly reason: NonNullable<SyncResult['reason']>,
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

interface ApiErrorBody {
  error?: string;
  message?: string;
  details?: unknown;
}

export class SyncClient {
  private readonly store: SyncStore;
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private batchSize: number;
  private readonly pageLimit: number;
  private readonly retry: RetryPolicy;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly onStatus?: (s: SyncStatus) => void;
  private inflight: Promise<SyncResult> | null = null;
  private abort = new AbortController();
  private _status: SyncStatus = 'idle';
  private timer: ReturnType<typeof setInterval> | null = null;
  private detach: (() => void) | null = null;
  /** Wynik `storage.persist()` z ostatniego `start()`. */
  persistence: PersistenceResult | null = null;

  constructor(opts: SyncClientOptions) {
    this.store = opts.store;
    this.base = (opts.baseUrl ?? '').replace(/\/$/, '');
    this.fetchFn = opts.fetch ?? ((...a) => globalThis.fetch(...a));
    this.batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
    this.pageLimit = Math.max(1, opts.pageLimit ?? DEFAULT_PAGE_LIMIT);
    this.retry = { ...DEFAULT_RETRY, ...opts.retry };
    this.sleep = opts.sleep ?? defaultSleep;
    this.random = opts.random ?? Math.random;
    this.onStatus = opts.onStatus;
  }

  get status(): SyncStatus {
    return this._status;
  }

  private setStatus(s: SyncStatus) {
    if (this._status === s) return;
    this._status = s;
    this.onStatus?.(s);
  }

  /** Zapisuje zdarzenie lokalnie (log + kolejka). Wysyłka następuje przy najbliższej synchronizacji. */
  async record(event: SyncEvent): Promise<void> {
    if (!event.event_id || !event.device_id || !event.type)
      throw new Error('zdarzenie bez event_id/type/device_id');
    if (!isEventTs(event.ts)) throw new Error(`ts musi być w UTC (Z) z milisekundami: ${event.ts}`);
    await this.store.appendLocal(event);
    if (this.timer) void this.syncWithRetry();
  }

  // ---------------------------------------------------------------------------------------------
  // HTTP
  // ---------------------------------------------------------------------------------------------

  private async call(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await this.fetchFn(this.base + path, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
        redirect: 'manual',
        signal: this.abort.signal,
      });
    } catch (e) {
      if (this.abort.signal.aborted) throw new SyncFailure('aborted', 'zatrzymano', false);
      throw new SyncFailure('offline', `błąd sieci: ${(e as Error).message}`, true);
    }
    // Wygasła sesja Access: przekierowanie na stronę logowania (inny origin) albo 401/403
    if (res.type === 'opaqueredirect' || res.redirected || (res.status >= 300 && res.status < 400))
      throw new SyncFailure('reauth_required', 'przekierowanie na logowanie', false);
    if (res.status === 401 || res.status === 403)
      throw new SyncFailure('reauth_required', `HTTP ${res.status}`, false);
    if (res.status === 429 || res.status === 408 || res.status >= 500) {
      const ra = Number(res.headers.get('retry-after'));
      throw new SyncFailure(
        'server_error',
        `HTTP ${res.status}`,
        true,
        Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined,
      );
    }
    const ct = res.headers.get('content-type') ?? '';
    if (!/json/i.test(ct)) {
      // HTML (strona logowania Access) albo cokolwiek innego zamiast JSON
      throw new SyncFailure(
        /html/i.test(ct) || ct === '' ? 'reauth_required' : 'bad_response',
        `odpowiedź nie jest JSON (${ct || 'brak content-type'})`,
        false,
      );
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new SyncFailure('bad_response', 'niepoprawny JSON', false);
    }
    return { status: res.status, json };
  }

  // ---------------------------------------------------------------------------------------------
  // Wysyłka
  // ---------------------------------------------------------------------------------------------

  private async pushAll(acc: SyncResult): Promise<void> {
    for (;;) {
      const batch = await this.store.pending(this.batchSize);
      if (batch.length === 0) return;
      await this.sendBatch(batch, acc);
    }
  }

  /** Wysyła partię; przy 400/413 izoluje winne zdarzenia zamiast blokować całą kolejkę. */
  private async sendBatch(batch: SyncEvent[], acc: SyncResult): Promise<void> {
    const { status, json } = await this.call('POST', '/v1/events', { events: batch });
    if (status === 200) {
      const r = json as { accepted?: unknown; duplicates?: unknown };
      await this.store.markSent(batch.map((e) => e.event_id));
      const dup = typeof r.duplicates === 'number' ? r.duplicates : 0;
      const acceptedN = typeof r.accepted === 'number' ? r.accepted : batch.length - dup;
      acc.pushed += acceptedN;
      acc.duplicates += dup;
      return;
    }
    const err = (json ?? {}) as ApiErrorBody;
    if (status === 413) {
      if (batch.length > 1) {
        this.batchSize = Math.max(1, Math.floor(batch.length / 2));
        await this.sendHalves(batch, acc);
        return;
      }
      await this.parkAll(batch, `413 ${err.error ?? ''} ${err.message ?? ''}`.trim(), acc);
      return;
    }
    if (status === 400 && (err.error === 'validation_failed' || err.error === 'invalid_body')) {
      const bad = this.badIndexes(err.details, batch.length);
      if (bad.size > 0) {
        await this.parkEntries(
          [...bad].map(([i, r]) => ({ event_id: (batch[i] as SyncEvent).event_id, reason: r })),
          acc,
        );
        return; // reszta partii wróci w następnej iteracji pętli
      }
      if (batch.length > 1) return this.sendHalves(batch, acc);
      await this.parkAll(batch, `400 ${err.error}: ${err.message ?? ''}`.trim(), acc);
      return;
    }
    // inne 4xx (invalid_json, unsupported_media_type...) to błąd klienta, nie zdarzenia — nie odkładamy
    throw new SyncFailure('bad_response', `HTTP ${status} ${err.error ?? ''}`.trim(), false);
  }

  private async sendHalves(batch: SyncEvent[], acc: SyncResult) {
    const mid = Math.ceil(batch.length / 2);
    await this.sendBatch(batch.slice(0, mid), acc);
    await this.sendBatch(batch.slice(mid), acc);
  }

  private badIndexes(details: unknown, n: number): Map<number, string> {
    const out = new Map<number, string>();
    if (!Array.isArray(details)) return out;
    for (const d of details) {
      const x = d as { index?: unknown; field?: unknown; message?: unknown };
      if (typeof x?.index === 'number' && Number.isInteger(x.index) && x.index >= 0 && x.index < n)
        out.set(x.index, `${String(x.field ?? '')} ${String(x.message ?? '')}`.trim());
    }
    return out;
  }

  private async parkAll(events: SyncEvent[], reason: string, acc: SyncResult) {
    await this.parkEntries(
      events.map((e) => ({ event_id: e.event_id, reason })),
      acc,
    );
  }

  private async parkEntries(entries: { event_id: string; reason: string }[], acc: SyncResult) {
    await this.store.park(entries);
    acc.parked += entries.length;
  }

  // ---------------------------------------------------------------------------------------------
  // Pobieranie
  // ---------------------------------------------------------------------------------------------

  private async pullAll(acc: SyncResult): Promise<void> {
    let cursor = await this.store.getCursor();
    for (;;) {
      const { status, json } = await this.call(
        'GET',
        `/v1/events?since=${cursor}&limit=${this.pageLimit}`,
      );
      const r = json as { events?: unknown; next_cursor?: unknown; has_more?: unknown };
      if (
        status !== 200 ||
        !Array.isArray(r.events) ||
        typeof r.next_cursor !== 'number' ||
        typeof r.has_more !== 'boolean'
      )
        throw new SyncFailure(
          'bad_response',
          `nieoczekiwana odpowiedź GET /v1/events (${status})`,
          false,
        );
      const { added } = await this.store.ingestRemote(r.events as SyncEvent[], r.next_cursor);
      acc.pulled += added;
      if (!r.has_more) {
        cursor = r.next_cursor;
        break;
      }
      if (r.next_cursor <= cursor)
        throw new SyncFailure('bad_response', 'kursor nie postąpił mimo has_more', false);
      cursor = r.next_cursor;
    }
    acc.cursor = cursor;
  }

  // ---------------------------------------------------------------------------------------------
  // Przebiegi
  // ---------------------------------------------------------------------------------------------

  /** Jeden przebieg: wyślij całą kolejkę, potem pobierz nowe zdarzenia. Jednoczesne wywołania łączą się. */
  syncOnce(): Promise<SyncResult> {
    if (this.inflight) return this.inflight;
    this.inflight = this.runOnce().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private lastRetryAfterMs: number | undefined;
  private lastFailure: SyncFailure | null = null;

  private async runOnce(): Promise<SyncResult> {
    if (this.abort.signal.aborted) this.abort = new AbortController();
    this.setStatus('syncing');
    const acc: SyncResult = {
      ok: false,
      pushed: 0,
      duplicates: 0,
      parked: 0,
      pulled: 0,
      pendingLeft: 0,
      cursor: 0,
    };
    this.lastRetryAfterMs = undefined;
    this.lastFailure = null;
    try {
      await this.pushAll(acc);
      await this.pullAll(acc);
      acc.ok = true;
      this.setStatus('idle');
    } catch (e) {
      const f =
        e instanceof SyncFailure
          ? e
          : new SyncFailure('bad_response', `błąd lokalny: ${(e as Error).message}`, false);
      this.lastFailure = f;
      this.lastRetryAfterMs = f.retryAfterMs;
      acc.reason = f.reason;
      this.setStatus(
        f.reason === 'reauth_required'
          ? 'reauth_required'
          : f.reason === 'offline'
            ? 'offline'
            : f.reason === 'aborted'
              ? 'idle'
              : 'error',
      );
    }
    acc.pendingLeft = await this.store.pendingCount();
    if (!acc.cursor) acc.cursor = await this.store.getCursor();
    return acc;
  }

  private delayFor(attempt: number): number {
    const exp = Math.min(this.retry.maxMs, this.retry.baseMs * this.retry.factor ** attempt);
    const withJitter = exp * (1 + this.retry.jitter * this.random());
    const floor = this.lastRetryAfterMs ?? 0;
    return Math.min(this.retry.maxMs, Math.max(withJitter, floor));
  }

  /** `syncOnce` z ponawianiem (odczekanie wykładnicze z rozrzutem, `Retry-After`) przy błędach przejściowych. */
  async syncWithRetry(): Promise<SyncResult> {
    let last!: SyncResult;
    for (let attempt = 0; attempt < this.retry.maxAttempts; attempt++) {
      last = await this.syncOnce();
      if (last.ok) return last;
      if (!this.lastFailure?.retryable) return last;
      if (attempt === this.retry.maxAttempts - 1) break;
      this.setStatus('retrying');
      await this.sleep(this.delayFor(attempt), this.abort.signal);
      if (this.abort.signal.aborted) return { ...last, reason: 'aborted' };
    }
    return last;
  }

  /** Po ponownym zalogowaniu: wyczyść stan błędu i zsynchronizuj (kolejka była nietknięta). */
  async resume(): Promise<SyncResult> {
    if (this._status === 'reauth_required') this.setStatus('idle');
    return this.syncWithRetry();
  }

  /**
   * Start: prosi o trwały magazyn, synchronizuje od razu, potem przy powrocie sieci (`online`),
   * powrocie do karty (`visibilitychange`) i co `intervalMs`. Nie próbuje po wygaśnięciu sesji,
   * dopóki nie wywołano `resume()`.
   */
  async start(
    opts: {
      intervalMs?: number;
      target?: EventTarget;
      storage?: Parameters<typeof requestPersistentStorage>[0];
    } = {},
  ): Promise<void> {
    if (this.timer) return;
    this.persistence = await requestPersistentStorage(opts.storage);
    const trigger = () => {
      if (this._status !== 'reauth_required') void this.syncWithRetry();
    };
    const target =
      opts.target ?? (typeof globalThis.addEventListener === 'function' ? globalThis : undefined);
    const onVisible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') trigger();
    };
    target?.addEventListener('online', trigger);
    target?.addEventListener('visibilitychange', onVisible);
    this.detach = () => {
      target?.removeEventListener('online', trigger);
      target?.removeEventListener('visibilitychange', onVisible);
    };
    this.timer = setInterval(trigger, opts.intervalMs ?? 60_000);
    trigger();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.detach?.();
    this.detach = null;
    this.abort.abort();
  }
}
