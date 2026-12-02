import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { projectJournal, type JournalEvent } from '../src/index.ts';
import { eid, ev, iso, min, rating, removed, saved, shuffle, T0, undone } from './helpers.ts';

const NOW = new Date(T0 + 400 * 86_400_000);
const LEMMAS = ['brook', 'gable', 'orchard', 'give+up'];
const DEVICES = ['dev-a', 'dev-b', 'dev-c'];

/** Generator zdarzeń z małego uniwersum, żeby kolizje (ts, epoki, hasła) zdarzały się często. */
const eventsArb = fc
  .array(
    fc.record({
      kind: fc.constantFrom('save', 'remove', 'undo', 'rate', 'rate', 'rate', 'null-rate', 'read'),
      lemma: fc.constantFrom(...LEMMAS),
      epoch: fc.integer({ min: 1, max: 3 }),
      device: fc.constantFrom(...DEVICES),
      // wąski zakres ts => częste remisy rozstrzygane przez device_id/event_id
      ts: fc.integer({ min: 0, max: 40 }),
      grade: fc.constantFrom('Good', 'Hard', 'Again'),
      dunno: fc.boolean(),
      target: fc.nat(),
      sameTask: fc.boolean(),
    }),
    { minLength: 0, maxLength: 60 },
  )
  .map((specs) => {
    const out: JournalEvent[] = [];
    const removalIds: string[] = [];
    specs.forEach((s, i) => {
      const id = eid(1000 + i);
      const at = min(s.ts);
      switch (s.kind) {
        case 'save':
          out.push(saved(at, s.device, s.lemma, s.epoch, { sentence: `zdanie ${i % 3}` }, id));
          break;
        case 'remove':
          out.push(removed(at, s.device, s.lemma, s.epoch, id));
          removalIds.push(id);
          break;
        case 'undo': {
          const target = removalIds.length
            ? (removalIds[s.target % removalIds.length] as string)
            : eid(9999);
          out.push({ ...undone(at, s.device, s.lemma, s.epoch, target), event_id: id });
          break;
        }
        case 'rate': {
          const r = rating(
            at,
            s.device,
            s.lemma,
            s.grade as 'Good',
            s.dunno ? { outcome: 'dunno' } : {},
            s.epoch,
          );
          // czasem to samo zadanie ocenia to samo hasło dwa razy
          if (s.sameTask)
            (r.payload as Record<string, unknown>).task_id = eid(5000 + (s.target % 3));
          out.push({ ...r, event_id: id });
          break;
        }
        case 'null-rate':
          out.push({ ...rating(at, s.device, null, 'Good', { target_lemma: 'x' }), event_id: id });
          break;
        default:
          out.push(
            ev(
              'reading_position',
              at,
              s.device,
              { sentence_id: 'g45:c01:s0001', chapter: 1, index: s.target },
              id,
              'gutenberg:45',
            ),
          );
      }
    });
    return out;
  });

describe('właściwość: dowolna permutacja zdarzeń → ten sam stan', () => {
  it('projectJournal jest niezależny od kolejności i od duplikatów', () => {
    fc.assert(
      fc.property(eventsArb, fc.integer(), fc.integer(), (events, s1, s2) => {
        const a = projectJournal(shuffle(events, s1), NOW);
        const withDupes = [...events, ...events.filter((_, i) => i % 3 === 0)];
        const b = projectJournal(shuffle(withDupes, s2), NOW);
        expect(b.collection).toEqual(a.collection);
        expect(b.schedule).toEqual(a.schedule);
        expect(b.readingPositions).toEqual(a.readingPositions);
        expect(b.eventCount).toBe(a.eventCount);
      }),
      { numRuns: 300 },
    );
  });

  it('niezmienniki: najwyżej jedna aktywna epoka na lemma_key; harmonogram tylko dla aktywnych', () => {
    fc.assert(
      fc.property(eventsArb, (events) => {
        const s = projectJournal(events, NOW);
        const keys = s.collection.active.map((r) => r.lemma_key);
        expect(new Set(keys).size).toBe(keys.length);
        expect(s.schedule.map((x) => x.item_id)).toEqual(s.collection.active.map((r) => r.item_id));
        for (const e of s.schedule)
          if (e.retrievability !== null) expect(e.retrievability).toBeLessThanOrEqual(1);
      }),
      { numRuns: 200 },
    );
  });

  it('dopisanie zdarzeń nie zmienia „now”-niezależnych pól due przy innym now', () => {
    fc.assert(
      fc.property(eventsArb, (events) => {
        const a = projectJournal(events, NOW);
        const b = projectJournal(events, new Date(NOW.getTime() + 86_400_000));
        expect(b.schedule.map((x) => x.due)).toEqual(a.schedule.map((x) => x.due));
      }),
      { numRuns: 100 },
    );
  });
});

describe('scenariusz dwóch urządzeń offline (A1 z recenzji)', () => {
  // Telefon: rating 10:00, rating 10:20. Komputer: rating tego samego hasła 10:10.
  const save = saved(min(-5), 'dev-phone', 'brook', 1, {}, eid(1));
  const phone = [
    save,
    ev(
      'rating',
      min(0),
      'dev-phone',
      { item_id: 'en:brook#1', game: 1, grade: 'Good', solved: true, task_id: eid(11) },
      eid(2),
    ),
    ev(
      'rating',
      min(20),
      'dev-phone',
      { item_id: 'en:brook#1', game: 2, grade: 'Good', solved: true, task_id: eid(12) },
      eid(3),
    ),
  ];
  const desktop = [
    ev(
      'rating',
      min(10),
      'dev-desk',
      {
        item_id: 'en:brook#1',
        game: 3,
        grade: 'Again',
        solved: false,
        outcome: 'dunno',
        task_id: eid(13),
      },
      eid(4),
    ),
  ];

  it('komputer synchronizuje pierwszy: kolejność dotarcia nie zmienia harmonogramu', () => {
    const arrivalAtPhone = [...phone, ...desktop]; // telefon: swoje + pobrane
    const arrivalAtDesktop = [...desktop, ...phone]; // komputer: swoje + pobrane
    const arrivalByServerSeq = [save, ...desktop, phone[1]!, phone[2]!]; // seq serwera: 10:10, 10:00, 10:20
    const a = projectJournal(arrivalAtPhone, NOW);
    const b = projectJournal(arrivalAtDesktop, NOW);
    const c = projectJournal(arrivalByServerSeq, NOW);
    expect(a.schedule).toEqual(b.schedule);
    expect(a.schedule).toEqual(c.schedule);
    expect(a.schedule[0]?.reps).toBe(3);
    // kolejność chronologiczna: Good(10:00), Again/„nie wiem”(10:10), Good(10:20) → 1 lapse na Review? zależy od stanu
    expect(a.schedule[0]?.recent_grades).toEqual(['Good', 'Again', 'Good']);
  });

  it('przed synchronizacją każde urządzenie widzi spójny stan, po scaleniu oba widzą ten sam', () => {
    const phoneOnly = projectJournal(phone, NOW);
    expect(phoneOnly.schedule[0]?.reps).toBe(2);
    const merged1 = projectJournal([...phone, ...desktop], NOW);
    const merged2 = projectJournal([...desktop, ...phone], NOW);
    expect(merged1).toEqual(merged2);
    expect(iso(T0)).toContain('2026');
  });

  it('konflikt epok: A usuwa i zapisuje ponownie, B w tym czasie ocenia #1 i cofa usunięcie', () => {
    const rem = removed(min(30), 'dev-a', 'brook', 1, eid(21));
    const a = [rem, saved(min(31), 'dev-a', 'brook', 2, {}, eid(22))];
    const b = [
      rating(min(32), 'dev-b', 'brook', 'Good'),
      { ...undone(min(33), 'dev-b', 'brook', 1, rem.event_id), event_id: eid(23) },
    ];
    const s1 = projectJournal([...phone, ...a, ...b], NOW);
    const s2 = projectJournal([...b, ...phone, ...a], NOW);
    expect(s1).toEqual(s2);
    expect(s1.collection.active.map((r) => r.item_id)).toEqual(['en:brook#2']);
    expect(s1.schedule[0]?.reps).toBe(0); // oceny #1 nie przechodzą na #2
  });
});
