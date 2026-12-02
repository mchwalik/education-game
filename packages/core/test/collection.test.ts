import { describe, expect, it } from 'vitest';
import {
  foldCollection,
  nextItemIdForSave,
  prepareEvents,
  parseItemId,
  tsToMs,
  compareEvents,
} from '../src/index.ts';
import { eid, min, rating, removed, saved, undone, ev, iso, T0 } from './helpers.ts';

const fold = (events: Parameters<typeof prepareEvents>[0]) => foldCollection(prepareEvents(events));

describe('D1: tożsamość hasła', () => {
  it('parsuje lemat, frazę i czasownik frazowy bez części mowy', () => {
    expect(parseItemId('en:brook#1')).toEqual({
      lemmaKey: 'en:brook',
      lemma: 'brook',
      epoch: 1,
      kind: 'word',
    });
    expect(parseItemId('en:phrase:in spite of#3')?.kind).toBe('phrase');
    expect(parseItemId('en:give+up#2')?.kind).toBe('pair');
    expect(parseItemId('en:brook')).toBeNull();
    expect(parseItemId('en:brook#0')).toBeNull();
    expect(parseItemId('pl:x#1')).toBeNull();
  });
});

describe('D5: czas i porządek', () => {
  it('ts musi być UTC (Z); przesunięcie strefy jest odrzucane, ułamek obcinany do ms', () => {
    expect(tsToMs('2026-12-01T10:00:00Z')).toBe(T0);
    expect(tsToMs('2026-12-01T10:00:00.123456Z')).toBe(T0 + 123);
    expect(tsToMs('2026-12-01T11:00:00+01:00')).toBeNull();
    expect(tsToMs('2026-02-31T10:00:00Z')).toBeNull();
    expect(tsToMs('nie data')).toBeNull();
  });
  it('porządek (ts, device_id, event_id), nie seq', () => {
    const a = { ...saved(min(0), 'dev-b', 'x', 1, {}, eid(2)), seq: 1 };
    const b = { ...saved(min(0), 'dev-a', 'y', 1, {}, eid(9)), seq: 99 };
    expect(compareEvents(a, b)).toBeGreaterThan(0);
    const c = saved(min(0), 'dev-a', 'z', 1, {}, eid(1));
    expect(compareEvents(c, b)).toBeLessThan(0);
  });
  it('odrzuca nieprawidłowe ts i duplikaty event_id, nie przerywając składania', () => {
    const diag = { invalid: [], duplicates: 0, badPayload: [] } as Parameters<
      typeof prepareEvents
    >[1];
    const good = saved(min(0), 'dev-a', 'brook');
    const out = prepareEvents(
      [good, { ...good }, { ...saved(min(1), 'dev-a', 'x'), ts: '2026-12-01T11:00:00+01:00' }],
      diag,
    );
    expect(out).toHaveLength(1);
    expect(diag!.duplicates).toBe(1);
    expect(diag!.invalid).toHaveLength(1);
  });
});

describe('kolekcja z epokami', () => {
  it('zapis → aktywne; usunięcie → w koszu; cofnięcie → wraca z tą samą epoką i ocenami', () => {
    const rem = removed(min(5), 'dev-a', 'brook');
    const r = rating(min(3), 'dev-a', 'brook', 'Good');
    const s1 = fold([saved(min(0), 'dev-a', 'brook'), r]);
    expect(s1.active.map((x) => x.item_id)).toEqual(['en:brook#1']);
    const s2 = fold([saved(min(0), 'dev-a', 'brook'), r, rem]);
    expect(s2.active).toHaveLength(0);
    expect(s2.removed[0]?.item_id).toBe('en:brook#1');
    const s3 = fold([
      saved(min(0), 'dev-a', 'brook'),
      r,
      rem,
      undone(min(6), 'dev-a', 'brook', 1, rem.event_id),
    ]);
    expect(s3.active[0]?.epoch).toBe(1);
    expect(s3.active[0]?.ratings).toHaveLength(1);
  });

  it('ponowny zapis po usunięciu otwiera epokę 2; oceny epoki 1 jej nie dotyczą', () => {
    const rem = removed(min(5), 'dev-a', 'brook');
    const st = fold([
      saved(min(0), 'dev-a', 'brook'),
      rating(min(3), 'dev-a', 'brook', 'Good'),
      rem,
      saved(min(8), 'dev-a', 'brook', 2),
    ]);
    expect(nextItemIdForSave(st, 'en:brook')).toEqual({
      itemId: 'en:brook#2',
      alreadyActive: true,
    });
    expect(st.active).toHaveLength(1);
    expect(st.active[0]?.epoch).toBe(2);
    expect(st.active[0]?.ratings).toHaveLength(0);
    const afterRemovalOnly = fold([saved(min(0), 'dev-a', 'brook'), rem]);
    expect(nextItemIdForSave(afterRemovalOnly, 'en:brook')).toEqual({
      itemId: 'en:brook#2',
      alreadyActive: false,
    });
  });

  it('K1: dwa urządzenia zapisały ten sam lemat offline — jeden wpis, konteksty połączone', () => {
    const st = fold([
      saved(min(1), 'dev-b', 'brook', 1, { sentence_id: 'g45:c01:s0002', sentence: 'B sentence' }),
      saved(min(0), 'dev-a', 'brook', 1, {
        sentence_id: 'g45:c01:s0001',
        sentence: 'A sentence',
        gloss: 'strumień',
      }),
    ]);
    expect(st.active).toHaveLength(1);
    expect(st.active[0]?.gloss).toBe('strumień'); // pierwszy wg D5
    expect(st.active[0]?.contexts.map((c) => c.sentence)).toEqual(['A sentence', 'B sentence']);
  });

  it('K2: usunięcie wygrywa z zapisem tej samej epoki niezależnie od ts', () => {
    const early = fold([removed(min(0), 'dev-a', 'brook'), saved(min(5), 'dev-b', 'brook')]);
    const late = fold([saved(min(0), 'dev-b', 'brook'), removed(min(5), 'dev-a', 'brook')]);
    expect(early.active).toHaveLength(0);
    expect(late.active).toHaveLength(0);
  });

  it('K2: dwa równoległe usunięcia — cofnięcie jednego nie przywraca hasła', () => {
    const rA = removed(min(5), 'dev-a', 'brook');
    const rB = removed(min(6), 'dev-b', 'brook');
    const st = fold([
      saved(min(0), 'dev-a', 'brook'),
      rA,
      rB,
      undone(min(7), 'dev-a', 'brook', 1, rA.event_id),
    ]);
    expect(st.active).toHaveLength(0);
    const both = fold([
      saved(min(0), 'dev-a', 'brook'),
      rA,
      rB,
      undone(min(7), 'dev-a', 'brook', 1, rA.event_id),
      undone(min(8), 'dev-a', 'brook', 1, rB.event_id),
    ]);
    expect(both.active).toHaveLength(1);
  });

  it('K3: cofnięcie przed dotarciem usunięcia nie ma skutku, a po dotarciu działa', () => {
    const rem = removed(min(5), 'dev-a', 'brook');
    const un = undone(min(6), 'dev-b', 'brook', 1, rem.event_id);
    expect(fold([saved(min(0), 'dev-a', 'brook'), un]).active).toHaveLength(1);
    expect(fold([saved(min(0), 'dev-a', 'brook'), un, rem]).active).toHaveLength(1);
  });

  it('K4: A usuwa #1 i zapisuje #2, B cofa usunięcie #1 → aktywne tylko #2, #1 superseded', () => {
    const rem = removed(min(5), 'dev-a', 'brook', 1);
    const events = [
      saved(min(0), 'dev-a', 'brook', 1),
      rating(min(2), 'dev-a', 'brook', 'Good', {}, 1),
      rem,
      saved(min(6), 'dev-a', 'brook', 2),
      undone(min(7), 'dev-b', 'brook', 1, rem.event_id),
    ];
    const st = fold(events);
    expect(st.active.map((x) => x.item_id)).toEqual(['en:brook#2']);
    expect(st.epochs.find((x) => x.item_id === 'en:brook#1')?.status).toBe('superseded');
    expect(st.highestEpoch['en:brook']).toBe(2);
  });

  it('K4: najwyższa epoka usunięta, niższa nieusunięta (cofnięte) → aktywna jest niższa', () => {
    const r1 = removed(min(5), 'dev-a', 'brook', 1);
    const st = fold([
      saved(min(0), 'dev-a', 'brook', 1),
      r1,
      saved(min(6), 'dev-a', 'brook', 2),
      removed(min(7), 'dev-b', 'brook', 2),
      undone(min(8), 'dev-b', 'brook', 1, r1.event_id),
    ]);
    expect(st.active.map((x) => x.item_id)).toEqual(['en:brook#1']);
  });

  it('K5/K6: oceny usuniętej epoki zostają w rekordzie; epoka bez zapisu nie tworzy wpisu', () => {
    const st = fold([
      rating(min(1), 'dev-b', 'ghost', 'Good'),
      saved(min(0), 'dev-a', 'brook'),
      removed(min(2), 'dev-a', 'brook'),
      rating(min(3), 'dev-b', 'brook', 'Good'),
    ]);
    expect(st.epochs.map((e) => e.item_id)).toEqual(['en:brook#1']);
    expect(st.removed[0]?.ratings).toHaveLength(1);
  });

  it('zdarzenia z uszkodzonym payloadem są pomijane z diagnostyką', () => {
    const diag = { invalid: [], duplicates: 0, badPayload: [] } as Parameters<
      typeof foldCollection
    >[1];
    const bad = ev('word_saved', min(0), 'dev-a', { item_id: 'brook' });
    foldCollection(prepareEvents([bad]), diag);
    expect(diag!.badPayload).toHaveLength(1);
    expect(iso(T0)).toBe('2026-12-01T10:00:00.000Z');
  });
});
