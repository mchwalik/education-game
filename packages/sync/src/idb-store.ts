/**
 * Magazyn w IndexedDB. Schemat lokalny (kontrakt magazynu — wersja 1):
 *
 *   baza  `eg-journal`  (nazwa konfigurowalna), wersja 1
 *   log     { keyPath: 'event_id' }                          — wszystkie znane zdarzenia
 *   outbox  { keyPath: 'n', autoIncrement } + unikalny indeks 'event_id' — kolejka w kolejności dopisania
 *   parked  { keyPath: 'event_id' }                          — { event, reason, parked_at }
 *   meta    { keyPath: 'key' }                               — { key: 'cursor', value: number }
 *
 * Migracje: zmiana schematu = podniesienie `DB_VERSION` + gałąź w `upgrade` (nie zmieniać store'ów
 * wstecznie). Każda operacja zapisu to jedna transakcja `readwrite`, więc zdarzenie nie trafia do
 * `log` bez `outbox` (i odwrotnie), a kursor — bez pobranych zdarzeń.
 */
import type { ParkedEvent, SyncEvent, SyncStore } from './types.ts';

export const DB_NAME = 'eg-journal';
export const DB_VERSION = 1;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transakcja IndexedDB przerwana'));
  });
}

export interface IdbStoreOptions {
  name?: string;
  /** Fabryka IndexedDB (testy podają `fake-indexeddb`); domyślnie `globalThis.indexedDB`. */
  factory?: IDBFactory;
  now?: () => Date;
}

export class IdbStore implements SyncStore {
  private constructor(
    private readonly db: IDBDatabase,
    private readonly now: () => Date,
  ) {}

  static async open(opts: IdbStoreOptions = {}): Promise<IdbStore> {
    const factory = opts.factory ?? globalThis.indexedDB;
    if (!factory) throw new Error('IndexedDB niedostępne w tym środowisku');
    const open = factory.open(opts.name ?? DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('log'))
        db.createObjectStore('log', { keyPath: 'event_id' });
      if (!db.objectStoreNames.contains('outbox')) {
        const s = db.createObjectStore('outbox', { keyPath: 'n', autoIncrement: true });
        s.createIndex('event_id', 'event_id', { unique: true });
      }
      if (!db.objectStoreNames.contains('parked'))
        db.createObjectStore('parked', { keyPath: 'event_id' });
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
    };
    const db = await req(open);
    return new IdbStore(db, opts.now ?? (() => new Date()));
  }

  async appendLocal(event: SyncEvent): Promise<void> {
    const tx = this.db.transaction(['log', 'outbox'], 'readwrite');
    const log = tx.objectStore('log');
    const existing = await req(log.getKey(event.event_id));
    if (existing === undefined) {
      log.put(event);
      tx.objectStore('outbox').add({ event_id: event.event_id });
    }
    await done(tx);
  }

  async pending(limit: number): Promise<SyncEvent[]> {
    const tx = this.db.transaction(['log', 'outbox'], 'readonly');
    const rows = (await req(tx.objectStore('outbox').getAll(undefined, limit))) as {
      event_id: string;
    }[];
    const log = tx.objectStore('log');
    const out: SyncEvent[] = [];
    for (const r of rows) {
      const e = (await req(log.get(r.event_id))) as SyncEvent | undefined;
      if (e) out.push(e);
    }
    return out;
  }

  async pendingCount(): Promise<number> {
    return req(this.db.transaction('outbox', 'readonly').objectStore('outbox').count());
  }

  async markSent(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const tx = this.db.transaction('outbox', 'readwrite');
    const idx = tx.objectStore('outbox').index('event_id');
    for (const id of ids) {
      const key = await req(idx.getKey(id));
      if (key !== undefined) tx.objectStore('outbox').delete(key);
    }
    await done(tx);
  }

  async park(entries: readonly { event_id: string; reason: string }[]): Promise<void> {
    if (entries.length === 0) return;
    const tx = this.db.transaction(['log', 'outbox', 'parked'], 'readwrite');
    const idx = tx.objectStore('outbox').index('event_id');
    for (const { event_id, reason } of entries) {
      const ev = (await req(tx.objectStore('log').get(event_id))) as SyncEvent | undefined;
      if (!ev) continue;
      const key = await req(idx.getKey(event_id));
      if (key !== undefined) tx.objectStore('outbox').delete(key);
      const row: ParkedEvent & { event_id: string } = {
        event_id,
        event: ev,
        reason,
        parked_at: this.now().toISOString(),
      };
      tx.objectStore('parked').put(row);
    }
    await done(tx);
  }

  async parked(): Promise<ParkedEvent[]> {
    const rows = (await req(
      this.db.transaction('parked', 'readonly').objectStore('parked').getAll(),
    )) as (ParkedEvent & { event_id: string })[];
    return rows.map(({ event, reason, parked_at }) => ({ event, reason, parked_at }));
  }

  async requeueParked(): Promise<number> {
    const tx = this.db.transaction(['outbox', 'parked'], 'readwrite');
    const ids = (await req(tx.objectStore('parked').getAllKeys())) as string[];
    for (const id of ids) tx.objectStore('outbox').add({ event_id: id });
    tx.objectStore('parked').clear();
    await done(tx);
    return ids.length;
  }

  async ingestRemote(events: readonly SyncEvent[], cursor: number): Promise<{ added: number }> {
    const tx = this.db.transaction(['log', 'meta'], 'readwrite');
    const log = tx.objectStore('log');
    const meta = tx.objectStore('meta');
    let added = 0;
    for (const e of events) {
      if ((await req(log.getKey(e.event_id))) !== undefined) continue;
      log.put(e);
      added++;
    }
    const cur = (await req(meta.get('cursor'))) as { value: number } | undefined;
    meta.put({ key: 'cursor', value: Math.max(cur?.value ?? 0, cursor) });
    await done(tx);
    return { added };
  }

  async getCursor(): Promise<number> {
    const row = (await req(
      this.db.transaction('meta', 'readonly').objectStore('meta').get('cursor'),
    )) as { value: number } | undefined;
    return row?.value ?? 0;
  }

  async readLog(): Promise<SyncEvent[]> {
    return (await req(
      this.db.transaction('log', 'readonly').objectStore('log').getAll(),
    )) as SyncEvent[];
  }

  close(): void {
    this.db.close();
  }
}
