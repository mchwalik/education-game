/* Education game (Play) — Web Worker „głosu wysokiej jakości” (Kokoro-82M, @eg/tts).
 * Budowany przez scripts/build.mjs (esbuild) do dist/voice/kokoro-worker.js. NIE jest w precache service workera:
 * aplikacja (src/voice.js) pobiera go na żądanie razem z modelem do Cache Storage `eg-tts-assets` i uruchamia
 * z adresu blob: — dzięki temu działa w trybie samolotowym bez udziału service workera.
 *
 * Zasada: worker NIE sięga do sieci. Każdy plik (model ONNX, tokenizer, głos, słowniki misaki, wasm ONNX Runtime)
 * czyta z Cache Storage `eg-tts-assets` (klucze = kanoniczne adresy, zob. src/voice.js); brak pliku = 404 → błąd
 * inicjalizacji → aplikacja wraca do głosu systemowego (speechSynthesis). */
import { env as hfEnv } from '@huggingface/transformers';
import { KokoroEngine } from '../../../packages/tts/src/engine/kokoro-engine.ts';
import { serveEngine } from '../../../packages/tts/src/worker/serve.ts';
import { canonicalKey } from './keys.mjs';

const CACHE = 'eg-tts-assets';
const cacheP = self.caches.open(CACHE);
const netFetch = self.fetch.bind(self);

let MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped';
let MODEL_HOST = 'https://huggingface.co';
let KEY_MAP = {}; // adres bez wersji → klucz w cache (pliki z tej samej domeny: …?v=<skrót>)

async function fromCache(url) {
  const c = await cacheP;
  const u = String(url);
  return (
    (await c.match(KEY_MAP[u.split('?')[0]] || canonicalKey(u, MODEL_ID, MODEL_HOST))) || undefined
  );
}

/* fetch tylko z cache (plus blob:/data:) */
self.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (/^(blob|data):/.test(url)) return netFetch(input, init);
  const hit = await fromCache(url);
  if (hit) return hit;
  return new Response('eg-voice: plik nie jest pobrany', { status: 404, statusText: 'Not Found' });
};

/* Cache tylko do odczytu: silnik (@eg/tts assets.ts) i Transformers.js same zapisują pobrane pliki do Cache Storage —
   tu niczego nie zapisujemy (pliki już są w `eg-tts-assets`; bez dublowania ~110 MB pod innymi kluczami). */
const roCache = {
  match: (req) => fromCache(typeof req === 'string' ? req : req.url),
  put: async () => {},
  delete: async () => false,
};
Object.defineProperty(self, 'caches', {
  configurable: true,
  value: {
    open: async () => roCache,
    match: (req) => roCache.match(req),
    has: async () => true,
    delete: async () => false,
    keys: async () => [],
  },
});
/* Transformers.js: własny cache ma pierwszeństwo przed 'transformers-cache' */
hfEnv.useCustomCache = true;
hfEnv.customCache = roCache;

const blobUrls = [];
async function blobUrl(key, type) {
  const r = await fromCache(key);
  if (!r) throw new Error('eg-voice: brak pliku ' + key);
  const u = URL.createObjectURL(new Blob([await r.arrayBuffer()], { type }));
  blobUrls.push(u);
  return u;
}

class PlayKokoroEngine extends KokoroEngine {
  async init(cfg, onProgress) {
    MODEL_ID = cfg.modelId;
    MODEL_HOST = cfg.modelHost;
    KEY_MAP = cfg.keyMap || {};
    // ONNX Runtime: wasm i klej .mjs z cache (adresy blob:), bez jsDelivr
    if (cfg.ortMjs && cfg.ortWasm) {
      cfg = {
        ...cfg,
        wasmPaths: {
          mjs: await blobUrl(cfg.ortMjs, 'text/javascript'),
          wasm: await blobUrl(cfg.ortWasm, 'application/wasm'),
        },
      };
    }
    return super.init(cfg, onProgress);
  }
  async dispose() {
    await super.dispose();
    blobUrls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  }
}

serveEngine(self, new PlayKokoroEngine());
