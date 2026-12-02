import type { IncomingEvent } from '../validate';
import { nowIso } from '../http';

/**
 * DZIENNIK ZDARZEN - TYLKO DOPISYWANIE.
 * Ten modul jest JEDYNYM miejscem w kodzie, ktore dotyka tabeli `events`, i zawiera wylacznie INSERT i SELECT.
 * Warstwy ochrony:
 *   1. kod: brak jakiegokolwiek UPDATE / DELETE / INSERT OR REPLACE na `events` (pilnuje tego test statyczny),
 *   2. baza: wyzwalacze BEFORE UPDATE / BEFORE DELETE w migracji 0001 przerywaja kazda taka probe (RAISE(ABORT)),
 *   3. idempotencja przez INSERT ... ON CONFLICT(event_id) DO NOTHING (nie "OR REPLACE": REPLACE usuwa wiersz).
 */

export interface StoredEvent {
  seq: number;
  event_id: string;
  type: string;
  ts: string;
  device_id: string;
  book_id: string | null;
  payload: Record<string, unknown>;
}

export interface AppendResult {
  event_id: string;
  seq: number;
  duplicate: boolean;
}

const INSERT_SQL =
  'INSERT INTO events (event_id, type, ts, device_id, book_id, payload, received_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
  'ON CONFLICT(event_id) DO NOTHING RETURNING seq, event_id';

const DEVICE_UPSERT_SQL =
  'INSERT INTO devices (device_id, first_seen_at, last_seen_at) VALUES (?, ?, ?) ' +
  'ON CONFLICT(device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at';

const MAX_IN_PARAMS = 90; // limit D1: 100 parametrow na zapytanie (https://developers.cloudflare.com/d1/platform/limits/)

/**
 * Dopisuje partie zdarzen w jednej transakcji (db.batch = jedno "zapytanie" wg limitow Workera).
 * Zwraca wynik dla kazdego zdarzenia w kolejnosci wejscia; duplikaty (znany event_id) maja duplicate=true i seq istniejacego wiersza.
 */
export async function appendEvents(
  db: D1Database,
  events: IncomingEvent[],
): Promise<{ results: AppendResult[]; cursor: number }> {
  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];
  const deviceIds = [...new Set(events.map((e) => e.device_id))];
  for (const d of deviceIds) stmts.push(db.prepare(DEVICE_UPSERT_SQL).bind(d, now, now));
  for (const e of events) {
    stmts.push(
      db
        .prepare(INSERT_SQL)
        .bind(e.event_id, e.type, e.ts, e.device_id, e.book_id, JSON.stringify(e.payload), now),
    );
  }
  const batchRes = await db.batch<{ seq: number; event_id: string }>(stmts);

  const inserted = new Map<string, number>();
  for (const r of batchRes.slice(deviceIds.length)) {
    for (const row of r.results ?? []) inserted.set(row.event_id, row.seq);
  }

  const missing = [...new Set(events.map((e) => e.event_id).filter((id) => !inserted.has(id)))];
  const existing = new Map<string, number>();
  const lookups: D1PreparedStatement[] = [];
  for (let i = 0; i < missing.length; i += MAX_IN_PARAMS) {
    const chunk = missing.slice(i, i + MAX_IN_PARAMS);
    lookups.push(
      db
        .prepare(
          `SELECT event_id, seq FROM events WHERE event_id IN (${chunk.map(() => '?').join(',')})`,
        )
        .bind(...chunk),
    );
  }
  lookups.push(db.prepare('SELECT COALESCE(MAX(seq), 0) AS cursor FROM events'));
  const lookupRes = await db.batch<{ event_id?: string; seq?: number; cursor?: number }>(lookups);
  for (const r of lookupRes.slice(0, -1)) {
    for (const row of r.results ?? []) existing.set(row.event_id!, row.seq!);
  }
  const cursor = lookupRes[lookupRes.length - 1]!.results?.[0]?.cursor ?? 0;

  const seen = new Set<string>();
  const results: AppendResult[] = events.map((e) => {
    const firstOccurrence = !seen.has(e.event_id);
    seen.add(e.event_id);
    const insertedSeq = inserted.get(e.event_id);
    if (insertedSeq !== undefined && firstOccurrence)
      return { event_id: e.event_id, seq: insertedSeq, duplicate: false };
    return {
      event_id: e.event_id,
      seq: insertedSeq ?? existing.get(e.event_id) ?? 0,
      duplicate: true,
    };
  });
  return { results, cursor };
}

interface EventRow {
  seq: number;
  event_id: string;
  type: string;
  ts: string;
  device_id: string;
  book_id: string | null;
  payload: string;
}

/** Strona zdarzen o seq > since, rosnaco. Pobiera limit+1 wierszy, by wiedziec, czy jest wiecej. */
export async function readEventsSince(
  db: D1Database,
  since: number,
  limit: number,
): Promise<{ events: StoredEvent[]; hasMore: boolean }> {
  const { results } = await db
    .prepare(
      'SELECT seq, event_id, type, ts, device_id, book_id, payload FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?',
    )
    .bind(since, limit + 1)
    .all<EventRow>();
  const rows = results ?? [];
  const hasMore = rows.length > limit;
  const events = rows.slice(0, limit).map((r) => ({
    seq: r.seq,
    event_id: r.event_id,
    type: r.type,
    ts: r.ts,
    device_id: r.device_id,
    book_id: r.book_id,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
  }));
  return { events, hasMore };
}

/** Zdarzenie generowane przez serwer (np. import_chapter_ready z pipeline'u); device_id = "server". */
export async function appendServerEvent(
  db: D1Database,
  ev: {
    event_id: string;
    type: IncomingEvent['type'];
    book_id: string;
    payload: Record<string, unknown>;
  },
): Promise<AppendResult> {
  const { results } = await appendEvents(db, [
    {
      event_id: ev.event_id,
      type: ev.type,
      ts: nowIso(),
      device_id: 'server',
      book_id: ev.book_id,
      payload: ev.payload,
    },
  ]);
  return results[0]!;
}
