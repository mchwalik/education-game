/**
 * Zgodność z kokoro-js: ten sam ciąg fonemów -> kokoro-js `generate_from_ids` vs nasz silnik.
 * Oczekiwane: przebieg naszego audio jest identycznym wycinkiem audio kokoro-js (poza obciętą ciszą na brzegach).
 * Użycie: npx tsx scripts/parity.ts [dtype]
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { KokoroTTS } from 'kokoro-js';
import { KokoroEngine } from '../src/engine/kokoro-engine';
import { resolveConfig } from '../src/config';
import type { Dtype } from '../src/types';

const dtype = (process.argv[2] ?? 'q8') as Dtype;
const require = createRequire(import.meta.url);
const dataDir = path.dirname(require.resolve('misaki-js/data/us_gold.json'));
const server = http.createServer((q, r) => {
  const f = path.join(dataDir, path.basename(q.url ?? ''));
  if (fs.existsSync(f)) r.end(fs.readFileSync(f));
  else r.writeHead(404).end();
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const cfg = resolveConfig({
  dtype,
  misakiDataUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
});

const ph = 'ʃˌi ɹˈɛd ðə bˈʊk jˈɛstəɹdˌA.';
const eng = new KokoroEngine();
await eng.init(cfg, () => undefined);
const mine = await eng.synth({
  input: { id: 'p', text: 'She read the book yesterday.', phonemes: ph },
  voice: 'af_heart',
  speed: 1,
});

const tts = await KokoroTTS.from_pretrained(cfg.modelId, { dtype, device: 'cpu' });
const { input_ids } = tts.tokenizer(ph, { truncation: true });
const ref = await tts.generate_from_ids(input_ids, { voice: 'af_heart' });
const refPcm = ref.audio as Float32Array;

// znajdź przesunięcie, przy którym nasze próbki (Int16/32767) zgadzają się z referencją
const m = Array.from(mine.pcm.subarray(2400, 2400 + 4000), (x) => x / 32767);
let best = { lag: -1, err: Infinity };
for (let lag = 0; lag < Math.min(24000, refPcm.length - m.length); lag++) {
  let e = 0;
  for (let i = 0; i < m.length; i += 7) e += Math.abs((refPcm[lag + 2400 + i] ?? 0) - m[i]!);
  if (e < best.err) best = { lag, err: e };
}
let maxDiff = 0;
for (let i = 0; i < Math.min(mine.pcm.length, refPcm.length - best.lag); i++)
  maxDiff = Math.max(maxDiff, Math.abs((refPcm[best.lag + i] ?? 0) - mine.pcm[i]! / 32767));
console.log(
  JSON.stringify({
    dtype,
    refSamples: refPcm.length,
    mySamples: mine.pcm.length,
    bestLagSamples: best.lag,
    lagFrames: best.lag / 600,
    maxAbsDiffAfterAlign: maxDiff,
  }),
);
server.close();
