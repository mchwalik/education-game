/**
 * Typy klienta synchronizacji. Kształt zdarzeń jest zgodny strukturalnie z `EventEnvelope` /
 * `StoredEvent` z `@eg/contracts` oraz z `JournalEvent` z `@eg/core`.
 *
 * TODO: przejść na @eg/contracts po rundzie 2 (typy odpowiedzi API, stałe limitów).
 */
export interface SyncEvent {
  event_id: string;
  type: string;
  ts: string;
  device_id: string;
  book_id?: string | null;
  payload?: Record<string, unknown> | null;
  /** Obecne tylko dla zdarzeń pobranych z serwera. */
  seq?: number;
}

export interface ParkedEvent {
  event: SyncEvent;
  reason: string;
  parked_at: string;
}

/**
 * Lokalny magazyn dziennika i kolejki wysyłki. Kontrakt jest wspólny dla implementacji IndexedDB
 * i atrapy w pamięci (ten sam zestaw testów uruchamiany na obu).
 *
 *  - `log`    — wszystkie znane zdarzenia (własne i pobrane), klucz `event_id`; z niego ekrany składają stan.
 *  - `outbox` — `event_id` zdarzeń jeszcze niepotwierdzonych przez serwer, w kolejności dopisania.
 *  - `parked` — zdarzenia odrzucone przez serwer jako nieprawidłowe (nie blokują reszty kolejki).
 *  - kursor `since` pobierania zapisywany ATOMOWO razem z pobranymi zdarzeniami.
 */
export interface SyncStore {
  /** Dopisuje własne zdarzenie do `log` i `outbox` w jednej transakcji. Idempotentne po `event_id`. */
  appendLocal(event: SyncEvent): Promise<void>;
  /** Zdarzenia z kolejki w kolejności dopisania (maks. `limit`). */
  pending(limit: number): Promise<SyncEvent[]>;
  pendingCount(): Promise<number>;
  /** Serwer potwierdził (zapis albo duplikat) — usuwa z `outbox`, zdarzenia zostają w `log`. */
  markSent(eventIds: readonly string[]): Promise<void>;
  /** Odkłada nieprawidłowe zdarzenia poza kolejkę (zostają w `log` i `parked`). */
  park(entries: readonly { event_id: string; reason: string }[]): Promise<void>;
  parked(): Promise<ParkedEvent[]>;
  /** Wraca odłożone do kolejki (np. po poprawce klienta). */
  requeueParked(): Promise<number>;
  /** Zapisuje pobraną stronę: nowe zdarzenia do `log` (istniejące pomija) i kursor — atomowo. */
  ingestRemote(events: readonly SyncEvent[], cursor: number): Promise<{ added: number }>;
  getCursor(): Promise<number>;
  /** Cały dziennik (do `projectJournal` z `@eg/core`). */
  readLog(): Promise<SyncEvent[]>;
  close(): void;
}

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'retrying' | 'reauth_required' | 'error';

export interface SyncResult {
  ok: boolean;
  /** Powód niepowodzenia (gdy `ok` = false). */
  reason?: 'reauth_required' | 'offline' | 'server_error' | 'bad_response' | 'aborted';
  pushed: number;
  duplicates: number;
  parked: number;
  pulled: number;
  /** Zdarzenia nadal w kolejce po przebiegu. */
  pendingLeft: number;
  cursor: number;
}
