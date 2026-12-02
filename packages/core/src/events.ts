/**
 * Wejście rdzenia: zdarzenie dziennika i reguły jego porządkowania (D5) oraz tożsamości hasła (D1).
 *
 * Porządek zdarzeń (`sortEvents`), wzorzec `ts` (`isEventTs`) i tożsamość hasła (`parseItemId`)
 * pochodzą z `@eg/contracts` — rdzeń nie ma własnych kopii tych reguł. `JournalEvent` jest
 * strukturalnie zgodny z `EventEnvelope`/`StoredEvent`.
 */
import { isEventTs, parseItemId as contractParseItemId, sortEvents } from '@eg/contracts';
import type { ParsedItemId } from '@eg/contracts';

export type { ParsedItemId, EntryKind } from '@eg/contracts';
/** D5: jedyny porządek składania stanu (ts, device_id, event_id) — z kontraktów; NIE `seq` serwera. */
export { compareEvents, sortEvents } from '@eg/contracts';

/** Zdarzenie dziennika (koperta). `seq` serwera jest ignorowane przy składaniu stanu (D5). */
export interface JournalEvent {
  event_id: string;
  type: string;
  ts: string;
  device_id: string;
  book_id?: string | null;
  payload?: Record<string, unknown> | null;
  seq?: number;
}

const TS_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

/**
 * D5: `ts` w UTC (`Z`) znormalizowany do milisekund (liczba ms od epoki). Zwraca `null` dla
 * wartości nieprawidłowej albo z przesunięciem strefy innym niż `Z` (kontrakt wymusza `Z`).
 * Ułamek dłuższy niż 3 cyfry jest obcinany (nie zaokrąglany), żeby obie strony liczyły tak samo.
 */
export function tsToMs(ts: unknown): number | null {
  if (typeof ts !== 'string') return null;
  const m = TS_UTC_RE.exec(ts);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, frac] = m;
  const ms = Number((frac ?? '').padEnd(3, '0').slice(0, 3) || '0');
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms);
  if (Number.isNaN(t)) return null;
  // odrzuć daty nieistniejące (np. 31 lutego, które Date.UTC „zawija”)
  const back = new Date(t);
  if (
    back.getUTCFullYear() !== Number(y) ||
    back.getUTCMonth() !== Number(mo) - 1 ||
    back.getUTCDate() !== Number(d) ||
    back.getUTCHours() !== Number(h)
  )
    return null;
  return t;
}

export interface Diagnostics {
  /** Zdarzenia z nieprawidłowym `ts` (nie-UTC, nieparsowalnym) albo bez wymaganych pól koperty. */
  invalid: { event_id: string | null; reason: string }[];
  /** Powtórzone `event_id` (to samo zdarzenie z kolejki lokalnej i z serwera) — to NIE błąd. */
  duplicates: number;
  /** Zdarzenia znanego typu z uszkodzonym payloadem (pominięte przy składaniu). */
  badPayload: { event_id: string; type: string; reason: string }[];
}

export function emptyDiagnostics(): Diagnostics {
  return { invalid: [], duplicates: 0, badPayload: [] };
}

/**
 * Walidacja koperty, usunięcie duplikatów po `event_id` i posortowanie wg D5.
 * Deterministyczne: dla tego samego ZBIORU zdarzeń wynik nie zależy od kolejności wejścia
 * (przy duplikatach wygrywa ten, który sortuje się pierwszy — kopie powinny być identyczne).
 */
export function prepareEvents(
  input: Iterable<JournalEvent>,
  diag: Diagnostics = emptyDiagnostics(),
): JournalEvent[] {
  const valid: JournalEvent[] = [];
  for (const e of input) {
    if (!e || typeof e.event_id !== 'string' || e.event_id === '') {
      diag.invalid.push({ event_id: null, reason: 'brak event_id' });
      continue;
    }
    if (typeof e.type !== 'string' || typeof e.device_id !== 'string' || e.device_id === '') {
      diag.invalid.push({ event_id: e.event_id, reason: 'brak type/device_id' });
      continue;
    }
    if (!isEventTs(e.ts)) {
      diag.invalid.push({ event_id: e.event_id, reason: `ts nie jest poprawnym UTC (Z): ${e.ts}` });
      continue;
    }
    valid.push(e);
  }
  // po sortowaniu duplikaty o tym samym event_id nie muszą sąsiadować (różne ts) — użyj mapy
  const seen = new Set<string>();
  const out: JournalEvent[] = [];
  for (const e of sortEvents(valid)) {
    if (seen.has(e.event_id)) {
      diag.duplicates++;
      continue;
    }
    seen.add(e.event_id);
    out.push(e);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Tożsamość hasła (D1)
// ---------------------------------------------------------------------------------------------

/** D1: `item_id = "<lemma_key>#<epoka>"`; delegacja do kontraktów (bez części mowy). */
export function parseItemId(id: unknown): ParsedItemId | null {
  return typeof id === 'string' ? contractParseItemId(id) : null;
}

// ---------------------------------------------------------------------------------------------
// Dostęp do payloadu (odporny na uszkodzone dane)
// ---------------------------------------------------------------------------------------------

export function str(p: Record<string, unknown>, k: string): string | undefined {
  const v = p[k];
  return typeof v === 'string' ? v : undefined;
}

export function payloadOf(e: JournalEvent): Record<string, unknown> {
  const p = e.payload;
  return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
}
