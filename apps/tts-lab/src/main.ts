import {
  createBrowserTts,
  type SentenceAudio,
  type SentenceInput,
  type Tts,
  type TtsConfig,
  type TtsState,
} from '@eg/tts';
import data from './sentences.json';
import { HOMOGRAPHS } from './homographs';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const sentences = data.sentences as SentenceInput[];
const MB = 1024 * 1024;
const fmtMB = (b: number) => (b / MB).toFixed(1) + ' MB';

let tts: Tts | undefined;
let cfgKey = '';
const audios = new Map<string, SentenceAudio>();
const homAudios = new Map<string, SentenceAudio>();
let downloadStartedAt = 0;
let downloadMs = 0;
let lastRunStopped = false;
let lastState: TtsState | undefined;

interface LabConfig extends TtsConfig {
  misakiSource: 'local' | 'cdn';
}

function readConfig(): LabConfig {
  const backend = $<HTMLSelectElement>('backend').value as TtsConfig['backend'];
  const dtype = $<HTMLSelectElement>('dtype').value as TtsConfig['dtype'];
  const base = new URL('./', location.href).href;
  const src = $<HTMLSelectElement>('misaki').value as 'local' | 'cdn';
  return {
    backend,
    dtype,
    numThreads: Number($<HTMLSelectElement>('threads').value),
    voice: $<HTMLSelectElement>('voice').value,
    confidenceThreshold: Number($<HTMLInputElement>('thr').value),
    misakiDataUrl: src === 'local' ? base + 'misaki/' : undefined,
    wasmPaths: base + 'ort/',
    misakiSource: src,
  };
}

function ensureTts(): Tts {
  const c = readConfig();
  const key = JSON.stringify(c);
  if (!tts || key !== cfgKey) {
    void tts?.dispose();
    const { misakiSource: _m, ...cfg } = c;
    tts = createBrowserTts(cfg);
    cfgKey = key;
    audios.clear();
    homAudios.clear();
    tts.subscribe(onState);
  }
  return tts;
}

function kv(el: HTMLElement, rows: [string, string][]) {
  el.replaceChildren(
    ...rows.flatMap(([k, v]) => {
      const b = document.createElement('b');
      b.textContent = k;
      const s = document.createElement('span');
      s.textContent = v;
      return [b, s];
    }),
  );
}

async function envInfo() {
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    gpu?: { requestAdapter(): Promise<{ info?: Record<string, string> } | null> };
  };
  let gpu = 'brak (navigator.gpu niedostępne)';
  if (nav.gpu) {
    try {
      const a = await nav.gpu.requestAdapter();
      gpu = a
        ? 'dostępne' + (a.info?.vendor ? ` (${a.info.vendor} ${a.info.architecture ?? ''})` : '')
        : 'brak adaptera';
    } catch (e) {
      gpu = 'błąd: ' + String(e);
    }
  }
  return {
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemoryGB: nav.deviceMemory ?? null,
    crossOriginIsolated: self.crossOriginIsolated,
    secureContext: isSecureContext,
    webgpu: gpu,
    cacheStorage: 'caches' in self,
    indexedDB: 'indexedDB' in self,
  };
}

async function renderEnv() {
  const e = await envInfo();
  kv($('envTable'), [
    ['Przeglądarka', e.userAgent],
    ['Rdzenie CPU', String(e.hardwareConcurrency)],
    ['Pamięć (GB, zaokr.)', e.deviceMemoryGB === null ? 'nieznana' : String(e.deviceMemoryGB)],
    ['WebGPU', e.webgpu],
    [
      'crossOriginIsolated (wątki WASM)',
      e.crossOriginIsolated ? 'tak' : 'NIE — WASM będzie jednowątkowy',
    ],
    [
      'Kontekst bezpieczny (https)',
      e.secureContext ? 'tak' : 'NIE — brak Cache Storage / crypto.subtle',
    ],
  ]);
  return e;
}

function onState(s: TtsState) {
  lastState = s;
  const files = Object.values(s.progress);
  if (s.phase === 'loading-model') {
    $('progressBox').hidden = false;
    const total = files.reduce((a, f) => a + f.total, 0);
    const loaded = files.reduce((a, f) => a + f.loaded, 0);
    const pct = total ? (loaded / total) * 100 : 0;
    $('barFill').style.width = pct.toFixed(1) + '%';
    const sec = (performance.now() - downloadStartedAt) / 1000;
    $('progressText').textContent =
      `${fmtMB(loaded)} / ${fmtMB(total)} (${pct.toFixed(0)}%) · ${sec.toFixed(0)} s · ${(loaded / MB / Math.max(sec, 0.1)).toFixed(1)} MB/s`;
    $('progressFiles').textContent = files
      .map((f) => `${f.file.split('/').pop()}: ${fmtMB(f.loaded)}/${fmtMB(f.total)}`)
      .join('\n');
    ($('progressFiles') as HTMLElement).style.whiteSpace = 'pre-line';
  }
  const busy = s.phase === 'generating' || s.phase === 'playing';
  $('btnStop').toggleAttribute('disabled', !busy && s.queued === 0);
}

async function load() {
  const t = ensureTts();
  $('btnLoad').toggleAttribute('disabled', true);
  $('notes').textContent = '';
  downloadStartedAt = performance.now();
  try {
    await t.unlock();
    const info = await t.load();
    downloadMs = performance.now() - downloadStartedAt;
    const files = Object.values(t.state.progress);
    const bytes = files.reduce((a, f) => a + f.total, 0);
    $('barFill').style.width = '100%';
    kv($('loadInfo'), [
      ['Backend', info.backend],
      ['Kwantyzacja', info.dtype],
      ['Wątki WASM', String(info.numThreads)],
      ['Czas ładowania (łącznie)', (info.loadMs / 1000).toFixed(2) + ' s'],
      ['… model + sesja ONNX', (info.breakdown.model! / 1000).toFixed(2) + ' s'],
      ['… G2P (misaki-js)', (info.breakdown.g2p! / 1000).toFixed(2) + ' s'],
      ['… głos', (info.breakdown.voice! / 1000).toFixed(2) + ' s'],
      ['Pobrane pliki modelu (z postępu)', fmtMB(bytes) + ' (0 przy ponownym starcie z cache)'],
    ]);
    $('notes').textContent = info.notes.join('\n');
    $('btnRun').toggleAttribute('disabled', false);
    $('btnHom').toggleAttribute('disabled', false);
    $('btnCopy').toggleAttribute('disabled', false);
  } catch (e) {
    $('notes').textContent = 'BŁĄD: ' + (e instanceof Error ? e.message : String(e));
    $('notes').classList.add('bad');
  } finally {
    $('btnLoad').toggleAttribute('disabled', false);
  }
}

function wordChips(a: SentenceAudio, input: SentenceInput, thr: number): HTMLElement {
  const box = document.createElement('div');
  box.className = 'words';
  const tokens = input.tokens ?? input.text.split(/\s+/);
  tokens.forEach((tok, i) => {
    const w = a.words.find((x) => x.tokenIndex === i);
    const b = document.createElement('button');
    b.className = 'chip ' + (!w ? 'none' : w.confidence >= thr ? 'ok' : 'low');
    b.textContent = tok;
    const sm = document.createElement('small');
    sm.textContent = w
      ? `${w.start.toFixed(2)}–${w.end.toFixed(2)}s · ${w.confidence.toFixed(2)}`
      : 'brak';
    b.append(sm);
    b.disabled = !w;
    b.onclick = async () => {
      const ok = await tts!.speakWord(a.sentenceId, i);
      if (!ok) sm.textContent += ' · poniżej progu';
    };
    box.append(b);
  });
  return box;
}

function renderSentences() {
  const thr = Number($<HTMLInputElement>('thr').value);
  const box = $('sentences');
  box.replaceChildren();
  for (const s of sentences) {
    const a = audios.get(s.id);
    const div = document.createElement('div');
    div.className = 'sent';
    const head = document.createElement('div');
    head.className = 'head';
    const play = document.createElement('button');
    play.textContent = '▶ ' + s.id;
    play.disabled = !a;
    play.onclick = () => void tts!.speakSentence(s.id, s.text, { tokens: s.tokens });
    const meta = document.createElement('span');
    meta.className = 'meta';
    if (a) {
      const offer = a.words.filter((w) => w.confidence >= thr).length;
      const tokCount = (s.tokens ?? []).length;
      meta.textContent = `${s.tokens!.length} tok · audio ${a.durationSec.toFixed(2)} s · gen ${(a.stats.totalMs / 1000).toFixed(2)} s (G2P ${a.stats.g2pMs.toFixed(0)} ms, model ${(a.stats.inferMs / 1000).toFixed(2)} s) · RTF ${a.stats.rtf.toFixed(3)} · seg ${a.stats.segments} · słowa ${a.words.length}/${tokCount}, odsłuch ${offer}`;
    } else meta.textContent = `${s.tokens!.length} tok · jeszcze nie wygenerowane`;
    head.append(play, meta);
    div.append(head);
    const txt = document.createElement('div');
    txt.className = 'txt';
    txt.textContent = s.text;
    div.append(txt);
    if (a) {
      const det = document.createElement('details');
      const sum = document.createElement('summary');
      sum.textContent = 'słowa i znaczniki (dotknij słowa = wycinek)';
      det.append(sum, wordChips(a, s, thr));
      div.append(det);
    }
    box.append(div);
  }
}

async function runAll(ids?: string[]) {
  const t = ensureTts();
  $('btnRun').toggleAttribute('disabled', true);
  $('btnStop').toggleAttribute('disabled', false);
  lastRunStopped = false;
  await t.clearCache();
  audios.clear();
  renderSentences();
  const t0 = performance.now();
  const list = ids ? sentences.filter((x) => ids.includes(x.id)) : sentences;
  for (let i = 0; i < list.length; i++) {
    if (lastRunStopped) break;
    const s = list[i]!;
    $('runStatus').textContent = `Generuję ${i + 1}/${list.length}: ${s.id} …`;
    try {
      audios.set(s.id, await t.synthesize(s));
    } catch (e) {
      $('runStatus').textContent = `Błąd ${s.id}: ${e instanceof Error ? e.message : e}`;
      break;
    }
    renderSentences();
  }
  const total = (performance.now() - t0) / 1000;
  const done = [...audios.values()];
  const audioSec = done.reduce((a, x) => a + x.durationSec, 0);
  $('runStatus').textContent =
    `Gotowe: ${done.length} zdań, audio ${audioSec.toFixed(1)} s, czas ${total.toFixed(1)} s, łączny RTF ${(total / Math.max(audioSec, 0.001)).toFixed(3)} (mniej = szybciej; <1 = szybciej niż czas rzeczywisty)`;
  $('btnRun').toggleAttribute('disabled', false);
  await cacheInfo();
}

async function runHomographs() {
  const t = ensureTts();
  $('btnHom').toggleAttribute('disabled', true);
  const box = $('homographs');
  box.replaceChildren();
  for (const h of HOMOGRAPHS) {
    const tokens = h.text.split(/\s+/);
    const auto: SentenceInput = { id: `hom:${h.id}:auto`, text: h.text, tokens };
    const manual: SentenceInput = {
      id: `hom:${h.id}:manual`,
      text: h.text,
      tokens,
      overrides: { [h.index]: h.phonemes },
    };
    const [a, m] = [await t.synthesize(auto), await t.synthesize(manual)];
    homAudios.set(auto.id, a);
    homAudios.set(manual.id, m);
    const d = document.createElement('div');
    d.className = 'hom';
    d.innerHTML = '';
    const title = document.createElement('div');
    title.textContent = `${h.text}  — oczekiwane: ${h.expect}`;
    const ph = document.createElement('div');
    ph.className = 'ph';
    ph.textContent = `auto: ${a.phonemes}\nręcznie [${tokens[h.index]} → ${h.phonemes}]: ${m.phonemes}`;
    ph.style.whiteSpace = 'pre-line';
    const row = document.createElement('div');
    row.className = 'row';
    const b1 = document.createElement('button');
    b1.textContent = '▶ auto';
    b1.onclick = () => void t.speakSentence(auto.id, auto.text, { tokens });
    const b2 = document.createElement('button');
    b2.textContent = '▶ ręcznie';
    b2.onclick = () =>
      void t.speakSentence(manual.id, manual.text, { tokens, overrides: manual.overrides });
    row.append(b1, b2);
    d.append(title, ph, row);
    box.append(d);
  }
  $('btnHom').toggleAttribute('disabled', false);
}

async function cacheInfo() {
  if (!tts) return;
  const st = await tts.cacheStats();
  $('cacheInfo').textContent = `Cache audio (IndexedDB): ${st.count} zdań, ${fmtMB(st.bytes)}`;
}

async function results() {
  const env = await envInfo();
  const thr = Number($<HTMLInputElement>('thr').value);
  const info = tts?.engineInfo;
  return {
    lab: 'tts-lab 0.1',
    timestamp: new Date().toISOString(),
    env,
    config: readConfig(),
    model: tts?.config.modelId,
    load: info
      ? {
          backend: info.backend,
          dtype: info.dtype,
          numThreads: info.numThreads,
          loadMs: Math.round(info.loadMs),
          breakdownMs: Object.fromEntries(
            Object.entries(info.breakdown).map(([k, v]) => [k, Math.round(v)]),
          ),
          downloadWallMs: Math.round(downloadMs),
          downloadedBytes: Object.values(lastState?.progress ?? {}).reduce(
            (a, f) => a + f.total,
            0,
          ),
          notes: info.notes,
        }
      : null,
    sentences: sentences.map((s) => {
      const a = audios.get(s.id);
      return a
        ? {
            id: s.id,
            tokens: s.tokens!.length,
            audioSec: +a.durationSec.toFixed(3),
            genMs: Math.round(a.stats.totalMs),
            g2pMs: Math.round(a.stats.g2pMs),
            inferMs: Math.round(a.stats.inferMs),
            rtf: +a.stats.rtf.toFixed(4),
            segments: a.stats.segments,
            modelTokens: a.stats.modelTokens,
            wordsWithTiming: a.words.length,
            wordsOffered: a.words.filter((w) => w.confidence >= thr).length,
            minConfidence: Math.min(...a.words.map((w) => w.confidence)),
            words: a.words.map((w) => ({
              i: w.tokenIndex,
              t: w.text,
              s: +w.start.toFixed(3),
              e: +w.end.toFixed(3),
              c: w.confidence,
              a: w.alignment,
              ph: w.phonemeCount,
            })),
          }
        : { id: s.id, notGenerated: true };
    }),
    homographs: HOMOGRAPHS.map((h) => ({
      id: h.id,
      text: h.text,
      auto: homAudios.get(`hom:${h.id}:auto`)?.phonemes ?? null,
      manual: homAudios.get(`hom:${h.id}:manual`)?.phonemes ?? null,
    })),
  };
}

async function copy() {
  const json = JSON.stringify(await results(), null, 1);
  $<HTMLTextAreaElement>('out').value = json;
  try {
    await navigator.clipboard.writeText(json);
    $('cacheInfo').textContent = 'Skopiowano do schowka (' + json.length + ' znaków).';
  } catch {
    $<HTMLTextAreaElement>('out').select();
    $('cacheInfo').textContent = 'Schowek zablokowany — zaznacz i skopiuj tekst z pola poniżej.';
  }
}

$('btnLoad').onclick = () => void load();
$('btnRun').onclick = () => void runAll();
$('btnHom').onclick = () => void runHomographs();
$('btnStop').onclick = () => {
  lastRunStopped = true;
  tts?.stop();
  tts?.cancelPrefetch();
};
$('btnCopy').onclick = () => void copy();
$('btnClear').onclick = async () => {
  await tts?.clearCache();
  await cacheInfo();
};
$('btnWipe').onclick = async () => {
  for (const k of await caches.keys()) await caches.delete(k);
  $('cacheInfo').textContent =
    'Usunięto Cache Storage (model, głosy, słowniki). Kolejne „Pobierz model” pobierze od nowa.';
};
$<HTMLInputElement>('thr').onchange = renderSentences;

void renderEnv();
renderSentences();

// API dla testów automatycznych (Playwright) – to samo, co robią przyciski.
Object.assign(window, {
  __lab: {
    configure(c: {
      backend?: string;
      dtype?: string;
      threads?: number;
      misaki?: string;
      voice?: string;
    }) {
      if (c.backend) $<HTMLSelectElement>('backend').value = c.backend;
      if (c.dtype) $<HTMLSelectElement>('dtype').value = c.dtype;
      if (c.threads !== undefined) $<HTMLSelectElement>('threads').value = String(c.threads);
      if (c.misaki) $<HTMLSelectElement>('misaki').value = c.misaki;
      if (c.voice) $<HTMLSelectElement>('voice').value = c.voice;
    },
    load,
    runAll,
    runHomographs,
    results,
    clearAudioCache: () => tts?.clearCache(),
  },
});
