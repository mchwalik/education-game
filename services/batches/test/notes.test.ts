import { beforeEach, describe, expect, it } from 'vitest';
import { clearCache } from '../src/github';
import { REST, rpc, setup, DAY } from './helpers';
import { NOTE_BODY_MAX, NOTE_SHOT_MAX } from '../src/notes';

beforeEach(() => clearCache());

const DEV_A = 'a1bb189e-8bf9-4888-9912-ace4e6543002';
const DEV_B = 'b1bb189e-8bf9-4888-9912-ace4e6543002';
const IP = '203.0.113.9';
const SHOT = 'data:image/jpeg;base64,' + btoa('\xff\xd8\xff\xe0 fake jpeg \xff\xd9');

type T = ReturnType<typeof setup>;

function note(over: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(),
    text: 'Przycisk „Dalej” jest za mały.',
    screen: { id: 'czytanie', name: 'Czytanie' },
    context: { book: '45', sentence_id: 'g45:c01:s0003' },
    app_version: '0.3.1',
    created_at: '2030-01-01T10:00:00.000Z',
    ...over,
  };
}

function postNote(body: unknown, device: string | null = DEV_A, raw = false) {
  const headers: Record<string, string> = {
    'cf-connecting-ip': IP,
    'content-type': 'application/json',
  };
  if (device !== null) headers['x-eg-device'] = device;
  return new Request(`${REST}/p/v1/notes`, {
    method: 'POST',
    headers,
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

function ownerReq(device: string | null) {
  const headers: Record<string, string> = { 'cf-connecting-ip': IP };
  if (device !== null) headers['x-eg-device'] = device;
  return new Request(`${REST}/p/v1/notes/owner`, { headers });
}

async function tool(t: T, name: string, args: Record<string, unknown> = {}) {
  const res = await t.call(
    rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } }),
  );
  expect(res.status).toBe(200);
  const j = (await res.json()) as {
    result: {
      isError: boolean;
      structuredContent: Record<string, unknown>;
      content: { type: string; text?: string; data?: string; mimeType?: string }[];
    };
  };
  expect(JSON.parse(j.result.content[0]!.text!)).toEqual(j.result.structuredContent);
  return j.result;
}

/** Każdy test zaczyna bez właściciela (DO „global” jest wspólny dla testów). */
async function fresh(over: Parameters<typeof setup>[0] = {}) {
  const t = setup(over);
  await tool(t, 'notes_reset_owner');
  return t;
}

describe('/p/v1/notes — zapis, idempotencja, TOFU', () => {
  it('owner: bez właściciela claimed=false; zły/brak nagłówka = nie-właściciel (200)', async () => {
    const t = await fresh();
    for (const d of [DEV_A, null, 'test-srv-agent']) {
      const r = await t.call(ownerReq(d));
      expect(r.status).toBe(200);
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(await r.json()).toEqual({ owner: false, claimed: false });
    }
    const p = await t.call(new Request(`${REST}/p/v1/notes/owner`, { method: 'POST' }));
    expect(p.status).toBe(405);
  });

  it('pierwsza uwaga zajmuje właściciela; powtórzone id -> 200 ten sam numer; inne urządzenie -> 403', async () => {
    const t = await fresh();
    const n = note({ shot: SHOT });
    const r1 = await t.call(postNote(n));
    expect(r1.status).toBe(201);
    const j1 = (await r1.json()) as { ok: boolean; id: string; number: string };
    expect(j1).toMatchObject({ ok: true, id: n.id });
    expect(j1.number).toMatch(/^U-P\d{3,}$/);

    const r2 = await t.call(postNote({ ...n, text: 'inna treść' }));
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, id: n.id, number: j1.number });

    const r3 = await t.call(postNote(note()));
    expect(r3.status).toBe(201);
    const j3 = (await r3.json()) as { number: string };
    expect(Number(j3.number.slice(3))).toBe(Number(j1.number.slice(3)) + 1);

    expect(await (await t.call(ownerReq(DEV_A))).json()).toEqual({ owner: true, claimed: true });
    expect(await (await t.call(ownerReq(DEV_B))).json()).toEqual({ owner: false, claimed: true });
    expect(await (await t.call(ownerReq('test-srv-agent'))).json()).toEqual({
      owner: false,
      claimed: true,
    });

    const r4 = await t.call(postNote(note(), DEV_B));
    expect(r4.status).toBe(403);
    expect(await r4.json()).toMatchObject({ error: 'not_owner' });
    // ten sam id z obcego urządzenia też 403 (nie ujawnia numeru)
    expect((await t.call(postNote(n, DEV_B))).status).toBe(403);
  });

  it('notes_reset_owner zwalnia właściciela: następne urządzenie przejmuje', async () => {
    const t = await fresh();
    expect((await t.call(postNote(note()))).status).toBe(201);
    const r = await tool(t, 'notes_reset_owner');
    expect(r.structuredContent).toEqual({ ok: true, was_claimed: true });
    expect((await t.call(postNote(note(), DEV_B))).status).toBe(201);
    expect(await (await t.call(ownerReq(DEV_B))).json()).toEqual({ owner: true, claimed: true });
    expect((await t.call(postNote(note(), DEV_A))).status).toBe(403);
  });

  it('walidacja: urządzenie, pola, rozmiary, metoda', async () => {
    const t = await fresh();
    const expectErr = async (req: Request, status: number, code: string) => {
      const r = await t.call(req);
      expect(r.status).toBe(status);
      expect(await r.json()).toMatchObject({ error: code });
    };
    await expectErr(postNote(note(), null), 400, 'device_required');
    await expectErr(postNote(note(), 'nie-uuid'), 400, 'bad_device');
    await expectErr(postNote('{x', DEV_A, true), 400, 'bad_json');
    await expectErr(postNote(note({ id: 'abc' })), 400, 'bad_note_id');
    await expectErr(postNote(note({ text: 'x'.repeat(4001) })), 400, 'bad_note');
    await expectErr(postNote(note({ text: 5 })), 400, 'bad_note');
    await expectErr(postNote(note({ text: '  ' })), 400, 'bad_note');
    await expectErr(postNote(note({ screen: 'czytanie' })), 400, 'bad_note');
    await expectErr(postNote(note({ created_at: 'wczoraj' })), 400, 'bad_note');
    await expectErr(postNote(note({ context: [1] })), 400, 'bad_note');
    await expectErr(postNote(note({ context: { a: 'x'.repeat(4100) } })), 413, 'context_too_large');
    await expectErr(postNote(note({ shot: 'data:text/html;base64,AAAA' })), 400, 'bad_shot');
    await expectErr(postNote(note({ shot: 'http://x/y.jpg' })), 400, 'bad_shot');
    const big = 'data:image/jpeg;base64,' + 'A'.repeat(NOTE_SHOT_MAX);
    await expectErr(postNote(note({ shot: big })), 413, 'shot_too_large');
    const huge = JSON.stringify(note({ pad: 'x'.repeat(NOTE_BODY_MAX) }));
    await expectErr(postNote(huge, DEV_A, true), 413, 'body_too_large');
    // żaden z błędów nie zajął właściciela
    expect(await (await t.call(ownerReq(DEV_A))).json()).toEqual({ owner: false, claimed: false });
    const g = await t.call(
      new Request(`${REST}/p/v1/notes`, { headers: { 'x-eg-device': DEV_A } }),
    );
    expect(g.status).toBe(405);
    expect(g.headers.get('allow')).toBe('POST');
    // zrzut tuż pod limitem i bez tekstu — przyjęty; context opcjonalny
    const okShot = 'data:image/jpeg;base64,' + 'A'.repeat(NOTE_SHOT_MAX - 24);
    const ok = await t.call(postNote(note({ text: '', shot: okShot, context: undefined })));
    expect(ok.status).toBe(201);
  });

  it('limit uwag na godzinę -> 429 z retry-after; po godzinie znowu można', async () => {
    const t = await fresh({ NOTES_PER_HOUR: '3' });
    for (let i = 0; i < 3; i++) {
      expect((await t.call(postNote(note()))).status).toBe(201);
      t.clock.tick(60_000);
    }
    const r = await t.call(postNote(note()));
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ error: 'notes_rate_limited' });
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    t.clock.tick(3_600_000);
    expect((await t.call(postNote(note()))).status).toBe(201);
  });
});

describe('MCP: narzędzia notes_*', () => {
  it('tools/list zawiera narzędzia uwag', async () => {
    const t = setup();
    const r = await t.call(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    const j = (await r.json()) as { result: { tools: { name: string }[] } };
    const names = j.result.tools.map((x) => x.name);
    for (const n of ['notes_list', 'notes_get', 'notes_set_status', 'notes_reset_owner'])
      expect(names).toContain(n);
  });

  it('notes_list (bez zrzutów), notes_get (obraz MCP), notes_set_status', async () => {
    const t = await fresh();
    const a = note({ shot: SHOT });
    const b = note({ text: 'Druga uwaga' });
    const na = ((await (await t.call(postNote(a))).json()) as { number: string }).number;
    const nb = ((await (await t.call(postNote(b))).json()) as { number: string }).number;

    const l = await tool(t, 'notes_list');
    expect(l.isError).toBe(false);
    const notes = l.structuredContent.notes as Record<string, unknown>[];
    const la = notes.find((x) => x.id === a.id)!;
    expect(la).toMatchObject({
      number: na,
      status: 'nowa',
      has_shot: true,
      text: a.text,
      screen: a.screen,
      context: a.context,
      created_at: a.created_at,
      app_version: '0.3.1',
    });
    expect(la).not.toHaveProperty('shot');
    expect(notes.find((x) => x.id === b.id)).toMatchObject({ number: nb, has_shot: false });
    expect(JSON.stringify(l.structuredContent)).not.toContain('base64');

    const g = await tool(t, 'notes_get', { number: na });
    expect(g.isError).toBe(false);
    expect(g.structuredContent).toMatchObject({ id: a.id, number: na, has_shot: true });
    expect(g.content[1]).toEqual({
      type: 'image',
      mimeType: 'image/jpeg',
      data: SHOT.slice('data:image/jpeg;base64,'.length),
    });
    const g2 = await tool(t, 'notes_get', { id: b.id });
    expect(g2.structuredContent).toMatchObject({ number: nb });
    expect(g2.content).toHaveLength(1);
    // numer w skróconych postaciach
    const g3 = await tool(t, 'notes_get', { number: na.slice(2) });
    expect(g3.structuredContent).toMatchObject({ id: a.id });

    const s = await tool(t, 'notes_set_status', { number: na, status: 'zrobione' });
    expect(s.structuredContent).toMatchObject({
      ok: true,
      note: { number: na, status: 'zrobione' },
    });
    expect((s.structuredContent.note as { done_at: string }).done_at).toBeTruthy();
    const nowe = (await tool(t, 'notes_list', { status: 'nowa', limit: 200 })).structuredContent
      .notes as { id: string }[];
    expect(nowe.map((x) => x.id)).not.toContain(a.id);
    expect(nowe.map((x) => x.id)).toContain(b.id);
    const done = (await tool(t, 'notes_list', { status: 'zrobione', limit: 200 })).structuredContent
      .notes as { id: string }[];
    expect(done.map((x) => x.id)).toContain(a.id);
    const back = await tool(t, 'notes_set_status', { id: a.id, status: 'nowa' });
    expect(back.structuredContent).toMatchObject({ note: { status: 'nowa', done_at: null } });
  });

  it('błędy narzędzi jako isError', async () => {
    const t = await fresh();
    for (const [name, args, code] of [
      ['notes_get', {}, 'note_key_required'],
      ['notes_get', { number: 'U-P999999999' }, 'note_not_found'],
      ['notes_get', { number: 'abc' }, 'bad_note_number'],
      ['notes_set_status', { number: 'U-P001', status: 'gotowe' }, 'bad_status'],
      ['notes_list', { status: 'stare' }, 'bad_status'],
      ['notes_list', { limit: 0 }, 'bad_limit'],
    ] as const) {
      const r = await tool(t, name, args);
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ error: code });
    }
  });

  it('retencja: „nowa” nie wygasa (także po 4 dobach); „zrobione” usuwane po 90 dniach', async () => {
    const t = await fresh();
    const a = note();
    const b = note();
    expect((await t.call(postNote(a))).status).toBe(201);
    expect((await t.call(postNote(b))).status).toBe(201);
    await tool(t, 'notes_set_status', { id: a.id, status: 'zrobione' });
    t.clock.tick(5 * DAY);
    let all = (await tool(t, 'notes_list', { status: 'wszystkie', limit: 200 })).structuredContent
      .notes as { id: string }[];
    expect(all.map((x) => x.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    t.clock.tick(86 * DAY);
    all = (await tool(t, 'notes_list', { status: 'wszystkie', limit: 200 })).structuredContent
      .notes as { id: string }[];
    expect(all.map((x) => x.id)).not.toContain(a.id);
    expect(all.map((x) => x.id)).toContain(b.id);
    const g = await tool(t, 'notes_get', { id: a.id });
    expect(g.structuredContent).toMatchObject({ error: 'note_not_found' });
  });
});
