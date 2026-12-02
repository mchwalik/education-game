/**
 * Pozycja czytania per książka: ostatnie `reading_position` wg porządku D5 wygrywa
 * (użytkownik może wrócić wstecz — nie bierzemy maksimum indeksu).
 * Dławienie zapisu (jak często emitować to zdarzenie) to sprawa aplikacji, nie rdzenia.
 */
import { payloadOf, str, type Diagnostics, type JournalEvent } from './events.ts';

export interface ReadingPosition {
  book_id: string;
  sentence_id: string;
  chapter: number;
  index: number | null;
  ts: string;
  device_id: string;
}

export function foldReadingPositions(
  sorted: readonly JournalEvent[],
  diag?: Diagnostics,
): Record<string, ReadingPosition> {
  const out: Record<string, ReadingPosition> = {};
  for (const e of sorted) {
    if (e.type !== 'reading_position') continue;
    const p = payloadOf(e);
    const sentenceId = str(p, 'sentence_id');
    if (!e.book_id || !sentenceId || typeof p.chapter !== 'number') {
      diag?.badPayload.push({
        event_id: e.event_id,
        type: e.type,
        reason: 'brak book_id/sentence_id/chapter',
      });
      continue;
    }
    out[e.book_id] = {
      book_id: e.book_id,
      sentence_id: sentenceId,
      chapter: p.chapter,
      index: typeof p.index === 'number' ? p.index : null,
      ts: e.ts,
      device_id: e.device_id,
    };
  }
  return out;
}
