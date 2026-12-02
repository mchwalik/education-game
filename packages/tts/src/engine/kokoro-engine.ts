import {
  AutoTokenizer,
  StyleTextToSpeech2Model,
  Tensor,
  env as hfEnv,
} from '@huggingface/transformers';
import { alignTokens, core, defaultTokens, type G2PToken, type WordSpan } from '../align';
import { chooseRuntime, type Runtime } from '../select';
import { planSegments, boundaryStrength, type SegItem } from '../segment';
import { buildWordTimings, roundFrames, type IdSpan } from '../timings';
import type { InitInfo, SynthEngine, SynthRequest, SynthResult } from '../engine';
import type { Backend, Dtype, ModelProgress, ResolvedTtsConfig, WordTiming } from '../types';
import { fetchBytes } from './assets';
import { loadEspeak, loadMisaki, type G2P } from './g2p';

const SAMPLE_RATE = 24000;
/** W Node (skrypty pomiarowe/testy) Transformers.js używa onnxruntime-node (device 'cpu'). */
const IS_NODE =
  typeof process !== 'undefined' &&
  !!process.versions?.node &&
  typeof window === 'undefined' &&
  typeof WorkerGlobalScope === 'undefined';
/** Maks. liczba tokenów modelu na segment (kontekst modelu 512 = 510 + 2 pady). Zapas na styl/stabilność. */
export const MAX_SEGMENT_IDS = 400;
/** Ile ramek ciszy zostawiamy na początku/końcu segmentu (1 ramka = 600 próbek = 25 ms). */
const KEEP_LEAD_FRAMES = 3;
const KEEP_TAIL_FRAMES = 3;

type Tokenizer = Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;

interface ModelLike {
  (
    inputs: Record<string, unknown>,
  ): Promise<{ waveform: { data: Float32Array }; durations: { data: Float32Array } }>;
  dispose?: () => Promise<void>;
}

/**
 * Silnik Kokoro-82M (model `...-timestamped`) na Transformers.js: ta sama ścieżka co `kokoro-js`
 * (`StyleTextToSpeech2Model` + tokenizer), ale z odczytem wyjścia `durations`, którego kokoro-js nie udostępnia,
 * oraz fonemami z misaki-js zamiast eSpeak (tokeny G2P ↔ słowa książki).
 */
export class KokoroEngine implements SynthEngine {
  private model?: ModelLike;
  private tokenizer?: Tokenizer;
  private g2p?: G2P;
  private espeak?: (tokens: string[]) => Promise<G2PToken[]>;
  private voices = new Map<string, Float32Array>();
  private charIds = new Map<string, number[]>();
  private cfg?: ResolvedTtsConfig;
  private runtime?: Runtime;

  async init(cfg: ResolvedTtsConfig, onProgress: (p: ModelProgress) => void): Promise<InitInfo> {
    this.cfg = cfg;
    const t0 = performance.now();
    const notes: string[] = [];
    const hasWebGpu = await detectWebGpu();
    const isolated = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true;
    const hw = (globalThis.navigator as Navigator | undefined)?.hardwareConcurrency ?? 1;
    let rt = chooseRuntime(
      { hasWebGpu, crossOriginIsolated: isolated, hardwareConcurrency: hw },
      cfg,
    );
    if (cfg.backend === 'webgpu' && !hasWebGpu) notes.push('WebGPU niedostępne – użyto WASM');

    hfEnv.allowLocalModels = false;
    hfEnv.useBrowserCache = !IS_NODE;
    if (cfg.modelHost)
      hfEnv.remoteHost = cfg.modelHost.endsWith('/') ? cfg.modelHost : cfg.modelHost + '/';
    const onnx = hfEnv.backends.onnx as { wasm?: { wasmPaths?: string; numThreads?: number } };
    if (onnx.wasm) {
      if (cfg.wasmPaths) onnx.wasm.wasmPaths = cfg.wasmPaths;
      onnx.wasm.numThreads = rt.numThreads;
    }

    const progress = (e: { status?: string; file?: string; loaded?: number; total?: number }) => {
      if (e.status === 'progress' && e.file)
        onProgress({ file: e.file, loaded: e.loaded ?? 0, total: e.total ?? 0 });
    };

    const tModel = performance.now();
    const load = (r: Runtime) =>
      Promise.all([
        StyleTextToSpeech2Model.from_pretrained(cfg.modelId, {
          dtype: r.dtype,
          device: IS_NODE ? 'cpu' : r.backend,
          progress_callback: progress,
        } as never),
        AutoTokenizer.from_pretrained(cfg.modelId, { progress_callback: progress } as never),
      ]);
    let loaded;
    try {
      loaded = await load(rt);
    } catch (e) {
      if (rt.backend !== 'webgpu') throw e;
      notes.push(
        `WebGPU nie zadziałał (${String((e as Error).message ?? e).slice(0, 120)}) – przełączono na WASM/q8`,
      );
      rt = chooseRuntime(
        { hasWebGpu: false, crossOriginIsolated: isolated, hardwareConcurrency: hw },
        { ...cfg, backend: 'wasm', dtype: cfg.dtype === 'auto' ? 'auto' : cfg.dtype },
      );
      loaded = await load(rt);
    }
    this.model = loaded[0] as unknown as ModelLike;
    this.tokenizer = loaded[1] as Tokenizer;
    this.runtime = rt;
    const modelMs = performance.now() - tModel;

    const tG2p = performance.now();
    try {
      this.g2p = await loadMisaki(cfg.misakiDataUrl, 'us');
    } catch (e) {
      notes.push(
        `misaki-js niedostępny (${String((e as Error).message ?? e).slice(0, 120)}) – plan awaryjny eSpeak (izolowane słowa)`,
      );
      this.espeak = await loadEspeak();
    }
    const g2pMs = performance.now() - tG2p;

    const tVoice = performance.now();
    await this.voice(cfg.voice);
    const voiceMs = performance.now() - tVoice;

    return {
      backend: rt.backend as Backend,
      dtype: rt.dtype as Dtype,
      numThreads: rt.numThreads,
      crossOriginIsolated: isolated,
      loadMs: performance.now() - t0,
      breakdown: { model: modelMs, g2p: g2pMs, voice: voiceMs },
      notes,
    };
  }

  private async voice(name: string): Promise<Float32Array> {
    let v = this.voices.get(name);
    if (!v) {
      const cfg = this.cfg!;
      const host = cfg.modelHost.replace(/\/$/, '');
      v = new Float32Array(
        await fetchBytes(`${host}/${cfg.modelId}/resolve/main/voices/${name}.bin`),
      );
      this.voices.set(name, v);
    }
    return v;
  }

  /** identyfikatory tokenizera dla pojedynczego znaku (0 lub 1 – nieznane znaki są odrzucane przez normalizer) */
  private idsOfChar(ch: string): number[] {
    let ids = this.charIds.get(ch);
    if (!ids) {
      const out = this.tokenizer!(ch, { truncation: true }) as {
        input_ids: { data: ArrayLike<number | bigint> };
      };
      const all = Array.from(out.input_ids.data, Number);
      ids = all.slice(1, -1);
      this.charIds.set(ch, ids);
    }
    return ids;
  }

  private idsOf(s: string): number[] {
    const r: number[] = [];
    for (const ch of s) r.push(...this.idsOfChar(ch));
    return r;
  }

  /** G2P + dopasowanie tokenów; zwraca tokeny G2P i rozpiętości słów. */
  private async phonemize(input: SynthRequest['input']): Promise<{
    g2p: G2PToken[];
    spans: (WordSpan | null)[];
    kinds: WordTiming['alignment'][];
    tokens: string[];
  }> {
    const tokens = input.tokens ?? defaultTokens(input.text);
    const cfg = this.cfg!;
    let g2p: G2PToken[];
    let spans: (WordSpan | null)[];
    let kind: WordTiming['alignment'] = 'exact';
    if (input.phonemes) {
      const chunks = input.phonemes.trim().split(/\s+/);
      g2p = chunks.map((c, i) => ({
        text: c,
        phonemes: c,
        whitespace: i < chunks.length - 1 ? ' ' : '',
      }));
      const speakable = tokens.map((t, i) => (core(t) ? i : -1)).filter((i) => i >= 0);
      spans = tokens.map(() => null);
      if (speakable.length === chunks.length)
        speakable.forEach((ti, ci) => (spans[ti] = { tokenIndex: ti, from: ci, to: ci + 1 }));
      kind = 'manual';
    } else if (this.g2p) {
      g2p = this.g2p(input.text);
      spans = alignTokens(tokens, g2p);
    } else {
      g2p = await this.espeak!(tokens);
      spans = tokens.map((t, i) => (core(t) ? { tokenIndex: i, from: i, to: i + 1 } : null));
      kind = 'isolated';
    }
    const kinds: WordTiming['alignment'][] = spans.map(() => kind);
    // słownik wymowy (po słowie) i ręczne nadpisania (po indeksie tokenu)
    for (const sp of spans) {
      if (!sp) continue;
      const word = core(tokens[sp.tokenIndex] ?? '');
      const lex =
        cfg.pronunciations[word] ?? cfg.pronunciations[(tokens[sp.tokenIndex] ?? '').toLowerCase()];
      const own = input.overrides?.[sp.tokenIndex];
      const ph = own ?? lex;
      if (ph !== undefined) {
        const first = g2p[sp.from];
        if (first) first.phonemes = ph;
        for (let k = sp.from + 1; k < sp.to; k++) if (g2p[k]) g2p[k]!.phonemes = '';
        kinds[sp.tokenIndex] = 'manual';
      }
    }
    return { g2p, spans, kinds, tokens };
  }

  async synth(req: SynthRequest): Promise<SynthResult> {
    if (!this.model || !this.tokenizer) throw new Error('Silnik nie jest zainicjalizowany');
    const t0 = performance.now();
    const { g2p, spans, kinds, tokens } = await this.phonemize(req.input);
    const g2pMs = performance.now() - t0;

    // elementy do segmentacji: token G2P + spacja
    const spaceIds = this.idsOfChar(' ').length;
    const inSpan = new Array<boolean>(g2p.length).fill(false); // true = element NIE może być końcem segmentu
    for (const sp of spans) if (sp) for (let k = sp.from; k < sp.to - 1; k++) inSpan[k] = true;
    const items: SegItem[] = g2p.map((t, k) => ({
      len: this.idsOf(t.phonemes).length + (t.whitespace ? spaceIds : 0),
      strength: boundaryStrength(t.phonemes),
      cutOk: !inSpan[k],
    }));
    const plan = planSegments(items, MAX_SEGMENT_IDS);

    const style = await this.voice(req.voice);
    const pcmParts: Float32Array[] = [];
    const words: WordTiming[] = [];
    let offsetSec = 0;
    let inferMs = 0;
    let modelTokens = 0;
    const phonemeText: string[] = [];
    const tInfer0 = performance.now();

    for (let si = 0; si < plan.length; si++) {
      const [a, b] = plan[si]!;
      // ids segmentu + zakresy tokenów G2P
      const ids: number[] = [0];
      const range: [number, number][] = [];
      let text = '';
      for (let k = a; k < b; k++) {
        const t = g2p[k]!;
        const from = ids.length;
        const tid = this.idsOf(t.phonemes);
        ids.push(...tid);
        range[k] = [from, ids.length];
        text += t.phonemes;
        if (t.whitespace && k < b - 1) {
          ids.push(...this.idsOfChar(' '));
          text += ' ';
        }
      }
      ids.push(0);
      phonemeText.push(text);
      if (ids.length > 512) throw new Error(`Segment za długi: ${ids.length} tokenów`);
      modelTokens += ids.length;

      const offs = 256 * Math.min(Math.max(ids.length - 2, 0), 509);
      const ref = style.slice(offs, offs + 256);
      const tI = performance.now();
      const out = await this.model({
        input_ids: new Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
        style: new Tensor('float32', ref, [1, 256]),
        speed: new Tensor('float32', [req.speed], [1]),
      });
      inferMs += performance.now() - tI;
      const wave = out.waveform.data;
      const dur = out.durations.data;
      const frames = roundFrames(dur);
      const totalFrames = frames.reduce((s, x) => s + x, 0);
      const hop = totalFrames > 0 ? wave.length / totalFrames : 600;
      const trimStart = Math.max(0, (frames[0] ?? 0) - KEEP_LEAD_FRAMES);
      const trimEnd = Math.max(0, (frames[frames.length - 1] ?? 0) - KEEP_TAIL_FRAMES);
      const s0 = Math.round(trimStart * hop);
      const s1 = Math.max(s0, wave.length - Math.round(trimEnd * hop));
      const part = wave.subarray(s0, s1);
      const idSpans: IdSpan[] = [];
      for (const sp of spans) {
        if (!sp || sp.from < a || sp.to > b) continue;
        const first = range[sp.from];
        const last = range[sp.to - 1];
        if (!first || !last) continue;
        let phonemeCount = 0;
        for (let k = sp.from; k < sp.to; k++) phonemeCount += this.idsOf(g2p[k]!.phonemes).length;
        idSpans.push({
          tokenIndex: sp.tokenIndex,
          text: tokens[sp.tokenIndex] ?? '',
          idFrom: first[0],
          idTo: last[1],
          phonemeCount,
          alignment: kinds[sp.tokenIndex] ?? 'exact',
        });
      }
      words.push(
        ...buildWordTimings({
          durations: dur,
          samples: wave.length,
          sampleRate: SAMPLE_RATE,
          spans: idSpans,
          offsetSec,
          trimStartFrames: trimStart,
        }),
      );
      pcmParts.push(part);
      offsetSec += part.length / SAMPLE_RATE;
    }
    // tokeny bez wymowy (np. nie dopasowane) – brak wpisu = brak odsłuchu
    const total = pcmParts.reduce((s, p) => s + p.length, 0);
    const pcm = new Int16Array(total);
    let o = 0;
    for (const p of pcmParts) {
      for (let i = 0; i < p.length; i++)
        pcm[o + i] = Math.max(-32768, Math.min(32767, Math.round((p[i] ?? 0) * 32767)));
      o += p.length;
    }
    const totalMs = performance.now() - t0;
    const durationSec = total / SAMPLE_RATE;
    void tInfer0;
    return {
      pcm,
      sampleRate: SAMPLE_RATE,
      durationSec,
      words,
      phonemes: phonemeText.join(' '),
      stats: {
        g2pMs,
        inferMs,
        totalMs,
        segments: plan.length,
        modelTokens,
        rtf: durationSec > 0 ? totalMs / 1000 / durationSec : 0,
      },
    };
  }

  async dispose(): Promise<void> {
    await this.model?.dispose?.();
    this.model = undefined;
  }
}

async function detectWebGpu(): Promise<boolean> {
  try {
    const gpu = (
      globalThis.navigator as
        | (Navigator & { gpu?: { requestAdapter(): Promise<unknown> } })
        | undefined
    )?.gpu;
    return !!gpu && !!(await gpu.requestAdapter());
  } catch {
    return false;
  }
}
