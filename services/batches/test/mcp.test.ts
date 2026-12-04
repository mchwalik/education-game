import { beforeEach, describe, expect, it } from 'vitest';
import { clearCache } from '../src/github';
import { ANTHROPIC_IP, MCP_URL, REST, rpc, setup } from './helpers';

beforeEach(() => clearCache());

async function callTool(t: ReturnType<typeof setup>, name: string, args: Record<string, unknown>) {
  const res = await t.call(
    rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }),
  );
  expect(res.status).toBe(200);
  const j = (await res.json()) as {
    result: {
      isError: boolean;
      structuredContent: Record<string, unknown>;
      content: { text: string }[];
    };
  };
  expect(JSON.parse(j.result.content[0]!.text)).toEqual(j.result.structuredContent);
  return j.result;
}

describe('MCP: transport i dostęp', () => {
  it('initialize negocjuje wersję protokołu', async () => {
    const t = setup();
    const r = await t.call(
      rpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'x', version: '1' },
        },
      }),
    );
    expect(await r.json()).toMatchObject({
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'Education game batches' },
      },
    });
    const r2 = await t.call(
      rpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2099-01-01' },
      }),
    );
    expect(await r2.json()).toMatchObject({ result: { protocolVersion: '2025-11-25' } });
  });

  it('powiadomienia -> 202 bez treści; nieznana metoda -> -32601; GET -> 405', async () => {
    const t = setup();
    const n = await t.call(rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(n.status).toBe(202);
    const u = await t.call(rpc({ jsonrpc: '2.0', id: 3, method: 'resources/list' }));
    expect(await u.json()).toMatchObject({ error: { code: -32601 } });
    const g = await t.call(new Request(MCP_URL, { headers: { 'cf-connecting-ip': ANTHROPIC_IP } }));
    expect(g.status).toBe(405);
  });

  it('tools/list: sześć narzędzi book_* bez zmian + trzy narzędzia audio na końcu', async () => {
    const t = setup();
    const r = await t.call(rpc({ jsonrpc: '2.0', id: 4, method: 'tools/list' }));
    const j = (await r.json()) as { result: { tools: { name: string }[] } };
    expect(j.result.tools.map((x) => x.name)).toEqual([
      'book_progress',
      'book_manifest',
      'book_batch',
      'book_search',
      'book_add',
      'book_status',
      'book_audio_meta',
      'book_audio',
      'book_audio_status',
    ]);
  });

  it('zły sekret w ścieżce -> 404; IP spoza Anthropic -> 403; obcy Origin -> 403; zła wersja -> 400', async () => {
    const t = setup();
    const bad = new Request(`${REST}/mcp/zly-sekret-0123456789012345`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': ANTHROPIC_IP },
      body: '{}',
    });
    expect((await t.call(bad)).status).toBe(404);
    expect(
      (
        await t.call(
          rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'cf-connecting-ip': '203.0.113.9' }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await t.call(rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'cf-connecting-ip': '' })))
        .status,
    ).toBe(403);
    expect(
      (
        await t.call(
          rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.test' }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await t.call(
          rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '1999-01-01' }),
        )
      ).status,
    ).toBe(400);
    expect((await t.call(rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status).toBe(200);
  });

  it('opcjonalny MCP_BEARER wymaga nagłówka Authorization', async () => {
    const t = setup({ MCP_BEARER: 'sekret-naglowka' });
    expect((await t.call(rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status).toBe(401);
    expect(
      (
        await t.call(
          rpc(
            { jsonrpc: '2.0', id: 1, method: 'ping' },
            { authorization: 'Bearer sekret-naglowka' },
          ),
        )
      ).status,
    ).toBe(200);
  });

  it('brak MCP_PATH_SECRET (albo za krótki) -> 503', async () => {
    const t = setup({ MCP_PATH_SECRET: 'krotki' });
    expect((await t.call(rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status).toBe(503);
  });

  it('globalny limit zapytań na minutę', async () => {
    const t = setup({ RATE_GLOBAL_PER_MIN: '1' });
    t.clock.tick(17 * 60_000); // własna minuta
    expect((await t.call(rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status).toBe(200);
    expect((await t.call(rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }))).status).toBe(429);
  });
});

describe('MCP: narzędzia', () => {
  it('book_progress uruchamia brakujące batche i jest idempotentne', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'pending', 'pending']);
    const r = await callTool(t, 'book_progress', {
      book: t.book,
      sentence_id: `g${t.book}:c01:s0030`,
    });
    expect(r.isError).toBe(false);
    expect(r.structuredContent).toMatchObject({ k: 1, requested: [2, 3] });
    const r2 = await callTool(t, 'book_progress', {
      book: `gutenberg:${t.book}`,
      sentence_id: `g${t.book}:c01:s0031`,
    });
    expect(r2.structuredContent).toMatchObject({ requested: [], in_progress: [2, 3] });
    expect(t.gh.dispatches()).toHaveLength(1);
  });

  it('błędy narzędzia jako isError (nie błąd protokołu)', async () => {
    const t = setup();
    const r = await callTool(t, 'book_progress', { book: '9999', sentence_id: null });
    expect(r).toMatchObject({ isError: true, structuredContent: { error: 'book_not_allowed' } });
    const u = await t.call(
      rpc({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'rm_rf', arguments: {} },
      }),
    );
    expect(await u.json()).toMatchObject({ error: { code: -32602 } });
  });

  it('book_manifest zwraca obiekt manifestu', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'pending']);
    const r = await callTool(t, 'book_manifest', { book: t.book });
    expect(r.structuredContent).toMatchObject({
      book_id: `gutenberg:${t.book}`,
      manifest: { batches_total: 2 },
    });
  });

  it('book_batch dzieli duży plik na kawałki, które sklejają się w oryginał', async () => {
    const t = setup({ MCP_CHUNK_CHARS: '1024' });
    const big = JSON.stringify({
      batch: 2,
      chapters: [
        {
          sentences: Array.from({ length: 200 }, (_, i) => ({ text: `Zdanie ${i} — „cudzysłów”` })),
        },
      ],
    });
    t.gh.files.set(`books/${t.book}/batches/002.json`, big);
    let off: number | null = 0;
    let acc = '';
    let parts = 0;
    while (off !== null) {
      const r = await callTool(t, 'book_batch', { book: t.book, n: 2, offset: off });
      const s = r.structuredContent as {
        chunk: string;
        next_offset: number | null;
        total_chars: number;
      };
      expect(s.total_chars).toBe(big.length);
      acc += s.chunk;
      off = s.next_offset;
      parts++;
    }
    expect(acc).toBe(big);
    expect(parts).toBe(Math.ceil(big.length / 1024));
    expect(t.gh.calls.filter((c) => c.url.includes('/contents/'))).toHaveLength(1);
    const bad = await callTool(t, 'book_batch', { book: t.book, n: 2, offset: big.length + 5 });
    expect(bad.isError).toBe(true);
  });

  it('book_batch partial=true: plik częściowy (EN, potem z tłumaczeniem), bez pliku = batch_partial_not_found', async () => {
    const t = setup();
    const path = `books/${t.book}/batches/006.partial.json`;
    const miss = await callTool(t, 'book_batch', { book: t.book, n: 6, partial: true });
    expect(miss.isError).toBe(true);
    expect(JSON.stringify(miss)).toContain('batch_partial_not_found');
    const en = JSON.stringify({
      batch: 6,
      partial: { from_sid: 'g45:c06:s0100', en_only: true },
      chapters: [],
    });
    t.gh.files.set(path, en);
    const r = await callTool(t, 'book_batch', { book: t.book, n: 6, partial: true });
    expect(r.structuredContent).toMatchObject({
      batch: 6,
      partial: true,
      chunk: en,
      next_offset: null,
    });
    // zwykły book_batch nie widzi pliku częściowego
    const full = await callTool(t, 'book_batch', { book: t.book, n: 6 });
    expect(full.isError).toBe(true);
    expect(JSON.stringify(full)).toContain('batch_not_found');
    const bad = await callTool(t, 'book_batch', { book: t.book, n: 6, partial: 'tak' });
    expect(bad.isError).toBe(true);
  });

  it('book_status pokazuje uruchomienia i zużycie limitu', async () => {
    const t = setup();
    t.gh.setManifest(t.book, ['ready', 'pending']);
    await callTool(t, 'book_progress', { book: t.book });
    const r = await callTool(t, 'book_status', { book: t.book });
    expect(r.structuredContent).toMatchObject({
      requests: [{ n: 2, status: 'dispatched', range: '2' }],
      usage: { batches: 1, dispatches: 1 },
    });
  });
});
