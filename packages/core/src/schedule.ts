/**
 * Harmonogram FSRS wyliczany WYŁĄCZNIE ze zdarzeń `rating` z `item_id` (D2), nigdy nie przechowywany.
 *
 * Biblioteka: ts-fsrs (MIT, wersja przypięta dokładnie w package.json), klasyczne synchroniczne API
 * `fsrs()` (model FSRS-6, domyślne wagi biblioteki). Fuzz WYŁĄCZONY — bez losowości wynik jest
 * identyczny na każdym urządzeniu (warunek D5). Pozostałe parametry = domyślne biblioteki; to NIE
 * jest kalibracja pod Marcina (patrz `FSRS_PARAMS` „do kalibracji”).
 *
 * Mapowanie ocen: Again→Again, Hard→Hard, Good→Good (nie ma Easy). `outcome: "dunno"` (D3) zawsze
 * liczy się jako Again, nawet gdyby `grade` mówiło co innego.
 * Wiele ocen tego samego hasła: każde zadanie (`task_id`) liczy się raz (deduplikacja w kolekcji);
 * kolejne zadania tego samego hasła to kolejne powtórki w porządku D5.
 */
import {
  createEmptyCard,
  fsrs,
  generatorParameters,
  Rating,
  State,
  type Card,
  type Grade,
} from 'ts-fsrs';
import { tsToMs } from './events.ts';
import type { EpochRecord, RatingRecord } from './collection.ts';
import { classifyWordStage, type WordStage } from './status.ts';

/** DO KALIBRACJI: domyślne parametry biblioteki; zmiana wymaga ponownego przeliczenia z dziennika. */
export const FSRS_PARAMS = generatorParameters({ enable_fuzz: false });

export function toFsrsRating(r: Pick<RatingRecord, 'grade' | 'outcome'>): Grade {
  if (r.outcome === 'dunno') return Rating.Again;
  switch (r.grade) {
    case 'Good':
      return Rating.Good;
    case 'Hard':
      return Rating.Hard;
    default:
      return Rating.Again;
  }
}

export type FsrsStateName = 'New' | 'Learning' | 'Review' | 'Relearning';
const STATE_NAMES: Record<number, FsrsStateName> = {
  [State.New]: 'New',
  [State.Learning]: 'Learning',
  [State.Review]: 'Review',
  [State.Relearning]: 'Relearning',
};

export interface ScheduleEntry {
  item_id: string;
  lemma_key: string;
  epoch: number;
  /** Liczba uwzględnionych ocen. */
  reps: number;
  lapses: number;
  state: FsrsStateName;
  /** ISO UTC; `null` dla hasła bez ocen (nowe — do wprowadzenia w dowolnym momencie). */
  due: string | null;
  last_review: string | null;
  stability: number | null;
  difficulty: number | null;
  /** Szansa przypomnienia w chwili `now` (0–1); `null` bez ocen. */
  retrievability: number | null;
  /** Ostatnie oceny (najnowsze ostatnie), do klasyfikacji stanu. */
  recent_grades: ('Good' | 'Hard' | 'Again')[];
  stage: WordStage;
}

const f = fsrs(FSRS_PARAMS);

export function scheduleEpoch(rec: EpochRecord, now: Date): ScheduleEntry {
  let card: Card | null = null;
  const effective: ('Good' | 'Hard' | 'Again')[] = [];
  for (const r of rec.ratings) {
    const at = new Date(tsToMs(r.ts) ?? 0);
    const rating = toFsrsRating(r);
    card = f.next(card ?? createEmptyCard(at), at, rating).card;
    effective.push(rating === Rating.Again ? 'Again' : r.grade);
  }
  const base = { item_id: rec.item_id, lemma_key: rec.lemma_key, epoch: rec.epoch };
  if (!card) {
    return {
      ...base,
      reps: 0,
      lapses: 0,
      state: 'New',
      due: null,
      last_review: null,
      stability: null,
      difficulty: null,
      retrievability: null,
      recent_grades: [],
      stage: classifyWordStage({ reps: 0, stability: null, recentGrades: [] }),
    };
  }
  return {
    ...base,
    reps: card.reps,
    lapses: card.lapses,
    state: STATE_NAMES[card.state] ?? 'New',
    due: card.due.toISOString(),
    last_review: card.last_review ? card.last_review.toISOString() : null,
    stability: card.stability,
    difficulty: card.difficulty,
    retrievability: f.retrievability(card, now),
    recent_grades: effective.slice(-10),
    stage: classifyWordStage({
      reps: card.reps,
      stability: card.stability,
      recentGrades: effective,
    }),
  };
}

/** Harmonogram aktywnych haseł; `now` wpływa tylko na `retrievability`, nie na `due`. */
export function foldSchedule(active: readonly EpochRecord[], now: Date): ScheduleEntry[] {
  return active.map((r) => scheduleEpoch(r, now));
}

/** Hasła do powtórki w chwili `now` (z ocenami i `due <= now`), najbardziej zaległe pierwsze. */
export function dueItems(schedule: readonly ScheduleEntry[], now: Date): ScheduleEntry[] {
  const t = now.getTime();
  return schedule
    .filter((s) => s.due !== null && Date.parse(s.due) <= t)
    .sort(
      (a, b) =>
        Date.parse(a.due as string) - Date.parse(b.due as string) ||
        (a.item_id < b.item_id ? -1 : 1),
    );
}
