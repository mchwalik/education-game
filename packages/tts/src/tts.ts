import { cacheKey, MemoryAudioCache, type AudioCache } from './cache';
import { engineKey, resolveConfig } from './config';
import type { InitInfo, SynthEngine } from './engine';
import { hashText } from './hash';
import type { AudioOutput } from './player';
import { CancelledError, PriorityQueue } from './queue';
import { wordSliceRange } from './timings';
import type {
  ModelProgress,
  PrefetchOptions,
  Priority,
  ResolvedTtsConfig,
  SentenceAudio,
  SentenceInput,
  TtsConfig,
  TtsEngine,
  TtsState,
  WordAvailability,
} from './types';

export interface TtsDeps {
  engine: SynthEngine;
  cache?: AudioCache;
  output?: AudioOutput;
}

type Listener = (s: TtsState) => void;

const HOT_MAX = 24;

/**
 * Fasada TTS: `speakSentence`, `speakWord`, `prefetch`, `stop`, `state`.
 * Zależności (silnik, cache, wyjście audio) są wstrzykiwane – w przeglądarce składa je `createBrowserTts`.
 */
export class Tts implements TtsEngine {
  readonly config: ResolvedTtsConfig;
  private engine: SynthEngine;
  private cache: AudioCache;
  private output?: AudioOutput;
  private queue: PriorityQueue<SentenceAudio>;
  private inputs = new Map<string, SentenceInput>();
  private hot = new Map<string, SentenceAudio>();
  private listeners = new Set<Listener>();
  private loading?: Promise<InitInfo>;
  private info?: InitInfo;
  private ekey = '';
  private playToken = 0;
  private playing = false;
  private st: TtsState;

  constructor(config: TtsConfig, deps: TtsDeps) {
    this.config = resolveConfig(config);
    this.engine = deps.engine;
    this.cache = deps.cache ?? new MemoryAudioCache(this.config.cacheMaxBytes);
    this.output = deps.output;
    this.queue = new PriorityQueue(
      (key) => this.generate(key),
      () => this.refresh(),
    );
    this.st = { phase: 'idle', voice: this.config.voice, progress: {}, queued: 0 };
  }

  /** Migawka stanu (niemutowalna – nowy obiekt przy każdej zmianie). */
  get state(): TtsState {
    return this.st;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Informacje o silniku po załadowaniu (backend, kwantyzacja, czasy). */
  get engineInfo(): InitInfo | undefined {
    return this.info;
  }

  private refresh(patch: Partial<TtsState> = {}) {
    // fazy jawne (idle/loading-model/error/ready po załadowaniu) ustawia tylko load(); w pozostałych wyprowadzamy z kolejki i odtwarzania
    let phase = patch.phase ?? this.st.phase;
    if (!patch.phase && (phase === 'ready' || phase === 'generating' || phase === 'playing')) {
      phase = this.playing ? 'playing' : this.queue.runningKey ? 'generating' : 'ready';
    }
    const cur = this.queue.runningKey ?? (this.playing ? this.st.currentSentenceId : undefined);
    this.st = {
      ...this.st,
      ...patch,
      phase,
      queued: this.queue.pending,
      currentSentenceId: 'currentSentenceId' in patch ? patch.currentSentenceId : cur,
    };
    for (const l of this.listeners) l(this.st);
  }

  /** Pobranie i uruchomienie modelu (jednokrotne). Wołane automatycznie przy pierwszym speak lub prefetch. */
  load(): Promise<InitInfo> {
    this.loading ??= (async () => {
      this.refresh({ phase: 'loading-model', error: undefined, progress: {} });
      try {
        const info = await this.engine.init(this.config, (p: ModelProgress) => {
          this.st = { ...this.st, progress: { ...this.st.progress, [p.file]: p } };
          for (const l of this.listeners) l(this.st);
        });
        this.info = info;
        this.ekey = engineKey(this.config, info.dtype);
        this.refresh({
          phase: 'ready',
          backend: info.backend,
          dtype: info.dtype,
          loadMs: info.loadMs,
        });
        return info;
      } catch (e) {
        this.loading = undefined;
        this.refresh({ phase: 'error', error: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    })();
    return this.loading;
  }

  private register(s: SentenceInput) {
    this.inputs.set(s.id, s);
  }

  private async generate(id: string): Promise<SentenceAudio> {
    const input = this.inputs.get(id);
    if (!input) throw new Error(`Nieznane zdanie: ${id}`);
    await this.load();
    const textHash = await hashText(
      input.text + '\u0000' + JSON.stringify(input.overrides ?? {}) + (input.phonemes ?? ''),
    );
    const key = cacheKey(id, textHash, this.ekey);
    const hit = await this.cache.get(key);
    if (hit) return this.remember(hit);
    const r = await this.engine.synth({
      input,
      voice: this.config.voice,
      speed: this.config.speed,
    });
    const audio: SentenceAudio = {
      sentenceId: id,
      textHash,
      engineKey: this.ekey,
      sampleRate: r.sampleRate,
      pcm: r.pcm,
      durationSec: r.durationSec,
      words: r.words,
      phonemes: r.phonemes,
      stats: r.stats,
      createdAt: Date.now(),
    };
    await this.cache.put(key, audio);
    return this.remember(audio);
  }

  private remember(a: SentenceAudio): SentenceAudio {
    this.hot.delete(a.sentenceId);
    this.hot.set(a.sentenceId, a);
    while (this.hot.size > HOT_MAX) this.hot.delete(this.hot.keys().next().value as string);
    return a;
  }

  /** Rejestruje zdanie i zwraca jego audio (z cache lub wygenerowane) BEZ odtwarzania. */
  async synthesize(input: SentenceInput, priority: Priority = 'now'): Promise<SentenceAudio> {
    this.register(input);
    return this.getAudio(input.id, priority);
  }

  /** Zwraca audio (z cache lub wygenerowane z priorytetem `priority`). */
  async getAudio(id: string, priority: Priority = 'now'): Promise<SentenceAudio> {
    return this.queue.add(id, priority);
  }

  /** Czy audio zdania jest już w cache (bez generowania). */
  async isReady(id: string, text?: string): Promise<boolean> {
    if (this.hot.has(id)) return true;
    const input = this.inputs.get(id);
    const t = text ?? input?.text;
    if (!t || !this.ekey) return false;
    const textHash = await hashText(
      t + '\u0000' + JSON.stringify(input?.overrides ?? {}) + (input?.phonemes ?? ''),
    );
    return this.cache.has(cacheKey(id, textHash, this.ekey));
  }

  /**
   * Czyta zdanie na głos (generuje, jeśli trzeba). Nowe wywołanie przerywa poprzednie odtwarzanie i anuluje
   * oczekujące poprzednie żądania „now”. Zwraca `undefined`, gdy żądanie zostało anulowane (stop / nowe zdanie).
   */
  async speakSentence(
    id: string,
    text: string,
    opts: Pick<SentenceInput, 'tokens' | 'phonemes' | 'overrides'> = {},
  ): Promise<SentenceAudio | undefined> {
    this.register({ id, text, ...opts });
    const token = ++this.playToken;
    this.output?.stop();
    this.playing = false;
    this.queue.cancelPending((p, k) => p === 'now' && k !== id);
    this.refresh({ currentSentenceId: id });
    let audio: SentenceAudio;
    try {
      audio = await this.getAudio(id, 'now');
    } catch (e) {
      if (e instanceof CancelledError) return undefined;
      throw e;
    }
    if (token !== this.playToken) return undefined; // użytkownik zdążył poprosić o coś innego / stop()
    await this.playRange(audio, 0, Infinity, token);
    return audio;
  }

  /** Dostępność odsłuchu wyrazu (próg pewności; brak audio zdania = 'not-generated'). */
  async wordAvailability(sentenceId: string, tokenIndex: number): Promise<WordAvailability> {
    const audio = await this.peek(sentenceId);
    if (!audio) return { available: false, reason: 'not-generated' };
    const w = audio.words.find((x) => x.tokenIndex === tokenIndex);
    if (!w) return { available: false, reason: 'no-timing' };
    if (w.confidence < this.config.confidenceThreshold)
      return { available: false, reason: 'low-confidence', confidence: w.confidence };
    return { available: true, confidence: w.confidence };
  }

  /** Odsłuch pojedynczego wyrazu = wycinek audio zdania. Zwraca false, gdy pewność poniżej progu. */
  async speakWord(sentenceId: string, tokenIndex: number): Promise<boolean> {
    let audio = await this.peek(sentenceId);
    if (!audio) {
      if (!this.inputs.has(sentenceId))
        throw new Error(`Zdanie ${sentenceId} nie było wcześniej podane (speakSentence/prefetch)`);
      audio = await this.getAudio(sentenceId, 'now');
    }
    const av = await this.wordAvailability(sentenceId, tokenIndex);
    if (!av.available) return false;
    const range = wordSliceRange(audio.words, tokenIndex, audio.durationSec);
    if (!range) return false;
    const token = ++this.playToken;
    this.output?.stop();
    await this.playRange(audio, range[0], range[1], token);
    return true;
  }

  private async peek(id: string): Promise<SentenceAudio | undefined> {
    const h = this.hot.get(id);
    if (h) return h;
    const input = this.inputs.get(id);
    if (!input || !this.ekey) return undefined;
    const textHash = await hashText(
      input.text + '\u0000' + JSON.stringify(input.overrides ?? {}) + (input.phonemes ?? ''),
    );
    const a = await this.cache.get(cacheKey(id, textHash, this.ekey));
    return a ? this.remember(a) : undefined;
  }

  private async playRange(audio: SentenceAudio, a: number, b: number, token: number) {
    if (!this.output) return;
    this.playing = true;
    this.refresh({ currentSentenceId: audio.sentenceId });
    try {
      await this.output.play(audio.pcm, audio.sampleRate, a, b);
    } finally {
      if (token === this.playToken) {
        this.playing = false;
        this.refresh({ currentSentenceId: undefined });
      }
    }
  }

  /** Kolejkuje generowanie zdań w tle (bez odtwarzania). Zwraca liczbę dodanych do kolejki. */
  prefetch(sentences: SentenceInput[], opts: PrefetchOptions = {}): number {
    const priority = opts.priority ?? 'chapter';
    let added = 0;
    for (const s of sentences) {
      this.register(s);
      if (this.hot.has(s.id) || this.queue.has(s.id)) continue;
      added++;
      void (async () => {
        try {
          if (this.ekey && (await this.isReady(s.id, s.text))) return;
          await this.queue.add(s.id, priority);
        } catch (e) {
          if (!(e instanceof CancelledError)) console.warn('[tts] prefetch nieudany', s.id, e);
        }
      })();
    }
    return added;
  }

  /** Anuluje oczekujące zadania prefetchu (trwające dokończy się). */
  cancelPrefetch(): number {
    return this.queue.cancelPending((p) => p !== 'now');
  }

  /** Zatrzymuje odtwarzanie i anuluje oczekujące żądania odczytu. Prefetch w tle trwa dalej. */
  stop(): void {
    this.playToken++;
    this.output?.stop();
    this.queue.cancelPending((p) => p === 'now');
    this.playing = false;
    this.refresh({ currentSentenceId: undefined });
  }

  /** Odblokowanie AudioContext (wołać z handlera kliknięcia, zanim zaczniemy czytać). */
  async unlock(): Promise<void> {
    await this.output?.unlock?.();
  }

  async idle(): Promise<void> {
    await this.queue.idle();
  }

  async clearCache(): Promise<void> {
    this.hot.clear();
    await this.cache.clear();
  }

  cacheStats() {
    return this.cache.stats();
  }

  async dispose(): Promise<void> {
    this.stop();
    this.cancelPrefetch();
    await this.engine.dispose();
  }
}
