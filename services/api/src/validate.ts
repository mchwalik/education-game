/**
 * Walidacja wejscia. Stale i walidator koperty zdarzenia pochodza z @eg/contracts (zrodlo prawdy):
 * lista typow zdarzen, wzorce book_id / sentence_id / sha256 oraz schemat `event-envelope`.
 * Walidator kontraktow (TypeBox Value.Check) nie uzywa eval ani new Function, wiec dziala w Workerze.
 */
import {
  BOOK_ID_PATTERN,
  EVENT_TYPES,
  SENTENCE_ID_PATTERN,
  SHA256_PATTERN,
  validate,
} from '@eg/contracts';

export { EVENT_TYPES };
export type EventType = (typeof EVENT_TYPES)[number];

/** "gutenberg:45" */
export const BOOK_ID_RE = new RegExp(BOOK_ID_PATTERN);
/** "g45:c04:s0072" - lektura + rozdzial + numer zdania */
export const SENTENCE_ID_RE = new RegExp(SENTENCE_ID_PATTERN);
/** Odcisk SHA-256 w hex */
export const SHA256_RE = new RegExp(SHA256_PATTERN);

export interface IncomingEvent {
  event_id: string;
  type: EventType;
  ts: string;
  device_id: string;
  book_id: string | null;
  payload: Record<string, unknown>;
}

export interface FieldError {
  index: number;
  field: string;
  message: string;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const FIELD_MESSAGES: Record<string, string> = {
  event_id: 'Wymagany UUID v7.',
  type: 'Nieznany typ zdarzenia.',
  ts: 'Wymagany znacznik czasu ISO 8601 ze strefa.',
  device_id: 'Wymagany identyfikator urzadzenia (1-64 znakow: litery, cyfry, . _ -).',
  book_id: 'Niepoprawny book_id (np. gutenberg:45).',
  payload: 'payload musi byc obiektem.',
};

/** Pole z sciezki problemu TypeBox: "/event_id" -> "event_id"; brak sciezki -> "(event)". */
const fieldOf = (path: string): string => path.split('/')[1] || '(event)';

export function validateEvent(
  raw: unknown,
  index: number,
  maxPayloadBytes: number,
  errors: FieldError[],
): IncomingEvent | null {
  const err = (field: string, message: string) => errors.push({ index, field, message });
  if (!isObj(raw)) {
    err('(event)', 'Zdarzenie musi byc obiektem.');
    return null;
  }
  const before = errors.length;

  // event_id bez rozrozniania wielkosci liter (zapisujemy malymi), reszta wprost z kontraktu
  const candidate =
    typeof raw.event_id === 'string' ? { ...raw, event_id: raw.event_id.toLowerCase() } : raw;
  const result = validate('event-envelope', candidate);
  if (!result.ok) {
    const seen = new Set<string>();
    for (const issue of result.issues) {
      const field = fieldOf(issue.path);
      if (seen.has(field)) continue;
      seen.add(field);
      err(field, FIELD_MESSAGES[field] ?? issue.message);
    }
  }
  if (errors.length > before || !result.ok) return null;

  const ev = result.value;
  const payload = ev.payload ?? {};
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > maxPayloadBytes) {
    err('payload', `payload przekracza ${maxPayloadBytes} B.`);
    return null;
  }
  return {
    event_id: ev.event_id,
    type: ev.type,
    ts: ev.ts,
    device_id: ev.device_id,
    book_id: ev.book_id ?? null,
    payload,
  };
}
