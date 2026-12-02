import type { JournalEvent } from '../src/index.ts';

let counter = 0;
/** Deterministyczny UUID-podobny identyfikator (testy nie zależą od losowości). */
export function eid(n?: number): string {
  const v = n ?? ++counter;
  return `01900000-0000-7000-8000-${v.toString(16).padStart(12, '0')}`;
}

export const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
export const iso = (ms: number) => new Date(ms).toISOString();
export const min = (n: number) => T0 + n * 60_000;

export function ev(
  type: string,
  at: number,
  device: string,
  payload: Record<string, unknown>,
  id?: string,
  book?: string,
): JournalEvent {
  return {
    event_id: id ?? eid(),
    type,
    ts: iso(at),
    device_id: device,
    book_id: book ?? null,
    payload,
  };
}

export const saved = (
  at: number,
  device: string,
  lemma: string,
  epoch = 1,
  extra: Record<string, unknown> = {},
  id?: string,
) =>
  ev(
    'word_saved',
    at,
    device,
    {
      item_id: `en:${lemma}#${epoch}`,
      kind: 'word',
      word: lemma,
      lemma,
      gloss: 'zn',
      source: 'reading',
      ...extra,
    },
    id,
  );

export const removed = (at: number, device: string, lemma: string, epoch = 1, id?: string) =>
  ev('word_removed', at, device, { item_id: `en:${lemma}#${epoch}` }, id);

export const undone = (
  at: number,
  device: string,
  lemma: string,
  epoch: number,
  removedId: string,
) =>
  ev('removal_undone', at, device, {
    item_id: `en:${lemma}#${epoch}`,
    removed_event_id: removedId,
  });

export const rating = (
  at: number,
  device: string,
  lemma: string | null,
  grade: 'Good' | 'Hard' | 'Again',
  extra: Record<string, unknown> = {},
  epoch = 1,
) =>
  ev('rating', at, device, {
    item_id: lemma === null ? null : `en:${lemma}#${epoch}`,
    game: 1,
    grade,
    solved: grade !== 'Again',
    task_id: eid(),
    ...extra,
  });

/** Deterministyczne tasowanie (xorshift), żeby permutacje były powtarzalne. */
export function shuffle<T>(arr: readonly T[], seed: number): T[] {
  const a = [...arr];
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j] as T, a[i] as T];
  }
  return a;
}
