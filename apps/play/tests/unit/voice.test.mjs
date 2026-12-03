// Głos wysokiej jakości — testy bez przeglądarki: manifest pakietu w dist/voice.js, brak pakietu w precache SW,
// limity rozmiaru plików Workers Static Assets, klucze cache, dzielenie modelu (tryb „ta sama domena”), SW nie kasuje
// cache głosu przy aktualizacji i nie przechwytuje /voice/*.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  mkdirSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { build } from '../../scripts/build.mjs';
import { MODEL, PART_BYTES, splitFile, buildVoice, modelKey } from '../../scripts/voice-build.mjs';
import { canonicalKey } from '../../voice/keys.mjs';

const r = build();
const readManifest = (f) =>
  JSON.parse(
    /\/\*VOICE_MANIFEST\*\/([\s\S]*?)\/\*END_VOICE_MANIFEST\*\//.exec(readFileSync(f, 'utf8'))[1],
  );

test('dist/voice.js: manifest pakietu głosu (q8 z przypiętej rewizji HF, rozmiar = suma plików)', () => {
  const m = readManifest(join(r.dist, 'voice.js'));
  assert.equal(m.dtype, 'q8');
  assert.equal(m.modelId, 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped');
  assert.match(m.revision, /^[0-9a-f]{40}$/);
  assert.equal(
    m.total,
    m.files.reduce((s, f) => s + f.size, 0),
  );
  const model = m.files.find((f) => f.name === 'onnx/model_quantized.onnx');
  assert.equal(model.size, 92361055);
  assert.equal(
    model.url,
    `https://huggingface.co/${m.modelId}/resolve/${m.revision}/onnx/model_quantized.onnx`,
  );
  assert.equal(model.key, modelKey('onnx/model_quantized.onnx'));
  // pliki z tej samej domeny: istnieją w dist, mają rozmiar z manifestu i klucz wersjonowany treścią
  for (const f of m.files.filter((x) => x.key.startsWith('/'))) {
    assert.match(f.key, /^\/voice\/.+\?v=[0-9a-f]{10}$/);
    const p = join(r.dist, f.key.split('?')[0]);
    assert.equal(statSync(p).size, f.size, f.key);
  }
  assert.ok(m.files.some((f) => f.key.startsWith('/voice/kokoro-worker.js?v=')));
  assert.ok(
    m.files.some((f) => f.key.startsWith('/voice/ort/ort-wasm-simd-threaded.jsep.wasm?v=')),
  );
  assert.equal(m.files.filter((f) => f.key.startsWith('/voice/misaki/')).length, 6);
  // rozmiar podawany użytkownikowi: ~128 MB (MiB)
  assert.equal(Math.round(m.total / 1048576), 128);
});

test('pakiet głosu NIE jest w precache service workera; voice.js (mały) jest', () => {
  const sw = readFileSync(join(r.dist, 'sw.js'), 'utf8');
  const pre = JSON.parse(/\/\*SW_PRECACHE\*\/([\s\S]*?)\/\*END_SW_PRECACHE\*\//.exec(sw)[1]);
  assert.ok(pre.includes('/voice.js'));
  assert.equal(pre.filter((u) => u.startsWith('/voice/')).length, 0, pre.join(' '));
  assert.doesNotMatch(sw, /huggingface|model_quantized/);
});

test('każdy plik w dist ≤ 25 MiB (limit pliku Workers Static Assets)', () => {
  const big = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else if (s.size > 25 * 1048576) big.push(p);
    }
  };
  walk(r.dist);
  assert.deepEqual(big, []);
});

test('canonicalKey: ścieżka lokalna i dowolna rewizja → jeden klucz …/resolve/main/…', () => {
  const id = MODEL.id;
  const want = `https://huggingface.co/${id}/resolve/main/onnx/model_quantized.onnx`;
  assert.equal(canonicalKey(`/models/${id}/onnx/model_quantized.onnx`, id), want);
  assert.equal(
    canonicalKey(
      `https://huggingface.co/${id}/resolve/${MODEL.revision}/onnx/model_quantized.onnx`,
      id,
    ),
    want,
  );
  assert.equal(canonicalKey(want, id), want);
  assert.equal(
    canonicalKey('https://x.test/voice/misaki/tagger.json', id),
    'https://x.test/voice/misaki/tagger.json',
  );
});

test('splitFile: części ≤ limitu, sklejone = oryginał', () => {
  const d = mkdtempSync(join(tmpdir(), 'egv-'));
  const src = join(d, 'm.onnx');
  const buf = Buffer.alloc(2500, 0);
  for (let i = 0; i < buf.length; i++) buf[i] = i % 251;
  writeFileSync(src, buf);
  const parts = splitFile(src, join(d, 'out'), 'm.onnx', 1000);
  assert.deepEqual(parts, ['m.onnx.part0', 'm.onnx.part1', 'm.onnx.part2']);
  const joined = Buffer.concat(parts.map((p) => readFileSync(join(d, 'out', p))));
  assert.ok(joined.equals(buf));
  assert.ok(PART_BYTES < 25 * 1048576);
});

test('EG_KOKORO_MODEL_DIR: plik o złym SHA-256 jest odrzucany (tryb „ta sama domena”)', () => {
  const d = mkdtempSync(join(tmpdir(), 'egv-'));
  const dist = join(d, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'voice.js'), 'var M = /*VOICE_MANIFEST*/null/*END_VOICE_MANIFEST*/;');
  const md = join(d, 'model');
  for (const f of MODEL.files) {
    mkdirSync(join(md, f.path, '..'), { recursive: true });
    writeFileSync(join(md, f.path), 'nie ten plik');
  }
  assert.throws(() => buildVoice(dist, { modelDir: md }), /zły SHA-256/);
});

/* sw.js w piaskownicy: activate kasuje stare cache powłoki, ale nie `eg-tts-assets`; fetch /voice/* bez respondWith */
function loadSw() {
  const handlers = {};
  const deleted = [];
  const ctx = {
    self: {
      addEventListener: (t, f) => (handlers[t] = f),
      clients: { claim: async () => {}, matchAll: async () => [] },
      skipWaiting() {},
    },
    location: { origin: 'https://app.test' },
    caches: {
      keys: async () => ['eg-shell-old', 'eg-runtime-old', 'eg-tts-assets', 'other-app'],
      delete: async (k) => {
        deleted.push(k);
        return true;
      },
      open: async () => ({ match: async () => undefined, put: async () => {} }),
      match: async () => undefined,
    },
    URL,
    Request: class {},
    Response: class {},
    fetch: async () => ({ ok: true }),
  };
  vm.runInNewContext(readFileSync(join(r.dist, 'sw.js'), 'utf8'), ctx);
  return { handlers, deleted };
}

test('service worker: aktualizacja nie kasuje cache głosu; /voice/* i Hugging Face nie są przechwytywane', async () => {
  const { handlers, deleted } = loadSw();
  let p;
  handlers.activate({ waitUntil: (x) => (p = x) });
  await p;
  assert.ok(deleted.includes('eg-shell-old'));
  assert.ok(!deleted.includes('eg-tts-assets'));
  assert.ok(!deleted.includes('other-app'));
  for (const url of [
    'https://app.test/voice/kokoro-worker.js?v=1',
    'https://app.test/voice/ort/ort-wasm-simd-threaded.jsep.wasm?v=2',
    'https://huggingface.co/onnx-community/x/resolve/abc/onnx/model_quantized.onnx',
  ]) {
    let responded = false;
    handlers.fetch({
      request: { method: 'GET', url, mode: 'cors' },
      respondWith: () => (responded = true),
    });
    assert.equal(responded, false, url);
  }
  let shell = false;
  handlers.fetch({
    request: { method: 'GET', url: 'https://app.test/voice.js', mode: 'no-cors' },
    respondWith: () => (shell = true),
  });
  assert.equal(shell, true);
});
