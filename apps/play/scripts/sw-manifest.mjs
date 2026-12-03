// Generuje wersję i listę precache dla sw.js. Użycie z build.mjs:
//   import { injectServiceWorker } from './sw-manifest.mjs';
//   injectServiceWorker('apps/play/dist');   // PO skopiowaniu wszystkich plików do dist
// CLI: node scripts/sw-manifest.mjs <dist>
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = new Set(['sw.js']);
const EXT = /\.(html|js|json|webmanifest|png|svg|ico|css|woff2?|txt)$/i;

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      // .well-known: nie dla SW; voice/: pakiet głosu wysokiej jakości (~130 MB) tylko na żądanie (src/voice.js)
      if (n !== '.well-known' && !(dir === walk.root && n === 'voice')) walk(p, out);
    } else out.push(p);
  }
  return out;
}

export function buildManifest(dist) {
  walk.root = dist;
  const files = walk(dist)
    .map((p) => ({ p, url: '/' + relative(dist, p).split(sep).join('/') }))
    .filter((f) => !SKIP.has(f.url.slice(1)) && EXT.test(f.url))
    .sort((a, b) => a.url.localeCompare(b.url));
  const h = createHash('sha256');
  for (const f of files) {
    h.update(f.url);
    h.update(readFileSync(f.p));
  }
  const urls = ['/', ...files.map((f) => f.url)];
  return { version: h.digest('hex').slice(0, 12), urls };
}

export function injectServiceWorker(dist) {
  const swPath = join(dist, 'sw.js');
  if (!existsSync(swPath)) throw new Error('brak ' + swPath);
  const { version, urls } = buildManifest(dist);
  let s = readFileSync(swPath, 'utf8');
  s = s.replace(
    /\/\*SW_VERSION\*\/[\s\S]*?\/\*END_SW_VERSION\*\//,
    `/*SW_VERSION*/${JSON.stringify(version)}/*END_SW_VERSION*/`,
  );
  s = s.replace(
    /\/\*SW_PRECACHE\*\/[\s\S]*?\/\*END_SW_PRECACHE\*\//,
    `/*SW_PRECACHE*/${JSON.stringify(urls)}/*END_SW_PRECACHE*/`,
  );
  writeFileSync(swPath, s);
  return { version, count: urls.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = process.argv[2];
  if (!dist) {
    console.error('użycie: node sw-manifest.mjs <dist>');
    process.exit(1);
  }
  console.log(injectServiceWorker(dist));
}
