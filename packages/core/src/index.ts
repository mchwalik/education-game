/**
 * @eg/core — domena Education game: jedna implementacja składania dziennika w stan,
 * używana przez wszystkie ekrany i gry. Czysty TS (bez DOM), deterministyczny.
 */
import { foldCollection, type CollectionState } from './collection.ts';
import { prepareEvents, emptyDiagnostics, type Diagnostics, type JournalEvent } from './events.ts';
import { foldReadingPositions, type ReadingPosition } from './reading.ts';
import { dueItems, foldSchedule, type ScheduleEntry } from './schedule.ts';

export * from './events.ts';
export * from './collection.ts';
export * from './schedule.ts';
export * from './status.ts';
export * from './reading.ts';

export interface JournalState {
  collection: CollectionState;
  /** Harmonogram aktywnych haseł (kolejność jak `collection.active`). */
  schedule: ScheduleEntry[];
  /** Hasła do powtórki w chwili `now`. */
  due: ScheduleEntry[];
  readingPositions: Record<string, ReadingPosition>;
  diagnostics: Diagnostics;
  /** Liczba zdarzeń użytych po walidacji i deduplikacji. */
  eventCount: number;
}

/**
 * Składa cały dziennik w stan. Pełne przeliczenie od zera (jeden użytkownik — tanie), więc spóźnione
 * zdarzenie z drugiego urządzenia po prostu zmienia wynik zgodnie z porządkiem D5.
 * `now` musi być podany jawnie (rdzeń nie czyta zegara) i wpływa tylko na `retrievability`/`due`.
 */
export function projectJournal(events: Iterable<JournalEvent>, now: Date): JournalState {
  const diagnostics = emptyDiagnostics();
  const sorted = prepareEvents(events, diagnostics);
  const collection = foldCollection(sorted, diagnostics);
  const schedule = foldSchedule(collection.active, now);
  return {
    collection,
    schedule,
    due: dueItems(schedule, now),
    readingPositions: foldReadingPositions(sorted, diagnostics),
    diagnostics,
    eventCount: sorted.length,
  };
}
