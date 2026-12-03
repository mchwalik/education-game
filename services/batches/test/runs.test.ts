import { beforeEach, describe, expect, it } from 'vitest';
import { clearCache } from '../src/github';
import { progress, rpc, setup } from './helpers';

/** 03.12.2026: wykrywanie nieudanych przebiegów workflow (zamiast czekania na wygaśnięcie blokady). */
async function manifestTool(t: ReturnType<typeof setup>) {
  const r = await t.call(
    rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'book_manifest', arguments: { book: t.book } },
    }),
  );
  return ((await r.json()) as { result: { structuredContent: Record<string, unknown> } }).result
    .structuredContent;
}
const ranges = (t: ReturnType<typeof setup>) =>
  t.gh.dispatches().map((c) => (c.body as { inputs: { batches: string } }).inputs.batches);

beforeEach(() => clearCache());

describe('stan runów GitHub Actions', () => {
  it('dispatch prosi o run_id (return_run_details) i zapisuje go', async () => {
    const t = setup({ LOOKAHEAD: '1' });
    t.gh.dispatchStatus = 200;
    t.gh.setManifest(t.book, ['pending', 'pending', 'pending']);
    const r = await t.call(progress(t.book, null));
    expect(await r.json()).toMatchObject({
      requested: [1],
      runs: [{ range: '1', run_id: '1001' }],
    });
    expect((t.gh.dispatches()[0]!.body as { return_run_details: boolean }).return_run_details).toBe(
      true,
    );
  });

  it('run padł -> od razu jedno auto-ponowienie; druga porażka -> failed (bez trzeciego zlecenia)', async () => {
    const t = setup({ LOOKAHEAD: '1', RUN_CHECK_SECONDS: '0' });
    t.gh.dispatchStatus = 200;
    t.gh.setManifest(t.book, ['pending', 'pending', 'pending']);
    await t.call(progress(t.book, null)); // run 1001 -> batch 1
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'failure' });
    t.clock.tick(1000);
    const m1 = await manifestTool(t);
    expect(m1.worker).toEqual({ failed: [], retried: [1] });
    expect(ranges(t)).toEqual(['1', '1']);
    // druga porażka (run 1002)
    t.gh.runs.set('1002', { status: 'completed', conclusion: 'failure' });
    t.clock.tick(1000);
    const m2 = await manifestTool(t);
    expect(m2.worker).toEqual({ failed: [1], retried: [] });
    // book_progress: batch wstrzymany, nie zleca ponownie
    t.clock.tick(1000);
    const p = await t.call(progress(t.book, null));
    expect(await p.json()).toMatchObject({ requested: [], failed_batches: [1] });
    expect(ranges(t)).toEqual(['1', '1']);
  });

  it('run zakończony sukcesem, batch ready w świeżym manifeście -> nic', async () => {
    const t = setup({ LOOKAHEAD: '1', RUN_CHECK_SECONDS: '0' });
    t.gh.dispatchStatus = 200;
    t.gh.setManifest(t.book, ['pending', 'pending', 'pending']);
    await t.call(progress(t.book, null));
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'success' });
    t.gh.setManifest(t.book, ['ready', 'pending', 'pending']);
    t.clock.tick(1000);
    expect((await manifestTool(t)).worker).toEqual({ failed: [], retried: [] });
    expect(ranges(t)).toEqual(['1']);
  });

  it('run trwa dłużej niż LOCK_TTL -> blokada przedłużona, bez drugiego zlecenia', async () => {
    const t = setup({ LOOKAHEAD: '1', LOCK_TTL_SECONDS: '300', RUN_CHECK_SECONDS: '0' });
    t.gh.dispatchStatus = 200;
    t.gh.setManifest(t.book, ['pending', 'pending', 'pending']);
    await t.call(progress(t.book, null));
    for (let i = 0; i < 3; i++) {
      t.clock.tick(200_000);
      await t.call(progress(t.book, null)); // sprawdza run (in_progress) i przedłuża blokadę
    }
    expect(ranges(t)).toEqual(['1']);
  });

  it('nieudany run startowy (brak manifestu) -> ponowienie 1-2 bez czekania na blokadę', async () => {
    const t = setup({ LOOKAHEAD: '1', RUN_CHECK_SECONDS: '0' });
    t.gh.dispatchStatus = 200;
    const r1 = await t.call(progress(t.book, null));
    expect(await r1.json()).toMatchObject({ bootstrap: true, requested: [1, 2, 3] });
    t.gh.runs.set('1001', { status: 'completed', conclusion: 'failure' });
    t.clock.tick(5000);
    const r2 = await t.call(progress(t.book, null));
    expect(await r2.json()).toMatchObject({ bootstrap: true, in_progress: [1, 2, 3] });
    expect(ranges(t)).toEqual(['1-3', '1-3']);
  });
});
