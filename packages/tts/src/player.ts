/** Wyjście audio – interfejs, żeby testy mogły podstawić atrapę. */
export interface AudioOutput {
  /** Odtwarza wycinek [startSec, endSec) PCM; promise kończy się po zakończeniu (lub zatrzymaniu). */
  play(
    pcm: Int16Array,
    sampleRate: number,
    startSec?: number,
    endSec?: number,
  ): Promise<'ended' | 'stopped'>;
  stop(): void;
  /** Odblokowanie AudioContext – wołać z gestu użytkownika. */
  unlock?(): Promise<void>;
}

/** Web Audio API: AudioBufferSourceNode + krótkie narastanie/wyciszanie (bez trzasków na cięciach słów). */
export class WebAudioOutput implements AudioOutput {
  private ctx?: AudioContext;
  private current?: { src: AudioBufferSourceNode; done: (r: 'ended' | 'stopped') => void };

  constructor(private fadeSec = 0.008) {}

  private context(): AudioContext {
    this.ctx ??= new AudioContext();
    return this.ctx;
  }

  async unlock(): Promise<void> {
    const c = this.context();
    if (c.state === 'suspended') await c.resume();
  }

  async play(
    pcm: Int16Array,
    sampleRate: number,
    startSec = 0,
    endSec = Infinity,
  ): Promise<'ended' | 'stopped'> {
    this.stop();
    const c = this.context();
    if (c.state === 'suspended') await c.resume();
    const total = pcm.length / sampleRate;
    const a = Math.max(0, Math.min(startSec, total));
    const b = Math.max(a, Math.min(endSec, total));
    const from = Math.floor(a * sampleRate);
    const to = Math.floor(b * sampleRate);
    const n = to - from;
    if (n <= 0) return 'ended';
    const buf = c.createBuffer(1, n, sampleRate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = (pcm[from + i] ?? 0) / 32768;
    const fade = Math.min(Math.floor(this.fadeSec * sampleRate), Math.floor(n / 2));
    for (let i = 0; i < fade; i++) {
      const g = i / fade;
      ch[i]! *= g;
      ch[n - 1 - i]! *= g;
    }
    const src = c.createBufferSource();
    src.buffer = buf;
    src.connect(c.destination);
    return new Promise((resolve) => {
      const done = (r: 'ended' | 'stopped') => {
        if (this.current?.src === src) this.current = undefined;
        resolve(r);
      };
      this.current = { src, done };
      src.onended = () => done('ended');
      src.start();
    });
  }

  stop(): void {
    const cur = this.current;
    if (!cur) return;
    this.current = undefined;
    try {
      cur.src.onended = null;
      cur.src.stop();
    } catch {
      /* już zatrzymane */
    }
    cur.done('stopped');
  }
}
