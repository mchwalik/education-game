import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CLIENT_EVENT_TYPES,
  EVENT_TYPES,
  RESERVED_DEVICE_IDS,
  SERVER_DEVICE_ID,
  SERVER_ONLY_EVENT_TYPES,
  checkCrosswordTask,
  checkRatingPayload,
  clientEventViolation,
  compareEvents,
  eventTs,
  isEventTs,
  sortEvents,
  validate,
  type EventPayload,
} from '../src/index.ts';

const ev = (ts: string, device_id: string, event_id: string) => ({ ts, device_id, event_id });
const ID = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe('ts zdarzenia (D5): UTC, Z, milisekundy', () => {
  it('wzorzec przyjmuje tylko UTC z 3 cyframi ułamka', () => {
    expect(isEventTs('2026-12-02T08:00:01.000Z')).toBe(true);
    for (const bad of [
      '2026-12-02T08:00:01Z',
      '2026-12-02T08:00:01.5Z',
      '2026-12-02T08:00:01.123456Z',
      '2026-12-02T10:00:01.000+02:00',
      '2026-12-02T08:00:01.000',
      '2026-12-02 08:00:01.000Z',
    ]) {
      expect(isEventTs(bad), bad).toBe(false);
    }
  });
  it('schemat koperty odrzuca przesunięcie strefy', () => {
    const base = {
      event_id: ID(1),
      type: 'book_added',
      device_id: 'dev-a',
      book_id: 'gutenberg:45',
      payload: { title: 'x' },
    };
    expect(validate('event', { ...base, ts: '2026-12-02T08:00:01.000Z' }).ok).toBe(true);
    expect(validate('event', { ...base, ts: '2026-12-02T10:00:01.000+02:00' }).ok).toBe(false);
    expect(validate('event-envelope', { ...base, ts: '2026-12-02T10:00:01.000+02:00' }).ok).toBe(
      false,
    );
  });
  it('eventTs() daje poprawny ts, także dla zer ułamka', () => {
    expect(eventTs(new Date(Date.UTC(2026, 11, 2, 8, 0, 1, 0)))).toBe('2026-12-02T08:00:01.000Z');
    expect(isEventTs(eventTs())).toBe(true);
    expect(() => eventTs(new Date(NaN))).toThrow();
  });
});

describe('compareEvents (D5)', () => {
  it('porządkuje po ts, potem device_id, potem event_id', () => {
    const a = ev('2026-12-02T10:00:00.000Z', 'b', ID(1));
    const b = ev('2026-12-02T10:00:00.001Z', 'a', ID(2));
    const c = ev('2026-12-02T10:00:00.001Z', 'b', ID(0));
    const d = ev('2026-12-02T10:00:00.001Z', 'b', ID(3));
    expect(sortEvents([d, c, b, a])).toEqual([a, b, c, d]);
    expect(compareEvents(a, a)).toBe(0);
    expect(compareEvents(a, b)).toBe(-1);
    expect(compareEvents(b, a)).toBe(1);
  });
  it('scenariusz z recenzji: kolejność nie zależy od kolejności dostarczenia', () => {
    const phone1 = ev('2026-12-02T10:00:00.000Z', 'phone', ID(1));
    const phone2 = ev('2026-12-02T10:20:00.000Z', 'phone', ID(2));
    const pc = ev('2026-12-02T10:10:00.000Z', 'pc', ID(3));
    const want = [phone1, pc, phone2];
    for (const order of [
      [pc, phone1, phone2],
      [phone2, pc, phone1],
      [phone1, phone2, pc],
    ]) {
      expect(sortEvents(order)).toEqual(want);
    }
  });
  it('każda permutacja daje ten sam wynik (właściwość)', () => {
    const all = [
      ev('2026-12-02T10:00:00.000Z', 'a', ID(5)),
      ev('2026-12-02T10:00:00.000Z', 'a', ID(4)),
      ev('2026-12-02T10:00:00.000Z', 'b', ID(1)),
      ev('2026-12-02T09:59:59.999Z', 'z', ID(9)),
      ev('2026-12-03T00:00:00.000Z', 'a', ID(2)),
    ];
    const want = sortEvents(all);
    const perms = (xs: typeof all): (typeof all)[] =>
      xs.length <= 1
        ? [xs]
        : xs.flatMap((x, i) =>
            perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
          );
    for (const p of perms(all)) expect(sortEvents(p)).toEqual(want);
  });
  it('porównanie nie zależy od locale (kody znaków)', () => {
    expect(
      compareEvents(
        ev('2026-12-02T10:00:00.000Z', 'B', ID(1)),
        ev('2026-12-02T10:00:00.000Z', 'a', ID(1)),
      ),
    ).toBe(-1);
  });
});

describe('zdarzenia serwerowe nie od klienta', () => {
  it('SERVER_ONLY_EVENT_TYPES = wszystkie typy import_*', () => {
    expect([...SERVER_ONLY_EVENT_TYPES].sort()).toEqual(
      EVENT_TYPES.filter((t) => t.startsWith('import_')).sort(),
    );
    expect(CLIENT_EVENT_TYPES.some((t) => t.startsWith('import_'))).toBe(false);
    expect(CLIENT_EVENT_TYPES.length + SERVER_ONLY_EVENT_TYPES.length).toBe(EVENT_TYPES.length);
  });
  it('`server` jest zarezerwowanym device_id', () => {
    expect(SERVER_DEVICE_ID).toBe('server');
    expect(RESERVED_DEVICE_IDS).toContain('server');
  });
  it('clientEventViolation', () => {
    expect(clientEventViolation({ type: 'import_done', device_id: 'dev-a' })).toBe(
      'server_only_type',
    );
    expect(clientEventViolation({ type: 'rating', device_id: 'server' })).toBe(
      'reserved_device_id',
    );
    expect(clientEventViolation({ type: 'rating', device_id: 'dev-a' })).toBeNull();
  });
});

const rating = (over: Partial<EventPayload<'rating'>> = {}): EventPayload<'rating'> => ({
  game: 3,
  item_id: 'en:brook#1',
  target_lemma: 'brook',
  outcome: 'correct',
  grade: 'Good',
  task_id: '0b3f4a52-6c1e-4f0a-9d63-7a1f2f9c0e11',
  hint_used: false,
  translation_revealed: false,
  ...over,
});
const codes = (p: EventPayload<'rating'>) => checkRatingPayload(p).map((i) => i.code);

describe('rating (D2/D3)', () => {
  it('poprawne warianty przechodzą schemat i spójność', () => {
    const ok = [
      rating(),
      rating({ outcome: 'dunno', grade: 'Again', hint_used: true }),
      rating({ game: 1, item_id: null, target_lemma: 'cottage', outcome: 'wrong', grade: 'Again' }),
      rating({
        game: 2,
        item_id: null,
        target_lemma: null,
        grade: 'Hard',
        sentence_id: 'g45:c01:s0002',
        item_ids: ['en:brook#1', 'en:grow+up#2'],
      }),
      rating({ game: 2, item_id: null, target_lemma: null, grade: 'Hard' }),
      rating({ game: 5, item_id: 'en:grow+up#2', target_lemma: 'grow up' }),
    ];
    for (const p of ok) {
      expect(validate('event-payload.rating', p).issues).toEqual([]);
      expect(codes(p)).toEqual([]);
    }
  });
  it('schemat: brak outcome / pusty item_ids / duplikaty / stare `solved`', () => {
    const { outcome: _o, ...noOutcome } = rating();
    void _o;
    expect(validate('event-payload.rating', noOutcome).ok).toBe(false);
    expect(validate('event-payload.rating', rating({ item_ids: [] })).ok).toBe(false);
    expect(
      validate('event-payload.rating', rating({ game: 2, item_ids: ['en:a#1', 'en:a#1'] })).ok,
    ).toBe(false);
    expect(validate('event-payload.rating', { ...rating(), solved: true }).ok).toBe(false);
    expect(validate('event-payload.rating', rating({ outcome: 'skipped' as never })).ok).toBe(
      false,
    );
  });
  it('spójność: dunno ⇒ Again, item_ids tylko w grze 2, podmiot Rozsypanki, lemat', () => {
    expect(codes(rating({ outcome: 'dunno', grade: 'Hard' }))).toEqual(['dunno_grade']);
    expect(codes(rating({ item_ids: ['en:brook#1'] }))).toEqual(['item_ids_game']);
    expect(codes(rating({ game: 2, grade: 'Hard' }))).toEqual(['scramble_subject']);
    expect(codes(rating({ item_id: null, target_lemma: null }))).toEqual(['target_lemma_missing']);
    expect(codes(rating({ target_lemma: 'creek' }))).toEqual(['item_lemma_mismatch']);
  });
});

describe('Krzyżówka: pula zapasowa z mockupu (D4)', () => {
  const file = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', 'data', 'crossword-fallback.json'), 'utf8'),
  );
  it('plik danych przechodzi schemat', () => {
    const r = validate('crossword-fallback', file);
    expect(r.issues).toEqual([]);
    expect(file.tasks).toHaveLength(8);
  });
  it('geometria kratek jest spójna we wszystkich zadaniach', () => {
    file.tasks.forEach((t: never, i: number) => {
      expect(checkCrosswordTask(t, `/tasks/${i}`)).toEqual([]);
    });
  });
  it('wykrywa konflikt liter i wyjście poza kratkę', () => {
    const t = {
      rows: 3,
      cols: 3,
      e: [
        { n: 1, d: 'A', r: 0, c: 0, en: 'cat', pl: 'kot', ctx: 'x', ch: 1 },
        { n: 2, d: 'D', r: 0, c: 0, en: 'dog', pl: 'pies', ctx: 'x', ch: 1 },
        { n: 3, d: 'A', r: 2, c: 1, en: 'tea', pl: 'herbata', ctx: 'x', ch: 1 },
      ],
      dis: ['a'],
    };
    expect(
      checkCrosswordTask(t as never)
        .map((i) => i.code)
        .sort(),
    ).toEqual(['letter_conflict', 'out_of_grid']);
  });
});
