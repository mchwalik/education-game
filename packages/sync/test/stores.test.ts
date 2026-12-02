import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { IdbStore, MemoryStore, type SyncEvent, type SyncStore } from '../src/index.ts';

const mk = (n: number, type = 'rating'): SyncEvent => ({
  event_id: `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`,
  type,
  ts: '2026-12-01T10:00:00.000Z',
  device_id: 'dev-a',
  book_id: null,
  payload: { n },
});

const factories: [string, () => Promise<SyncStore>][] = [
  ['MemoryStore', async () => new MemoryStore(() => new Date('2026-12-01T12:00:00Z'))],
  [
    'IdbStore (fake-indexeddb)',
    async () =>
      IdbStore.open({ factory: new IDBFactory(), now: () => new Date('2026-12-01T12:00:00Z') }),
  ],
];

for (const [name, make] of factories) {
  describe(`kontrakt SyncStore: ${name}`, () => {
    let store: SyncStore;
    afterEach(() => store?.close());

    it('appendLocal jest idempotentny, kolejka zachowuje kolejność dopisania', async () => {
      store = await make();
      await store.appendLocal(mk(3));
      await store.appendLocal(mk(1));
      await store.appendLocal(mk(3));
      await store.appendLocal(mk(2));
      expect((await store.pending(10)).map((e) => (e.payload as { n: number }).n)).toEqual([
        3, 1, 2,
      ]);
      expect(await store.pendingCount()).toBe(3);
      expect((await store.pending(2)).length).toBe(2);
      expect(await store.readLog()).toHaveLength(3);
    });

    it('markSent zdejmuje z kolejki, ale zostawia w dzienniku', async () => {
      store = await make();
      await store.appendLocal(mk(1));
      await store.appendLocal(mk(2));
      await store.markSent([mk(1).event_id, 'nieznany']);
      expect((await store.pending(10)).map((e) => e.event_id)).toEqual([mk(2).event_id]);
      expect(await store.readLog()).toHaveLength(2);
    });

    it('park odkłada poza kolejkę z powodem; requeueParked wraca', async () => {
      store = await make();
      await store.appendLocal(mk(1));
      await store.appendLocal(mk(2));
      await store.park([{ event_id: mk(1).event_id, reason: 'zły typ' }]);
      expect(await store.pendingCount()).toBe(1);
      const p = await store.parked();
      expect(p).toHaveLength(1);
      expect(p[0]).toMatchObject({ reason: 'zły typ', parked_at: '2026-12-01T12:00:00.000Z' });
      expect(await store.requeueParked()).toBe(1);
      expect(await store.pendingCount()).toBe(2);
      expect(await store.parked()).toHaveLength(0);
    });

    it('ingestRemote pomija znane zdarzenia, zapisuje kursor i nie cofa go', async () => {
      store = await make();
      await store.appendLocal(mk(1));
      const remote = [
        { ...mk(1), seq: 1 },
        { ...mk(2), seq: 2 },
      ];
      expect(await store.ingestRemote(remote, 2)).toEqual({ added: 1 });
      expect(await store.getCursor()).toBe(2);
      await store.ingestRemote([], 1);
      expect(await store.getCursor()).toBe(2);
      expect(await store.readLog()).toHaveLength(2);
      expect(await store.pendingCount()).toBe(1); // pobranie nie zdejmuje własnego z kolejki
    });
  });
}

describe('IdbStore: trwałość między otwarciami', () => {
  it('kolejka i kursor przeżywają zamknięcie i ponowne otwarcie bazy', async () => {
    const factory = new IDBFactory();
    const a = await IdbStore.open({ factory });
    await a.appendLocal(mk(1));
    await a.ingestRemote([{ ...mk(2), seq: 5 }], 5);
    a.close();
    const b = await IdbStore.open({ factory });
    expect(await b.pendingCount()).toBe(1);
    expect(await b.getCursor()).toBe(5);
    expect(await b.readLog()).toHaveLength(2);
    b.close();
  });
});
