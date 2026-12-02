// Kopiuje pliki potrzebne do pracy bez CDN: słowniki misaki-js (wariant 'us') i pliki wasm ONNX Runtime
// z Transformers.js do public/ (katalogi w .gitignore – generowane).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(root, '..', 'public');

function copy(files, fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  for (const f of files) {
    const dst = path.join(toDir, f);
    const src = path.join(fromDir, f);
    if (!fs.existsSync(dst) || fs.statSync(dst).size !== fs.statSync(src).size)
      fs.copyFileSync(src, dst);
  }
  return files.length;
}

const misakiDir = path.dirname(require.resolve('misaki-js/data/us_gold.json'));
const n1 = copy(
  [
    'spacy-tokenizer.json',
    'tagger.json',
    'us_gold.json',
    'us_silver.json',
    'bart-us.json',
    'bart-us.bin',
  ],
  misakiDir,
  path.join(pub, 'misaki'),
);

const hfDir = path.dirname(require.resolve('@huggingface/transformers'));
const wasm = fs.readdirSync(hfDir).filter((f) => /^ort-wasm.*\.(mjs|wasm)$/.test(f));
const n2 = copy(wasm, hfDir, path.join(pub, 'ort'));
console.log(`copy-assets: misaki ${n1} plików, ort ${n2} plików`);
