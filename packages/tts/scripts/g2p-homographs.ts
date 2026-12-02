/**
 * Homografy: porównanie G2P — misaki-js (to, co używa @eg/tts), eSpeak NG (to, co domyślnie używa kokoro-js).
 * Użycie: npx tsx scripts/g2p-homographs.ts   (drukuje tabelę markdown)
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { phonemize } from 'phonemizer';
import { loadMisaki } from '../src/engine/g2p';

const require = createRequire(import.meta.url);
const dataDir = path.dirname(require.resolve('misaki-js/data/us_gold.json'));
const server = http.createServer((req, res) => {
  const f = path.join(dataDir, path.basename(req.url ?? ''));
  if (fs.existsSync(f)) res.end(fs.readFileSync(f));
  else res.writeHead(404).end();
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const g2p = await loadMisaki(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);

const src = fs.readFileSync(
  new URL('../../../apps/tts-lab/src/homographs.ts', import.meta.url),
  'utf8',
);
const items = [
  ...src.matchAll(
    /id: '([^']+)', text: '([^']+)', index: (\d+), phonemes: '([^']+)', expect: '([^']+)'/g,
  ),
].map((m) => ({ id: m[1]!, text: m[2]!, index: Number(m[3]), manual: m[4]!, expect: m[5]! }));

console.log('| zdanie | oczekiwane | misaki-js (słowo) | eSpeak NG (słowo) | ręcznie podane |');
console.log('|---|---|---|---|---|');
for (const h of items) {
  const toks = h.text.split(/\s+/);
  const word = toks[h.index]!.replace(/[^\p{L}]/gu, '');
  const m = g2p(h.text);
  const mw = m.find((t) => t.text.toLowerCase() === word.toLowerCase())?.phonemes ?? '?';
  const e = (await phonemize(h.text, 'en-us')).join(' ').split(' ')[h.index] ?? '?';
  console.log(`| ${h.text} | ${h.expect} | \`${mw}\` | \`${e}\` | \`${h.manual}\` |`);
}
server.close();
