import { describe, expect, it } from 'vitest';
import {
  classifyWordStage,
  collectionStateOf,
  projectJournal,
  toFsrsRating,
  WORD_STAGE_THRESHOLDS as TH,
} from '../src/index.ts';
import { ev, min, rating, saved, T0, eid } from './helpers.ts';

const now = new Date(T0 + 30 * 86_400_000);

describe('harmonogram FSRS ze zdarzeń rating', () => {
  it('„nie wiem” (D3) liczy się jako Again nawet przy grade Good', () => {
    expect(toFsrsRating({ grade: 'Good', outcome: 'dunno' })).toBe(1);
    expect(toFsrsRating({ grade: 'Hard', outcome: null })).toBe(2);
    expect(toFsrsRating({ grade: 'Good', outcome: 'correct' })).toBe(3);
  });

  it('item_id null (D2) nie wpływa na harmonogram; hasło bez ocen jest New', () => {
    const s = projectJournal(
      [
        saved(min(0), 'dev-a', 'brook'),
        rating(min(1), 'dev-a', null, 'Good', { target_lemma: 'river' }),
      ],
      now,
    );
    expect(s.schedule).toHaveLength(1);
    expect(s.schedule[0]).toMatchObject({ reps: 0, state: 'New', due: null, stage: 'swieze' });
    expect(s.due).toHaveLength(0);
  });

  it('oceny w porządku D5 dają due i rosnącą stabilność; wynik niezależny od wejścia', () => {
    const events = [
      saved(min(0), 'dev-a', 'brook'),
      rating(min(1), 'dev-a', 'brook', 'Good'),
      rating(min(20), 'dev-a', 'brook', 'Good'),
      rating(T0 + 2 * 86_400_000, 'dev-a', 'brook', 'Good'),
    ];
    const a = projectJournal(events, now);
    const b = projectJournal([...events].reverse(), now);
    expect(a.schedule).toEqual(b.schedule);
    const e = a.schedule[0]!;
    expect(e.reps).toBe(3);
    expect(e.stability).toBeGreaterThan(0);
    expect(Date.parse(e.due!)).toBeGreaterThan(T0);
    expect(e.retrievability).toBeGreaterThanOrEqual(0);
    expect(e.retrievability).toBeLessThanOrEqual(1);
    expect(a.due.map((d) => d.item_id)).toEqual(['en:brook#1']); // po 30 dniach zaległe
  });

  it('to samo zadanie (task_id) liczy się raz na hasło (Rozsypanka: słowo dwa razy w zdaniu)', () => {
    const task = eid();
    const s = projectJournal(
      [
        saved(min(0), 'dev-a', 'brook'),
        rating(min(1), 'dev-a', 'brook', 'Good', { task_id: task }),
        rating(min(1) + 1, 'dev-a', 'brook', 'Good', { task_id: task }),
      ],
      now,
    );
    expect(s.schedule[0]?.reps).toBe(1);
  });

  it('oceny epoki zamkniętej nie wpływają na harmonogram nowej epoki', () => {
    const s = projectJournal(
      [
        saved(min(0), 'dev-a', 'brook', 1),
        rating(min(1), 'dev-a', 'brook', 'Good', {}, 1),
        ev('word_removed', min(2), 'dev-a', { item_id: 'en:brook#1' }),
        saved(min(3), 'dev-a', 'brook', 2),
      ],
      now,
    );
    expect(s.schedule).toHaveLength(1);
    expect(s.schedule[0]).toMatchObject({ epoch: 2, reps: 0 });
  });
});

describe('Rozsypanka: item_ids (D2)', () => {
  it('każde słówko z item_ids dostaje tę samą ocenę ze swoją epoką; brak item_ids = bez wpływu', () => {
    const task = eid();
    const scramble = (extra: Record<string, unknown>) =>
      ev('rating', min(5), 'dev-a', {
        game: 2,
        item_id: null,
        target_lemma: null,
        outcome: 'wrong',
        grade: 'Again',
        task_id: task,
        ...extra,
      });
    const base = [
      saved(min(0), 'dev-a', 'brook', 1),
      saved(min(0) + 1, 'dev-a', 'gable', 1),
      ev('word_removed', min(1), 'dev-a', { item_id: 'en:gable#1' }),
      saved(min(2), 'dev-a', 'gable', 2),
    ];
    const s = projectJournal(
      [...base, scramble({ item_ids: ['en:brook#1', 'en:gable#2', 'en:gable#1'] })],
      now,
    );
    const by = Object.fromEntries(s.schedule.map((x) => [x.item_id, x.reps]));
    expect(by).toEqual({ 'en:brook#1': 1, 'en:gable#2': 1 }); // #1 gable usunięte — nie liczy się
    expect(projectJournal([...base, scramble({})], now).schedule.every((x) => x.reps === 0)).toBe(
      true,
    );
  });
});

describe('stany słówka (progi DO KALIBRACJI)', () => {
  it('progi są jawnie oznaczone jako niekalibrowane', () => {
    expect(TH.calibrated).toBe(false);
  });
  it('świeże → wraca → siedzi', () => {
    expect(classifyWordStage({ reps: 0, stability: null, recentGrades: [] })).toBe('swieze');
    expect(
      classifyWordStage({
        reps: TH.freshMaxReps - 1,
        stability: 100,
        recentGrades: ['Good', 'Good'],
      }),
    ).toBe('swieze');
    const grades = ['Good', 'Good', 'Good', 'Good'] as const;
    expect(
      classifyWordStage({ reps: 4, stability: TH.settledMinStabilityDays, recentGrades: grades }),
    ).toBe('siedzi');
    expect(
      classifyWordStage({
        reps: 4,
        stability: TH.settledMinStabilityDays - 0.1,
        recentGrades: grades,
      }),
    ).toBe('wraca');
    expect(
      classifyWordStage({
        reps: 6,
        stability: 99,
        recentGrades: ['Good', 'Good', 'Again', 'Good'],
      }),
    ).toBe('wraca');
    expect(
      classifyWordStage({
        reps: 6,
        stability: 99,
        recentGrades: ['Good', 'Hard', 'Good', 'Good', 'Good'],
      }),
    ).toBe('siedzi');
  });
  it('stan kolekcji new/review/mastered', () => {
    expect(collectionStateOf('swieze', 0)).toBe('new');
    expect(collectionStateOf('wraca', 5)).toBe('review');
    expect(collectionStateOf('siedzi', 9)).toBe('mastered');
  });
});
