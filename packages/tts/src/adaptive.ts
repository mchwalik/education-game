import type {
  PrefetchOptions,
  SentenceAudio,
  SentenceInput,
  SpeakOptions,
  SynthStats,
  TtsEngine,
  TtsState,
  WordAvailability,
} from './types';

/**
 * Próg RTF (czas syntezy / czas audio), powyżej którego Kokoro uznajemy za „za wolne” i przechodzimy na Web Speech.
 * DO KALIBRACJI po pomiarze na telefonie (apps/tts-lab). 1 = synteza w tempie czasu rzeczywistego;
 * sandbox (WASM, 1 wątek, szum) dał 3–4, telefonu jeszcze nie zmierzono — stąd wartość startowa, nie wynik pomiaru.
 */
export const KOKORO_MAX_RTF = 1;
/** Ile ostatnich syntez uśredniamy przy ocenie tempa. */
export const RTF_WINDOW = 3;
/** Minimalna liczba syntez, zanim wolno uznać Kokoro za za wolne (jedna próbka bywa szumem). */
export const RTF_MIN_SAMPLES = 2;

export type EngineChoice = 'kokoro' | 'web-speech' | 'none';
export type FallbackReason = 'kokoro-unavailable' | 'model-load-failed' | 'too-slow' | 'manual';

/** `TtsState` + widoczny wybór silnika. */
export interface AdaptiveState extends TtsState {
  engine: EngineChoice;
  /** Dlaczego nie Kokoro (tylko gdy `engine !== 'kokoro'`). */
  fallbackReason?: FallbackReason;
  /** Komunikat błędu Kokoro, który spowodował przejście na zapas. */
  primaryError?: string;
}

/** Silnik główny: `Tts` (Kokoro) albo coś o tym samym kształcie. */
export interface PrimaryEngine extends TtsEngine {
  cancelPrefetch(): number;
}

export interface AdaptiveOptions {
  maxRtf?: number;
  window?: number;
  minSamples?: number;
}

/**
 * Wybiera silnik odsłuchu: Kokoro (z znacznikami słów) dopóki jest dostępny i dość szybki;
 * inaczej Web Speech (tylko odsłuch zdania). Przejście jest jednokierunkowe, dopóki ktoś nie wywoła `setEngine('kokoro')`.
 */
export class AdaptiveTts implements TtsEngine {
  private choice: EngineChoice;
  private reason?: FallbackReason;
  private primaryError?: string;
  private rtfs: number[] = [];
  private seen = new WeakSet<SynthStats>();
  private listeners = new Set<(s: AdaptiveState) => void>();
  private cached?: {
    src: TtsState;
    engine: EngineChoice;
    reason?: FallbackReason;
    err?: string;
    out: AdaptiveState;
  };
  private maxRtf: number;
  private window: number;
  private minSamples: number;

  constructor(
    private primary: PrimaryEngine | undefined,
    private fallback: TtsEngine | undefined,
    opts: AdaptiveOptions = {},
  ) {
    this.maxRtf = opts.maxRtf ?? KOKORO_MAX_RTF;
    this.window = opts.window ?? RTF_WINDOW;
    this.minSamples = opts.minSamples ?? RTF_MIN_SAMPLES;
    if (primary) this.choice = 'kokoro';
    else if (fallback) {
      this.choice = 'web-speech';
      this.reason = 'kokoro-unavailable';
    } else this.choice = 'none';
    const notify = () => this.emit();
    primary?.subscribe(() => this.choice === 'kokoro' && notify());
    fallback?.subscribe(() => this.choice === 'web-speech' && notify());
  }

  private active(): TtsEngine | undefined {
    return this.choice === 'kokoro'
      ? this.primary
      : this.choice === 'web-speech'
        ? this.fallback
        : undefined;
  }

  get engine(): EngineChoice {
    return this.choice;
  }

  get state(): AdaptiveState {
    const src: TtsState = this.active()?.state ?? {
      phase: 'idle',
      voice: '',
      progress: {},
      queued: 0,
    };
    const c = this.cached;
    if (
      c &&
      c.src === src &&
      c.engine === this.choice &&
      c.reason === this.reason &&
      c.err === this.primaryError
    )
      return c.out;
    const out: AdaptiveState = {
      ...src,
      engine: this.choice,
      ...(this.reason ? { fallbackReason: this.reason } : {}),
      ...(this.primaryError ? { primaryError: this.primaryError } : {}),
    };
    this.cached = { src, engine: this.choice, reason: this.reason, err: this.primaryError, out };
    return out;
  }

  subscribe(fn: (s: AdaptiveState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    const s = this.state;
    for (const l of this.listeners) l(s);
  }

  private switchToFallback(reason: FallbackReason, error?: string): boolean {
    if (!this.fallback || this.choice === 'web-speech') return false;
    this.primary?.cancelPrefetch();
    this.primary?.stop();
    this.choice = 'web-speech';
    this.reason = reason;
    this.primaryError = error;
    this.emit();
    return true;
  }

  /** Ręczny wybór silnika (np. ponowna próba Kokoro po poprawie sieci). `kokoro` wymaga dostępnego silnika głównego. */
  setEngine(choice: 'kokoro' | 'web-speech'): boolean {
    if (choice === 'kokoro') {
      if (!this.primary) return false;
      this.fallback?.stop();
      this.choice = 'kokoro';
      this.reason = undefined;
      this.primaryError = undefined;
      this.rtfs = [];
      this.emit();
      return true;
    }
    return this.switchToFallback('manual');
  }

  /** Zasila ocenę tempa wynikiem syntezy (wołane automatycznie przez `speakSentence`; publiczne dla tts-lab/prefetchu). */
  recordSynthesis(stats: SynthStats): void {
    if (this.seen.has(stats) || !(stats.rtf > 0)) return;
    this.seen.add(stats);
    this.rtfs.push(stats.rtf);
    if (this.rtfs.length > this.window) this.rtfs.shift();
    if (this.rtfs.length < this.minSamples) return;
    const mean = this.rtfs.reduce((a, b) => a + b, 0) / this.rtfs.length;
    if (mean > this.maxRtf) this.switchToFallback('too-slow');
  }

  async speakSentence(
    id: string,
    text: string,
    options?: SpeakOptions,
  ): Promise<SentenceAudio | undefined> {
    if (this.choice === 'none')
      throw new Error('Brak silnika TTS (ani Kokoro, ani speechSynthesis)');
    if (this.choice === 'kokoro') {
      try {
        const audio = await this.primary!.speakSentence(id, text, options);
        if (audio) this.recordSynthesis(audio.stats);
        return audio;
      } catch (e) {
        // model się nie pobrał / nie uruchomił (faza error z load()); błąd syntezy pojedynczego zdania nie przełącza silnika
        if (this.primary!.state.phase !== 'error' || !this.fallback) throw e;
        this.switchToFallback('model-load-failed', e instanceof Error ? e.message : String(e));
      }
    }
    return this.fallback!.speakSentence(id, text, options);
  }

  async speakWord(sentenceId: string, tokenIndex: number): Promise<boolean> {
    return this.choice === 'kokoro' ? this.primary!.speakWord(sentenceId, tokenIndex) : false;
  }

  async wordAvailability(sentenceId: string, tokenIndex: number): Promise<WordAvailability> {
    if (this.choice === 'kokoro') return this.primary!.wordAvailability(sentenceId, tokenIndex);
    return { available: false, reason: 'no-timing' };
  }

  prefetch(sentences: SentenceInput[], options?: PrefetchOptions): number {
    return this.choice === 'kokoro' ? this.primary!.prefetch(sentences, options) : 0;
  }

  async isReady(id: string, text?: string): Promise<boolean> {
    const a = this.active();
    return a ? a.isReady(id, text) : false;
  }

  cancelPrefetch(): number {
    return this.primary?.cancelPrefetch() ?? 0;
  }

  stop(): void {
    this.primary?.stop();
    this.fallback?.stop();
  }

  async unlock(): Promise<void> {
    await this.primary?.unlock();
    await this.fallback?.unlock();
  }
}
