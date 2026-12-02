import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { projectJournal } from '@eg/core';
import {
  IdbStore,
  MemoryStore,
  requestPersistentStorage,
  SyncClient,
  type SyncEvent,
  type SyncStatus,
  type SyncStore,
} from '../src/index.ts';
import { FakeServer } from './fake-server.ts';

const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const ev = (n: number, device = 'dev-a', type = 'reading_position', at = n): SyncEvent => ({
  event_id: id(n),
  type,
  ts: new Date(Date.UTC(2026, 11, 1, 10, 0, at)).toISOString(),
  device_id: device,
  book_id: 'gutenberg:45',
  payload: { sentence_id: 'g45:c01:s0001', chapter: 1, index: n },
});

function setup(over: { server?: FakeServer; store?: SyncStore; batchSize?: number } = {}) {
  const server = over.server ?? new FakeServer();
  const store = over.store ?? new MemoryStore();
  const sleeps: number[] = [];
  const statuses: SyncStatus[] = [];
  const client = new SyncClient({
    store,
    baseUrl: 'https://eg.test',
    fetch: server.fetch as typeof fetch,
    batchSize: over.batchSize,
    random: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    onStatus: (s) => statuses.push(s),
  });
  return { server, store, client, sleeps, statuses };
}

describe('wysyłka i pobieranie', () => {
  it('wysyła kolejkę partiami po batchSize, opróżnia ją i zapisuje kursor', async () => {
    const { server, store, client } = setup({ batchSize: 2 });
    for (let i = 1; i <= 5; i++) await client.record(ev(i));
    const r = await client.syncOnce();
    expect(r).toMatchObject({ ok: true, pushed: 5, duplicates: 0, pendingLeft: 0, cursor: 5 });
    expect(server.calls.filter((c) => c.method === 'POST').map((c) => c.size)).toEqual([2, 2, 1]);
    expect(await store.pendingCount()).toBe(0);
    expect(await store.getCursor()).toBe(5);
    expect(await store.readLog()).toHaveLength(5); // własne zdarzenia z powrotu nie dublują się
  });

  it('pobiera strony z kursorem aż do wyczerpania (has_more)', async () => {
    const server = new FakeServer();
    for (let i = 1; i <= 7; i++) server.events.push({ ...ev(i, 'dev-b'), seq: i });
    const store = new MemoryStore();
    const client = new SyncClient({
      store,
      baseUrl: 'https://eg.test',
      fetch: server.fetch as typeof fetch,
      pageLimit: 3,
    });
    const r = await client.syncOnce();
    expect(r).toMatchObject({ ok: true, pulled: 7, cursor: 7 });
    expect(server.calls.filter((c) => c.method === 'GET').map((c) => c.url)).toEqual([
      '/v1/events?since=0&limit=3',
      '/v1/events?since=3&limit=3',
      '/v1/events?since=6&limit=3',
    ]);
    // kolejna synchronizacja nie pobiera nic nowego
    expect((await client.syncOnce()).pulled).toBe(0);
  });

  it('idempotencja: odpowiedź zgubiona po zapisie → ponowienie daje duplikaty, nic nie ginie ani nie dubluje się', async () => {
    const { server, store, client, sleeps } = setup();
    await client.record(ev(1));
    await client.record(ev(2));
    server.faults.push('network-after-write');
    const r = await client.syncWithRetry();
    expect(r.ok).toBe(true);
    expect(r.duplicates).toBe(2);
    expect(server.events).toHaveLength(2);
    expect(await store.pendingCount()).toBe(0);
    expect(sleeps).toHaveLength(1);
  });

  it('jednoczesne syncOnce łączą się w jeden przebieg', async () => {
    const { server, client } = setup();
    await client.record(ev(1));
    const [a, b] = await Promise.all([client.syncOnce(), client.syncOnce()]);
    expect(a).toBe(b);
    expect(server.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });
});

describe('ponawianie z odczekaniem', () => {
  it('wykładnicze odczekanie przy błędach sieci i 5xx; kolejka nietknięta do skutku', async () => {
    const { server, store, client, sleeps, statuses } = setup();
    await client.record(ev(1));
    server.faults.push('network', 'http500', 'network');
    const r = await client.syncWithRetry();
    expect(r.ok).toBe(true);
    expect(sleeps).toEqual([1000, 2000, 4000]);
    expect(statuses).toContain('offline');
    expect(statuses).toContain('retrying');
    expect(await store.pendingCount()).toBe(0);
  });

  it('Retry-After z 429 wyznacza dolną granicę odczekania', async () => {
    const { server, client, sleeps } = setup();
    await client.record(ev(1));
    server.faults.push('http429');
    await client.syncWithRetry();
    expect(sleeps).toEqual([7000]);
  });

  it('po wyczerpaniu prób zwraca niepowodzenie, a kolejka zostaje', async () => {
    const { server, store, client, sleeps } = setup();
    await client.record(ev(1));
    for (let i = 0; i < 20; i++) server.faults.push('network');
    const r = await client.syncWithRetry();
    expect(r).toMatchObject({ ok: false, reason: 'offline', pendingLeft: 1 });
    expect(sleeps).toHaveLength(5); // 6 prób, 5 przerw
    expect(await store.pendingCount()).toBe(1);
  });
});

describe('wygaśnięcie sesji Access (B7)', () => {
  for (const fault of ['html', 'redirect', 'opaqueredirect', 'http401'] as const) {
    it(`${fault} → reauth_required, kolejka bez zmian, bez ponawiania w pętli`, async () => {
      const { server, store, client, sleeps, statuses } = setup();
      await client.record(ev(1));
      await client.record(ev(2));
      server.faults.push(fault);
      const r = await client.syncWithRetry();
      expect(r).toMatchObject({ ok: false, reason: 'reauth_required', pendingLeft: 2 });
      expect(client.status).toBe('reauth_required');
      expect(statuses).toContain('reauth_required');
      expect(sleeps).toHaveLength(0);
      expect(await store.pendingCount()).toBe(2);
      expect(server.events).toHaveLength(0);
      // po zalogowaniu: resume() wysyła wszystko
      const r2 = await client.resume();
      expect(r2).toMatchObject({ ok: true, pushed: 2, pendingLeft: 0 });
      expect(client.status).toBe('idle');
    });
  }

  it('HTML przy pobieraniu (po udanej wysyłce) też daje reauth_required', async () => {
    const server = new FakeServer();
    const store = new MemoryStore();
    let n = 0;
    const client = new SyncClient({
      store,
      baseUrl: 'https://eg.test',
      fetch: (async (...a: Parameters<typeof fetch>) => {
        if (++n === 2) server.faults.push('html'); // 1. wywołanie = POST, 2. = GET
        return server.fetch(...a);
      }) as typeof fetch,
    });
    await client.record(ev(9));
    const r = await client.syncOnce();
    expect(r).toMatchObject({ ok: false, reason: 'reauth_required', pushed: 1, pendingLeft: 0 });
    expect(client.status).toBe('reauth_required');
  });
});

describe('odporność na złe zdarzenia', () => {
  it('400 validation_failed z details: odkłada tylko winne, resztę wysyła', async () => {
    const { server, store, client } = setup();
    await client.record(ev(1));
    await client.record(ev(2, 'dev-a', 'bad_type'));
    await client.record(ev(3));
    const r = await client.syncOnce();
    expect(r).toMatchObject({ ok: true, pushed: 2, parked: 1, pendingLeft: 0 });
    expect((await store.parked()).map((p) => p.event.event_id)).toEqual([id(2)]);
    expect(server.events.map((e) => e.event_id)).toEqual([id(1), id(3)]);
  });

  it('400 bez details: bisekcja izoluje winne zdarzenie', async () => {
    const server = new FakeServer();
    server.hideDetails = true;
    const { store, client } = setup({ server });
    for (let i = 1; i <= 6; i++)
      await client.record(ev(i, 'dev-a', i === 4 ? 'bad_type' : 'reading_position'));
    const r = await client.syncOnce();
    expect(r).toMatchObject({ ok: true, pushed: 5, parked: 1 });
    expect((await store.parked())[0]?.event.event_id).toBe(id(4));
  });

  it('413: zmniejsza partię o połowę i kończy sukcesem', async () => {
    const server = new FakeServer();
    server.maxBatch = 3;
    const { store, client } = setup({ server });
    for (let i = 1; i <= 8; i++) await client.record(ev(i));
    const r = await client.syncOnce();
    expect(r).toMatchObject({ ok: true, pushed: 8, parked: 0 });
    expect(await store.pendingCount()).toBe(0);
  });

  it('błąd klienta (np. 400 invalid_json) nie odkłada zdarzeń', async () => {
    const store = new MemoryStore();
    await store.appendLocal(ev(1));
    const c = new SyncClient({
      store,
      baseUrl: 'https://eg.test',
      fetch: (async () =>
        new Response(JSON.stringify({ error: 'invalid_json', message: 'x' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    });
    const r = await c.syncOnce();
    expect(r).toMatchObject({ ok: false, reason: 'bad_response', pendingLeft: 1, parked: 0 });
  });

  it('odrzuca zdarzenie z ts nie-UTC już przy zapisie lokalnym', async () => {
    const { client } = setup();
    await expect(client.record({ ...ev(1), ts: '2026-12-01T11:00:00+01:00' })).rejects.toThrow(
      /UTC/,
    );
  });
});

describe('storage.persist()', () => {
  it('prosi o trwały magazyn przy starcie i raportuje wynik', async () => {
    let asked = 0;
    const r = await requestPersistentStorage({
      persisted: async () => false,
      persist: async () => {
        asked++;
        return true;
      },
    });
    expect(r).toEqual({ supported: true, persisted: true, alreadyPersisted: false });
    expect(asked).toBe(1);
    expect(await requestPersistentStorage(undefined)).toMatchObject({ supported: false });
    const denied = await requestPersistentStorage({ persist: async () => false });
    expect(denied).toMatchObject({ supported: true, persisted: false });
  });

  it('start() wywołuje persist i zatrzymuje się stop()', async () => {
    const { client } = setup();
    let asked = 0;
    await client.start({
      intervalMs: 3_600_000,
      target: new EventTarget(),
      storage: {
        persist: async () => {
          asked++;
          return false;
        },
      },
    });
    expect(asked).toBe(1);
    expect(client.persistence?.supported).toBe(true);
    client.stop();
  });
});

describe('dwa urządzenia przez serwer i IndexedDB (z @eg/core)', () => {
  it('oba urządzenia po synchronizacji składają identyczny stan, niezależnie od kolejności wysyłki', async () => {
    const server = new FakeServer();
    const mkClient = async (device: string) => {
      const store = await IdbStore.open({ factory: new IDBFactory() });
      return {
        store,
        client: new SyncClient({
          store,
          baseUrl: 'https://eg.test',
          fetch: server.fetch as typeof fetch,
        }),
        device,
      };
    };
    const phone = await mkClient('dev-phone');
    const desk = await mkClient('dev-desk');
    const save: SyncEvent = {
      event_id: id(100),
      type: 'word_saved',
      ts: '2026-12-01T09:50:00.000Z',
      device_id: 'dev-phone',
      book_id: null,
      payload: {
        item_id: 'en:brook#1',
        kind: 'word',
        word: 'brook',
        lemma: 'brook',
        gloss: 'strumień',
        source: 'reading',
      },
    };
    const rate = (n: number, device: string, at: string, grade: string): SyncEvent => ({
      event_id: id(n),
      type: 'rating',
      ts: at,
      device_id: device,
      book_id: null,
      payload: {
        item_id: 'en:brook#1',
        game: 1,
        grade,
        solved: grade === 'Good',
        task_id: id(n + 500),
      },
    });
    await phone.client.record(save);
    await phone.client.syncOnce();
    await desk.client.syncOnce();
    // offline na obu
    await phone.client.record(rate(1, 'dev-phone', '2026-12-01T10:00:00.000Z', 'Good'));
    await phone.client.record(rate(3, 'dev-phone', '2026-12-01T10:20:00.000Z', 'Good'));
    await desk.client.record(rate(2, 'dev-desk', '2026-12-01T10:10:00.000Z', 'Again'));
    // komputer synchronizuje pierwszy
    await desk.client.syncOnce();
    await phone.client.syncOnce();
    await desk.client.syncOnce();
    const now = new Date('2026-12-05T00:00:00Z');
    const a = projectJournal(await phone.store.readLog(), now);
    const b = projectJournal(await desk.store.readLog(), now);
    expect(a).toEqual(b);
    expect(a.schedule[0]?.recent_grades).toEqual(['Good', 'Again', 'Good']);
    expect(server.events.map((e) => e.event_id)).toEqual([id(100), id(2), id(1), id(3)]); // seq ≠ czas
    phone.store.close();
    desk.store.close();
  });
});
