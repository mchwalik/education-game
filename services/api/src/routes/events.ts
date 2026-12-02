import { clientEventViolation } from '@eg/contracts';
import type { Limits } from '../env';
import { HttpError, json, readJsonLimited } from '../http';
import { appendEvents, readEventsSince } from '../store/events';
import { validateEvent, type FieldError, type IncomingEvent } from '../validate';

/**
 * POST /v1/events  { "events": [ {event_id, type, ts, device_id, book_id?, payload?}, ... ] }
 * Idempotentnie po event_id: ponowne wyslanie tego samego event_id nie tworzy nowego wiersza i nie zmienia starego.
 * Partia jest przyjmowana w calosci albo odrzucana w calosci (400 + lista bledow) - klient moze bezpiecznie ponawiac.
 */
export async function postEvents(
  request: Request,
  db: D1Database,
  limits: Limits,
): Promise<Response> {
  const body = await readJsonLimited(request, limits.maxEventsBodyBytes);
  const list = (body as { events?: unknown } | null)?.events;
  if (!Array.isArray(list))
    throw new HttpError(400, 'invalid_body', 'Oczekiwano obiektu {"events": [...]}.');
  if (list.length === 0) throw new HttpError(400, 'invalid_body', 'Pusta partia zdarzen.');
  if (list.length > limits.maxEventsPerBatch) {
    throw new HttpError(
      413,
      'batch_too_large',
      `Maksymalnie ${limits.maxEventsPerBatch} zdarzen w partii.`,
    );
  }
  const errors: FieldError[] = [];
  const events: IncomingEvent[] = [];
  list.forEach((raw, i) => {
    const ev = validateEvent(raw, i, limits.maxEventPayloadBytes, errors);
    if (!ev) return;
    const violation = clientEventViolation({
      type: ev.type,
      device_id: ev.device_id.toLowerCase(),
    });
    if (violation || ev.type.startsWith('import_')) {
      errors.push({
        index: i,
        field: violation === 'reserved_device_id' ? 'device_id' : 'type',
        message:
          'Zdarzenia serwerowe (device_id "server", typy import_*) moze zapisywac tylko serwer.',
      });
      return;
    }
    events.push(ev);
  });
  if (errors.length > 0)
    throw new HttpError(400, 'validation_failed', 'Niepoprawne zdarzenia.', errors.slice(0, 50));

  const { results, cursor } = await appendEvents(db, events);
  const duplicates = results.filter((r) => r.duplicate).length;
  return json({
    accepted: results.length - duplicates,
    duplicates,
    server_cursor: cursor,
    results,
  });
}

/**
 * GET /v1/events?since=<kursor>&limit=<n>
 * Zwraca zdarzenia o seq > since, rosnaco. `next_cursor` podaj jako `since` w kolejnym zapytaniu.
 */
export async function getEvents(url: URL, db: D1Database, limits: Limits): Promise<Response> {
  const sinceRaw = url.searchParams.get('since');
  let since = 0;
  if (sinceRaw !== null && sinceRaw !== '') {
    if (!/^\d{1,15}$/.test(sinceRaw))
      throw new HttpError(400, 'invalid_cursor', 'since musi byc nieujemna liczba calkowita.');
    since = Number(sinceRaw);
  }
  const limitRaw = url.searchParams.get('limit');
  let limit = limits.eventsPageDefault;
  if (limitRaw !== null && limitRaw !== '') {
    if (!/^\d{1,6}$/.test(limitRaw) || Number(limitRaw) < 1)
      throw new HttpError(400, 'invalid_limit', 'limit musi byc dodatnia liczba calkowita.');
    limit = Math.min(Number(limitRaw), limits.eventsPageMax);
  }
  const { events, hasMore } = await readEventsSince(db, since, limit);
  const nextCursor = events.length > 0 ? events[events.length - 1]!.seq : since;
  return json({ events, next_cursor: nextCursor, has_more: hasMore });
}
