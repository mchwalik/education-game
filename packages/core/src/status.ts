/**
 * Stany słówka do szczegółów hasła: „świeże” / „wraca” / „siedzi” (B8) oraz stan kolekcji
 * `new | review | mastered` z kontraktu `collection-entry`.
 *
 * WSZYSTKIE PROGI PONIŻEJ SĄ PROPOZYCJĄ — „DO KALIBRACJI” (calibrated: false). Nie wynikają z
 * pomiarów ani z cytowanego źródła; to rozsądny punkt startowy oparty wyłącznie na opisach
 * z mockupu (kolekcja.html: „od dawna odpowiadasz bez pomyłek”). Kalibracja = po kilku tygodniach
 * realnych danych sprawdzić, ile haseł ląduje w każdym stanie, i zmienić stałe (stan jest
 * wyliczany z dziennika, więc zmiana progów nie wymaga migracji).
 */
export type WordStage = 'swieze' | 'wraca' | 'siedzi';
export type CollectionStateName = 'new' | 'review' | 'mastered';

export const WORD_STAGE_THRESHOLDS = {
  /** DO KALIBRACJI. Dopóki jest mniej ocen niż tyle, hasło jest „świeże”. */
  freshMaxReps: 3,
  /** DO KALIBRACJI. „Siedzi”: co najmniej tyle ocen łącznie. */
  settledMinReps: 4,
  /** DO KALIBRACJI. „Siedzi”: stabilność FSRS (dni do spadku przypomnienia do 90%) co najmniej tyle. */
  settledMinStabilityDays: 21,
  /** DO KALIBRACJI. „Siedzi”: tyle ostatnich ocen musi być Good (bez Hard/Again/„nie wiem”). */
  settledCleanLastN: 3,
  calibrated: false,
} as const;

export interface StageInput {
  reps: number;
  stability: number | null;
  recentGrades: readonly ('Good' | 'Hard' | 'Again')[];
}

/**
 * - `swieze`: mniej ocen niż `freshMaxReps` (jeszcze się przyswaja);
 * - `siedzi`: dość ocen, wysoka stabilność i ostatnie oceny bez pomyłek;
 * - `wraca`: reszta — hasło przechodzi pętlę powtórek, w tym po pomyłce.
 */
export function classifyWordStage(i: StageInput, t = WORD_STAGE_THRESHOLDS): WordStage {
  if (i.reps < t.freshMaxReps) return 'swieze';
  const lastN = i.recentGrades.slice(-t.settledCleanLastN);
  const clean = lastN.length >= t.settledCleanLastN && lastN.every((g) => g === 'Good');
  if (i.reps >= t.settledMinReps && (i.stability ?? 0) >= t.settledMinStabilityDays && clean)
    return 'siedzi';
  return 'wraca';
}

export function collectionStateOf(stage: WordStage, reps: number): CollectionStateName {
  if (reps === 0) return 'new';
  return stage === 'siedzi' ? 'mastered' : 'review';
}
