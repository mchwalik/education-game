import type {
  PrefetchOptions,
  SentenceAudio,
  SentenceInput,
  SpeakOptions,
  TtsEngine,
  TtsState,
  WordAvailability,
} from './types';

/** Minimalny kształt `SpeechSynthesisUtterance` (do atrapy w testach). */
export interface UtteranceLike {
  text: string;
  lang: string;
  rate: number;
  voice: unknown;
  onend: ((ev?: unknown) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
}

export interface VoiceLike {
  name: string;
  lang: string;
  localService?: boolean;
}

/** Minimalny kształt `window.speechSynthesis`. */
export interface SpeechSynthesisLike {
  speak(u: UtteranceLike): void;
  cancel(): void;
  getVoices(): VoiceLike[];
}

export interface WebSpeechOptions {
  synth?: SpeechSynthesisLike;
  createUtterance?: (text: string) => UtteranceLike;
  /** Język głosu; domyślnie `en-US`. Wybierany jest pierwszy głos `en*`, najpierw dokładnie ten język. */
  lang?: string;
  rate?: number;
  now?: () => number;
}

/** Błędy `onerror`, które oznaczają przerwanie przez nas (stop / nowe zdanie), a nie awarię. */
const INTERRUPTED = new Set(['canceled', 'interrupted']);

function globalSynth(): SpeechSynthesisLike | undefined {
  const g = globalThis as { speechSynthesis?: SpeechSynthesisLike };
  return g.speechSynthesis;
}

/** Czy środowisko ma Web Speech API (synteza). */
export function webSpeechSupported(): boolean {
  const g = globalThis as { speechSynthesis?: unknown; SpeechSynthesisUtterance?: unknown };
  return !!g.speechSynthesis && !!g.SpeechSynthesisUtterance;
}

/**
 * Zapas syntezy: czyta zdania przez `speechSynthesis` (głos systemowy en). Brak znaczników słów, brak PCM —
 * dlatego odsłuch pojedynczego wyrazu jest niedostępny (`wordAvailability` → `no-timing`, `speakWord` → false),
 * zgodnie z regułą „bez znaczników nie oferuj słowa”. `speakSentence` zwraca opis bez nagrania:
 * `pcm.length === 0`, `words = []`, `engineKey` zaczyna się od `web-speech|`.
 */
export class WebSpeechTts implements TtsEngine {
  private synth: SpeechSynthesisLike;
  private makeUtterance: (text: string) => UtteranceLike;
  private lang: string;
  private rate: number;
  private now: () => number;
  private token = 0;
  private listeners = new Set<(s: TtsState) => void>();
  private st: TtsState = { phase: 'ready', voice: 'web-speech', progress: {}, queued: 0 };

  constructor(opts: WebSpeechOptions = {}) {
    const synth = opts.synth ?? globalSynth();
    if (!synth) throw new Error('Brak speechSynthesis w tym środowisku');
    this.synth = synth;
    this.makeUtterance =
      opts.createUtterance ??
      ((text) => {
        const Ctor = (
          globalThis as unknown as { SpeechSynthesisUtterance: new (t: string) => UtteranceLike }
        ).SpeechSynthesisUtterance;
        return new Ctor(text);
      });
    this.lang = opts.lang ?? 'en-US';
    this.rate = opts.rate ?? 1;
    this.now = opts.now ?? (() => Date.now());
  }

  get state(): TtsState {
    return this.st;
  }

  subscribe(fn: (s: TtsState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<TtsState>) {
    this.st = { ...this.st, ...patch };
    for (const l of this.listeners) l(this.st);
  }

  private pickVoice(): VoiceLike | undefined {
    const voices = this.synth.getVoices();
    const want = this.lang.toLowerCase();
    return (
      voices.find((v) => v.lang.toLowerCase().replace('_', '-') === want) ??
      voices.find((v) => v.lang.toLowerCase().startsWith('en'))
    );
  }

  async speakSentence(
    id: string,
    text: string,
    _options: SpeakOptions = {},
  ): Promise<SentenceAudio | undefined> {
    const token = ++this.token;
    this.synth.cancel();
    const voice = this.pickVoice();
    const u = this.makeUtterance(text);
    u.lang = voice?.lang ?? this.lang;
    u.rate = this.rate;
    if (voice) u.voice = voice;
    const started = this.now();
    this.set({
      phase: 'playing',
      currentSentenceId: id,
      voice: voice?.name ?? 'web-speech',
      error: undefined,
    });
    const finish = (patch: Partial<TtsState> = {}) => {
      if (token === this.token)
        this.set({ phase: 'ready', currentSentenceId: undefined, ...patch });
    };
    return new Promise<SentenceAudio | undefined>((resolve, reject) => {
      u.onend = () => {
        finish();
        if (token !== this.token) return resolve(undefined);
        resolve(this.describe(id, text, (this.now() - started) / 1000, voice?.name));
      };
      u.onerror = (ev) => {
        if (INTERRUPTED.has(ev.error ?? '')) {
          finish();
          return resolve(undefined);
        }
        const msg = `speechSynthesis: ${ev.error ?? 'błąd'}`;
        finish({ error: msg });
        reject(new Error(msg));
      };
      this.synth.speak(u);
    });
  }

  private describe(id: string, text: string, durationSec: number, voice?: string): SentenceAudio {
    return {
      sentenceId: id,
      textHash: `web-speech:${text.length}`,
      engineKey: `web-speech|${voice ?? 'default'}`,
      sampleRate: 0,
      durationSec,
      words: [],
      phonemes: '',
      createdAt: this.now(),
      pcm: new Int16Array(0),
      stats: { g2pMs: 0, inferMs: 0, totalMs: 0, segments: 0, modelTokens: 0, rtf: 0 },
    };
  }

  /** Bez znaczników słów: zawsze `false`. */
  async speakWord(): Promise<boolean> {
    return false;
  }

  async wordAvailability(): Promise<WordAvailability> {
    return { available: false, reason: 'no-timing' };
  }

  /** Nie ma czego generować w tle. */
  prefetch(_sentences: SentenceInput[], _options?: PrefetchOptions): number {
    return 0;
  }

  /** `speechSynthesis` nie wymaga generowania — zdanie można czytać od razu. */
  async isReady(): Promise<boolean> {
    return true;
  }

  cancelPrefetch(): number {
    return 0;
  }

  stop(): void {
    this.token++;
    this.synth.cancel();
    this.set({ phase: 'ready', currentSentenceId: undefined });
  }

  async unlock(): Promise<void> {
    /* speechSynthesis nie ma kontekstu do odblokowania; wymaga tylko gestu użytkownika */
  }
}
