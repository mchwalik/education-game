/**
 * Ewaluacja w Node (onnxruntime-node, CPU) – NIE jest pomiarem przeglądarki/telefonu.
 * Użycie: npx tsx scripts/node-eval.ts <dtype> <wyjście-dir>
 * Zapisuje WAV + JSON ze znacznikami dla 10 zdań z mockupu (docs/mockup/czytanie.html, obiekt DATA).
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { KokoroEngine } from '../src/engine/kokoro-engine';
import { resolveConfig } from '../src/config';
import type { Dtype } from '../src/types';

const dtype = (process.argv[2] ?? 'q8') as Dtype;
const outDir = process.argv[3] ?? '/tmp/eval';
fs.mkdirSync(outDir, { recursive: true });

const require = createRequire(import.meta.url);
const dataDir = path.dirname(require.resolve('misaki-js/data/us_gold.json'));
const server = http.createServer((req, res) => {
  const f = path.join(dataDir, path.basename(req.url ?? ''));
  if (fs.existsSync(f)) res.end(fs.readFileSync(f));
  else {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as { port: number }).port;

const html = fs.readFileSync(
  new URL('../../../docs/mockup/czytanie.html', import.meta.url),
  'utf8',
);
const i = html.indexOf('const DATA = ') + 'const DATA = '.length;
let depth = 0;
let j = i;
for (; j < html.length; j++) {
  if (html[j] === '{') depth++;
  else if (html[j] === '}' && --depth === 0) break;
}
const data = JSON.parse(html.slice(i, j + 1)) as {
  sents: { id: string; toks: { t: string; sep?: string }[] }[];
};
const sents = data.sents.slice(0, 10).map((s) => ({
  id: s.id,
  tokens: s.toks.map((t) => t.t),
  text: s.toks
    .map((t) => t.t + (t.sep ?? ' '))
    .join('')
    .trim(),
}));

const cfg = resolveConfig({ dtype, misakiDataUrl: `http://127.0.0.1:${port}/` });
const eng = new KokoroEngine();
const info = await eng.init(cfg, () => undefined);
console.log('init', JSON.stringify(info));
const results = [];
for (const s of sents) {
  const r = await eng.synth({
    input: { id: s.id, text: s.text, tokens: s.tokens },
    voice: cfg.voice,
    speed: 1,
  });
  console.log(
    s.id,
    'dur',
    r.durationSec.toFixed(2),
    'gen',
    (r.stats.totalMs / 1000).toFixed(2),
    'rtf',
    r.stats.rtf.toFixed(3),
    'seg',
    r.stats.segments,
    'words',
    r.words.length,
    '/',
    s.tokens.length,
  );
  const wav = Buffer.alloc(44 + r.pcm.length * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + r.pcm.length * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(r.pcm.length * 2, 40);
  Buffer.from(r.pcm.buffer, r.pcm.byteOffset, r.pcm.byteLength).copy(wav, 44);
  fs.writeFileSync(path.join(outDir, `${dtype}_${s.id}.wav`), wav);
  results.push({ id: s.id, text: s.text, tokens: s.tokens, ...r, pcm: undefined });
}
fs.writeFileSync(path.join(outDir, `${dtype}.json`), JSON.stringify({ info, results }, null, 1));
server.close();
