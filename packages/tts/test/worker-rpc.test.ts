import { describe, expect, it } from 'vitest';
import { MockEngine } from '../src/mock-engine';
import { Tts } from '../src/tts';
import { WorkerEngine } from '../src/worker/client';
import { serveEngine } from '../src/worker/serve';
import { resolveConfig } from '../src/config';

function pair(engine = new MockEngine()) {
  const { port1, port2 } = new MessageChannel();
  serveEngine(port2 as never, engine);
  const client = new WorkerEngine(port1 as never, () => {
    port1.close();
    port2.close();
  });
  return { engine, client };
}

describe('RPC okno <-> worker (MessageChannel + atrapa)', () => {
  it('init zwraca informacje i przekazuje postęp pobierania', async () => {
    const { client } = pair();
    const prog: number[] = [];
    const info = await client.init(resolveConfig({ dtype: 'q8' }), (p) => prog.push(p.loaded));
    expect(info.dtype).toBe('q8');
    expect(prog).toEqual([50, 100]);
    await client.dispose();
  });

  it('synth przenosi PCM (transfer) i znaczniki słów', async () => {
    const { client, engine } = pair();
    await client.init(resolveConfig(), () => undefined);
    const r = await client.synth({
      input: { id: 'a', text: 'Hello brave world' },
      voice: 'af_heart',
      speed: 1,
    });
    expect(r.pcm).toBeInstanceOf(Int16Array);
    expect(r.pcm.length).toBeGreaterThan(1000);
    expect(r.words.map((w) => w.text)).toEqual(['Hello', 'brave', 'world']);
    expect(engine.calls).toEqual(['a']);
    await client.dispose();
  });

  it('błąd w workerze wraca jako odrzucona obietnica', async () => {
    const { client } = pair(new MockEngine({ failIds: ['bad'] }));
    await client.init(resolveConfig(), () => undefined);
    await expect(
      client.synth({ input: { id: 'bad', text: 'x' }, voice: 'af_heart', speed: 1 }),
    ).rejects.toThrow(/błąd syntezy bad/);
    await client.dispose();
  });

  it('Tts działa przez RPC tak samo jak z silnikiem bezpośrednim', async () => {
    const { client, engine } = pair();
    const tts = new Tts({}, { engine: client });
    const a = (await tts.speakSentence('s1', 'The quick brown fox'))!;
    expect(a.words).toHaveLength(4);
    expect(engine.calls).toEqual(['s1']);
    await tts.dispose();
  });
});
