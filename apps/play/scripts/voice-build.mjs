// Education game (Play) — pakiet „głosu wysokiej jakości” (Kokoro-82M) dla dist/: wywoływany z build.mjs PRZED sw-manifest.
//
//  1. bundluje worker (voice/kokoro-worker.mjs + packages/tts) esbuildem → dist/voice/kokoro-worker.js;
//  2. kopiuje ONNX Runtime Web (wasm + klej .mjs) → dist/voice/ort/ i słowniki misaki-js (akcent US) → dist/voice/misaki/;
//  3. wpisuje listę plików (MANIFEST) do dist/voice.js.
// Katalog dist/voice/ NIE trafia do precache service workera (sw-manifest.mjs go pomija) — pobiera go tylko przycisk
// „Pobierz głos wysokiej jakości” (src/voice.js) do Cache Storage `eg-tts-assets`.
//
// Skąd model ONNX: plik q8 ma 92 361 055 B, a Workers Static Assets przyjmują pliki do 25 MiB
// (https://developers.cloudflare.com/workers/platform/limits/#static-assets), więc domyślnie model, tokenizer i głos są
// pobierane z CDN Hugging Face z PRZYPIĘTEJ rewizji (CORS: HF odpowiada Access-Control-Allow-Origin dla naszego originu,
// przekierowanie na *.hf.co z ACAO: *). Opcja „ta sama domena”: EG_KOKORO_MODEL_DIR=<katalog z plikami modelu z tej
// rewizji> — build sprawdza SHA-256, kopiuje małe pliki i tnie model na części ≤ 24 MiB (dist/voice/model/…).
import { buildSync } from 'esbuild';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/* katalog pakietu npm (pakiety mają pole exports bez ./package.json, więc bez require.resolve) */
function pkgDir(name) {
  for (let d = ROOT; ; d = dirname(d)) {
    const c = join(d, 'node_modules', name);
    if (existsSync(join(c, 'package.json'))) return c;
    if (d === dirname(d))
      throw new Error('brak pakietu ' + name + ' (npm install w korzeniu repo)');
  }
}

/* Model: onnx-community/Kokoro-82M-v1.0-ONNX-timestamped (Apache-2.0; bazowy hexgrad/Kokoro-82M, Apache-2.0).
   Rozmiary i SHA-256 z API Hugging Face (tree/<rewizja>, pole lfs.oid) — 03.12.2026. */
export const MODEL = {
  id: 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped',
  host: 'https://huggingface.co',
  revision: 'dd4401a9add81ac692d20e240d22ec9dda82cc29',
  dtype: 'q8',
  voice: 'af_heart',
  files: [
    {
      path: 'onnx/model_quantized.onnx',
      size: 92361055,
      sha256: 'c0c02b3299fd97c34ea92a98e6d41eaa1a739c8f77bf685aac34bd7b34c1132c',
      type: 'application/octet-stream',
    },
    {
      path: 'voices/af_heart.bin',
      size: 522240,
      sha256: 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b',
      type: 'application/octet-stream',
    },
    {
      path: 'tokenizer.json',
      size: 3497,
      sha256: '77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34',
      type: 'application/json',
    },
    {
      path: 'tokenizer_config.json',
      size: 113,
      sha256: 'be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20',
      type: 'application/json',
    },
    {
      path: 'config.json',
      size: 44,
      sha256: 'df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f',
      type: 'application/json',
    },
  ],
};
export const PART_BYTES = 24 * 1024 * 1024; // < 25 MiB (limit pliku Workers Static Assets)
const MISAKI = [
  'spacy-tokenizer.json',
  'tagger.json',
  'us_gold.json',
  'us_silver.json',
  'bart-us.json',
  'bart-us.bin',
];
const ORT = ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'];

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
function shaFile(p) {
  const h = createHash('sha256');
  const fd = openSync(p, 'r');
  const b = Buffer.allocUnsafe(8 << 20);
  let n;
  while ((n = readSync(fd, b, 0, b.length, null)) > 0) h.update(b.subarray(0, n));
  closeSync(fd);
  return h.digest('hex');
}
const typeOf = (n) =>
  n.endsWith('.json')
    ? 'application/json'
    : n.endsWith('.wasm')
      ? 'application/wasm'
      : /\.m?js$/.test(n)
        ? 'text/javascript'
        : 'application/octet-stream';

/* kopiuje plik do dist i zwraca wpis manifestu z kluczem wersjonowanym treścią (?v=…) — po aktualizacji aplikacji
   telefon dociąga tylko pliki, które się zmieniły */
function sameOrigin(dist, rel, srcPath, name) {
  const out = join(dist, rel);
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(srcPath, out);
  const buf = readFileSync(out);
  const url = '/' + rel + '?v=' + sha(buf).slice(0, 10);
  return { name, key: url, url, size: buf.length, type: typeOf(rel) };
}

/* dzieli plik na części ≤ PART_BYTES (dla trybu „ta sama domena”); zwraca adresy części */
export function splitFile(src, outDir, base, partBytes = PART_BYTES) {
  mkdirSync(outDir, { recursive: true });
  const size = statSync(src).size;
  const fd = openSync(src, 'r');
  const urls = [];
  try {
    for (let off = 0, i = 0; off < size; off += partBytes, i++) {
      const len = Math.min(partBytes, size - off);
      const b = Buffer.allocUnsafe(len);
      readSync(fd, b, 0, len, off);
      const name = `${base}.part${i}`;
      writeFileSync(join(outDir, name), b);
      urls.push(name);
    }
  } finally {
    closeSync(fd);
  }
  return urls;
}

export function modelKey(path) {
  return `${MODEL.host}/${MODEL.id}/resolve/main/${path}`;
}

export function buildVoice(dist, { modelDir = process.env.EG_KOKORO_MODEL_DIR } = {}) {
  const vdir = join(dist, 'voice');
  mkdirSync(vdir, { recursive: true });
  const files = [];

  // 1. worker
  const workerOut = join(vdir, 'kokoro-worker.js');
  buildSync({
    entryPoints: [join(ROOT, 'voice', 'kokoro-worker.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    legalComments: 'eof',
    outfile: workerOut,
    logLevel: 'warning',
    // eSpeak (pakiet phonemizer, plan awaryjny @eg/tts) nie jest potrzebny: gdy misaki zawiedzie → głos systemowy
    alias: { phonemizer: join(ROOT, 'voice', 'no-espeak.mjs') },
  });
  const w = sameOrigin(dist, 'voice/kokoro-worker.js', workerOut, 'silnik głosu');
  files.push(w);

  // 2. ONNX Runtime i misaki
  const ortDir = pkgDir('onnxruntime-web');
  const ort = ORT.map((n) => sameOrigin(dist, 'voice/ort/' + n, join(ortDir, 'dist', n), n));
  files.push(...ort);
  const misDir = join(pkgDir('misaki-js'), 'data');
  for (const n of MISAKI) files.push(sameOrigin(dist, 'voice/misaki/' + n, join(misDir, n), n));

  // 3. model: Hugging Face (domyślnie) albo ta sama domena (EG_KOKORO_MODEL_DIR)
  let source = 'huggingface';
  for (const f of MODEL.files) {
    const entry = { name: f.path, key: modelKey(f.path), size: f.size, type: f.type };
    if (modelDir) {
      const src = join(modelDir, f.path);
      if (!existsSync(src)) throw new Error(`EG_KOKORO_MODEL_DIR: brak ${src}`);
      const got = shaFile(src);
      if (got !== f.sha256)
        throw new Error(
          `EG_KOKORO_MODEL_DIR: zły SHA-256 ${f.path} (${got}, oczekiwano ${f.sha256})`,
        );
      const rel = 'voice/model/' + f.path;
      if (f.size > PART_BYTES) {
        const parts = splitFile(src, join(dist, dirname(rel)), f.path.split('/').pop());
        entry.parts = parts.map(
          (p) => '/' + dirname(rel) + '/' + p + '?v=' + f.sha256.slice(0, 10),
        );
      } else {
        mkdirSync(dirname(join(dist, rel)), { recursive: true });
        copyFileSync(src, join(dist, rel));
        entry.url = '/' + rel + '?v=' + f.sha256.slice(0, 10);
      }
      source = 'same-origin';
    } else {
      entry.url = `${MODEL.host}/${MODEL.id}/resolve/${MODEL.revision}/${f.path}`;
    }
    files.push(entry);
  }

  const total = files.reduce((s, f) => s + f.size, 0);
  const version = sha(JSON.stringify(files.map((f) => [f.key, f.size]))).slice(0, 12);
  const manifest = {
    version,
    source,
    modelId: MODEL.id,
    modelHost: MODEL.host,
    revision: MODEL.revision,
    dtype: MODEL.dtype,
    voice: MODEL.voice,
    worker: w.key,
    ortMjs: ort[0].key,
    ortWasm: ort[1].key,
    misakiPath: '/voice/misaki/',
    files,
    total,
  };
  injectManifest(join(dist, 'voice.js'), manifest);
  return manifest;
}

export function injectManifest(file, manifest) {
  if (!existsSync(file)) throw new Error('brak ' + file);
  const s = readFileSync(file, 'utf8');
  const re = /\/\*VOICE_MANIFEST\*\/[\s\S]*?\/\*END_VOICE_MANIFEST\*\//;
  if (!re.test(s)) throw new Error(file + ': brak znacznika VOICE_MANIFEST');
  writeFileSync(
    file,
    s.replace(re, `/*VOICE_MANIFEST*/${JSON.stringify(manifest)}/*END_VOICE_MANIFEST*/`),
  );
}
