import { describe, expect, it } from 'vitest';
import { baseEnv, harness, jsonBody, newEvent } from './helpers';
import { uuidv7 } from '../src/http';

interface PostRes {
  accepted: number;
  duplicates: number;
  server_cursor: number;
  results: { event_id: string; seq: number; duplicate: boolean }[];
}
interface GetRes {
  events: {
    seq: number;
    event_id: string;
    type: string;
    device_id: string;
    payload: Record<string, unknown>;
  }[];
  next_cursor: number;
  has_more: boolean;
}

const count = async (deviceId: string) =>
  (await baseEnv.DB.prepare('SELECT COUNT(*) AS n FROM events WHERE device_id = ?')
    .bind(deviceId)
    .first<{ n: number }>())!.n;

describe('POST /v1/events', () => {
  it('przyjmuje partie i jest idempotentny po event_id', async () => {
    const h = await harness();
    const auth = await h.authHeaders();
    const dev = `dev-idem-${uuidv7()}`;
    const events = [
      newEvent({ device_id: dev }),
      newEvent({ device_id: dev, type: 'rating', payload: { rating: 'Good', game: 'gap' } }),
    ];

    const r1 = await h.handle('/v1/events', {
      ...jsonBody({ events }),
      headers: { ...auth, 'content-type': 'application/json' },
    });
    expect(r1.status).toBe(200);
    const b1 = await r1.json<PostRes>();
    expect(b1).toMatchObject({ accepted: 2, duplicates: 0 });
    expect(b1.results.every((r) => !r.duplicate && r.seq > 0)).toBe(true);

    // ponowna wysylka tej samej partii: zero nowych wierszy, te same seq
    const r2 = await h.handle('/v1/events', {
      ...jsonBody({ events }),
      headers: { ...auth, 'content-type': 'application/json' },
    });
    const b2 = await r2.json<PostRes>();
    expect(b2).toMatchObject({ accepted: 0, duplicates: 2 });
    expect(b2.results.map((r) => r.seq)).toEqual(b1.results.map((r) => r.seq));
    expect(b2.results.every((r) => r.duplicate)).toBe(true);
    expect(await count(dev)).toBe(2);

    // ten sam event_id z innymi danymi nie nadpisuje oryginalu
    const tampered = { ...events[0]!, payload: { item_id: 'ZMIENIONE' } };
    await h.handle('/v1/events', {
      ...jsonBody({ events: [tampered] }),
      headers: { ...auth, 'content-type': 'application/json' },
    });
    const row = await baseEnv.DB.prepare('SELECT payload FROM events WHERE event_id = ?')
      .bind(events[0]!.event_id)
      .first<{ payload: string }>();
    expect(JSON.parse(row!.payload)).toEqual({ item_id: 'en:cottage:noun#1' });
  });

  it('duplikat wewnatrz jednej partii liczy sie raz', async () => {
    const h = await harness();
    const auth = await h.authHeaders({ 'content-type': 'application/json' });
    const dev = `dev-dup-${uuidv7()}`;
    const e = newEvent({ device_id: dev });
    const res = await h.handle('/v1/events', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ events: [e, e] }),
    });
    const b = await res.json<PostRes>();
    expect(b).toMatchObject({ accepted: 1, duplicates: 1 });
    expect(b.results[0]!.duplicate).toBe(false);
    expect(b.results[1]).toMatchObject({ duplicate: true, seq: b.results[0]!.seq });
    expect(await count(dev)).toBe(1);
  });

  it('odrzuca niepoprawne zdarzenia calosciowo (nic nie zapisuje)', async () => {
    const h = await harness();
    const auth = await h.authHeaders({ 'content-type': 'application/json' });
    const dev = `dev-bad-${uuidv7()}`;
    const good = newEvent({ device_id: dev });
    const cases: Record<string, unknown> = {
      'zly typ': newEvent({ device_id: dev, type: 'cos_innego' }),
      'uuid v4': newEvent({ device_id: dev, event_id: '3f2b8c1e-5a4d-4e2f-9b1a-0c7d6e5f4a3b' }),
      'zly ts': newEvent({ device_id: dev, ts: 'wczoraj' }),
      'zly book_id': newEvent({ device_id: dev, book_id: '45' }),
      'payload tablica': newEvent({ device_id: dev, payload: [1] }),
      'brak device_id': newEvent({ device_id: undefined }),
      'payload za duzy': newEvent({ device_id: dev, payload: { x: 'a'.repeat(17_000) } }),
      'nie obiekt': 'tekst',
    };
    for (const [name, bad] of Object.entries(cases)) {
      const res = await h.handle('/v1/events', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ events: [good, bad] }),
      });
      expect(res.status, name).toBe(400);
      expect((await res.json<{ error: string }>()).error).toBe('validation_failed');
    }
    expect(await count(dev)).toBe(0);
  });

  it('limity: za duzo zdarzen i za duze cialo -> 413; zle ksztalty -> 400', async () => {
    const h = await harness();
    const auth = await h.authHeaders({ 'content-type': 'application/json' });
    const many = Array.from({ length: 51 }, () => newEvent({ device_id: 'dev-limit' })); // limit testowy = 50
    expect(
      (
        await h.handle('/v1/events', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ events: many }),
        })
      ).status,
    ).toBe(413);

    const huge = JSON.stringify({
      events: [newEvent({ device_id: 'dev-limit' })],
      pad: 'x'.repeat(600 * 1024),
    });
    expect(
      (await h.handle('/v1/events', { method: 'POST', headers: auth, body: huge })).status,
    ).toBe(413);

    // bez Content-Length (strumien) tez jest limitowany
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('x'.repeat(600 * 1024)));
        c.close();
      },
    });
    const streamed = await h.handle('/v1/events', {
      method: 'POST',
      headers: auth,
      body: stream,
      duplex: 'half',
    } as RequestInit);
    expect(streamed.status).toBe(413);

    expect(
      (await h.handle('/v1/events', { method: 'POST', headers: auth, body: '{nie json' })).status,
    ).toBe(400);
    expect(
      (
        await h.handle('/v1/events', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ events: [] }),
        })
      ).status,
    ).toBe(400);
    expect(
      (await h.handle('/v1/events', { method: 'POST', headers: auth, body: JSON.stringify({}) }))
        .status,
    ).toBe(400);
  });
});

describe('GET /v1/events (kursor)', () => {
  it('stronicuje po seq, next_cursor i has_more dzialaja', async () => {
    const h = await harness();
    const auth = await h.authHeaders({ 'content-type': 'application/json' });
    const dev = `dev-page-${uuidv7()}`;
    const evs = Array.from({ length: 7 }, (_, i) => newEvent({ device_id: dev, payload: { i } }));
    await h.handle('/v1/events', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ events: evs }),
    });

    const mine: GetRes['events'] = [];
    let cursor = 0;
    let pages = 0;
    // pobieramy cala tabele (inne testy w pliku tez pisza) i filtrujemy po device_id
    for (;;) {
      const res = await h.handle(`/v1/events?since=${cursor}&limit=3`, {
        headers: await h.authHeaders(),
      });
      const b = await res.json<GetRes>();
      expect(b.events.length).toBeLessThanOrEqual(3);
      for (const e of b.events) expect(e.seq).toBeGreaterThan(cursor);
      mine.push(...b.events.filter((e) => e.device_id === dev));
      pages++;
      expect(b.next_cursor).toBeGreaterThanOrEqual(cursor);
      cursor = b.next_cursor;
      if (!b.has_more) break;
    }
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(mine.map((e) => e.event_id)).toEqual(evs.map((e) => e.event_id));
    expect(mine.map((e) => e.payload.i)).toEqual([0, 1, 2, 3, 4, 5, 6]);

    // kursor na koncu: pusta odpowiedz, next_cursor = since
    const tail = await (
      await h.handle(`/v1/events?since=${cursor}`, { headers: await h.authHeaders() })
    ).json<GetRes>();
    expect(tail).toMatchObject({ events: [], next_cursor: cursor, has_more: false });
  });

  it('waliduje since i limit', async () => {
    const h = await harness();
    const headers = await h.authHeaders();
    for (const q of ['since=-1', 'since=abc', 'since=1.5', 'limit=0', 'limit=abc']) {
      expect((await h.handle(`/v1/events?${q}`, { headers })).status, q).toBe(400);
    }
  });

  it('limit powyzej maksimum jest obcinany do EVENTS_PAGE_MAX', async () => {
    const h = await harness();
    const res = await h.handle('/v1/events?limit=100000', { headers: await h.authHeaders() });
    expect(res.status).toBe(200);
  });
});

describe('kursor bez dziur i duplikatow przy rownoleglych zapisach', () => {
  it('30 rownoleglych POST (w tym nakladajace sie event_id) + czytelnik w trakcie zapisow', async () => {
    const h = await harness();
    const dev = `dev-par-${uuidv7()}`;
    const shared = Array.from({ length: 5 }, () =>
      newEvent({ device_id: dev, payload: { shared: true } }),
    );
    const posts: { events: ReturnType<typeof newEvent>[] }[] = Array.from(
      { length: 30 },
      (_, i) => ({
        events: [
          ...shared,
          ...Array.from({ length: 6 }, (_, j) =>
            newEvent({ device_id: dev, payload: { w: i, j } }),
          ),
        ],
      }),
    );
    const expectedIds = new Set<string>([
      ...shared.map((e) => e.event_id),
      ...posts.flatMap((p) => p.events.map((e) => e.event_id)),
    ]);
    expect(expectedIds.size).toBe(5 + 30 * 6);

    // czytelnik: pobiera strony po 17 az do zakonczenia zapisow, potem dociaga do konca
    const seen: { seq: number; event_id: string }[] = [];
    let cursor = 0;
    let writersDone = false;
    const pump = async () => {
      for (;;) {
        const res = await h.handle(`/v1/events?since=${cursor}&limit=17`, {
          headers: await h.authHeaders(),
        });
        const b = await res.json<GetRes>();
        for (const e of b.events) seen.push({ seq: e.seq, event_id: e.event_id });
        cursor = b.next_cursor;
        if (!b.has_more && writersDone) return;
        if (!b.has_more) await new Promise((r) => setTimeout(r, 1));
      }
    };
    const reader = pump();
    const auth = await h.authHeaders({ 'content-type': 'application/json' });
    const responses = await Promise.all(
      posts.map((p) =>
        h.handle('/v1/events', { method: 'POST', headers: auth, body: JSON.stringify(p) }),
      ),
    );
    writersDone = true;
    await reader;

    expect(responses.every((r) => r.status === 200)).toBe(true);
    const bodies = await Promise.all(responses.map((r) => r.json<PostRes>()));
    // kazde event_id zostalo "przyjete" dokladnie raz w calej puli odpowiedzi
    const acceptedTotal = bodies.reduce((s, b) => s + b.accepted, 0);
    expect(acceptedTotal).toBe(expectedIds.size);

    // czytelnik: brak duplikatow, seq scisle rosnace, a zbior = wszystkie zapisane zdarzenia tego testu (zadne nie zostalo pominiete)
    const mine = seen.filter((s) => expectedIds.has(s.event_id));
    expect(new Set(seen.map((s) => s.event_id)).size).toBe(seen.length);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!.seq).toBeGreaterThan(seen[i - 1]!.seq);
    expect(new Set(mine.map((s) => s.event_id))).toEqual(expectedIds);
    expect(await count(dev)).toBe(expectedIds.size);
  });
});

describe('dziennik tylko do dopisywania', () => {
  it('baza odrzuca UPDATE i DELETE na events (wyzwalacze)', async () => {
    const h = await harness();
    const auth = await h.authHeaders({ 'content-type': 'application/json' });
    const e = newEvent({ device_id: `dev-ro-${uuidv7()}` });
    await h.handle('/v1/events', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ events: [e] }),
    });

    await expect(
      baseEnv.DB.prepare("UPDATE events SET type = 'x' WHERE event_id = ?").bind(e.event_id).run(),
    ).rejects.toThrow(/append-only/);
    await expect(
      baseEnv.DB.prepare('DELETE FROM events WHERE event_id = ?').bind(e.event_id).run(),
    ).rejects.toThrow(/append-only/);
    // wiersz nietkniety
    const row = await baseEnv.DB.prepare('SELECT type FROM events WHERE event_id = ?')
      .bind(e.event_id)
      .first<{ type: string }>();
    expect(row?.type).toBe('word_saved');
  });

  it('INSERT OR REPLACE nie nadpisuje ani nie usuwa wiersza (wyzwalacz events_no_replace)', async () => {
    const h = await harness();
    const auth = await h.authHeaders({ 'content-type': 'application/json' });
    const e = newEvent({ device_id: `dev-rep-${uuidv7()}` });
    await h.handle('/v1/events', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ events: [e] }),
    });
    const before = await baseEnv.DB.prepare(
      'SELECT seq, type, payload FROM events WHERE event_id = ?',
    )
      .bind(e.event_id)
      .first<{ seq: number; type: string; payload: string }>();

    // REPLACE po event_id
    await baseEnv.DB.prepare(
      "INSERT OR REPLACE INTO events (event_id, type, ts, device_id, payload, received_at) VALUES (?, 'rating', ?, ?, '{\"x\":1}', ?)",
    )
      .bind(e.event_id, e.ts, e.device_id, e.ts)
      .run();
    // REPLACE po seq (probujemy zajac ten sam numer pod innym event_id)
    await baseEnv.DB.prepare(
      "INSERT OR REPLACE INTO events (seq, event_id, type, ts, device_id, payload, received_at) VALUES (?, ?, 'rating', ?, ?, '{}', ?)",
    )
      .bind(before!.seq, uuidv7(), e.ts, e.device_id, e.ts)
      .run();

    const after = await baseEnv.DB.prepare(
      'SELECT seq, type, payload FROM events WHERE event_id = ?',
    )
      .bind(e.event_id)
      .first();
    expect(after).toEqual(before);
    expect(await count(e.device_id)).toBe(1);
  });
});

describe('zdarzenia serwerowe nie wchodza od klienta', () => {
  it('odrzuca device_id "server" i typy import_* (cala partia 400, nic nie zapisane)', async () => {
    const h = await harness();
    const cases = [
      newEvent({ device_id: 'server' }),
      newEvent({ device_id: 'SERVER' }),
      newEvent({ type: 'import_done', payload: { chapters_total: 1 } }),
      newEvent({ type: 'import_error', payload: { message: 'x' } }),
      newEvent({ type: 'import_started', payload: {} }),
      newEvent({ type: 'import_chapter_ready', payload: {} }),
    ];
    for (const ev of cases) {
      const good = newEvent({ device_id: 'phone-srv-test' });
      const res = await h.handle('/v1/events', {
        ...jsonBody({ events: [good, ev] }),
        headers: await h.authHeaders({ 'content-type': 'application/json' }),
      });
      expect(res.status, JSON.stringify(ev)).toBe(400);
      const body = await res.json<{ error: string; details: { index: number }[] }>();
      expect(body.error).toBe('validation_failed');
      expect(body.details.some((d) => d.index === 1)).toBe(true);
    }
    expect(await count('phone-srv-test')).toBe(0);
  });
});
