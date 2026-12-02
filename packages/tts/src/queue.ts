import type { Priority } from './types';

/** Kolejność obsługi: im mniejsza liczba, tym wcześniej. now > bieżący rozdział > słówka > następny rozdział. */
export const PRIORITY_ORDER: Record<Priority, number> = { now: 0, chapter: 1, vocab: 2, next: 3 };

export class CancelledError extends Error {
  constructor(message = 'Anulowano') {
    super(message);
    this.name = 'CancelledError';
  }
}

interface Job<R> {
  key: string;
  priority: Priority;
  seq: number;
  waiters: { resolve: (r: R) => void; reject: (e: unknown) => void }[];
}

/**
 * Kolejka zadań o jednej współbieżności (jeden model = jedna synteza naraz).
 * - to samo `key` nie jest kolejkowane dwa razy (kolejne `add` dołączają się do wyniku i mogą podnieść priorytet),
 * - zadanie `now` wyprzedza oczekujące, ale nie przerywa trwającego (ONNX nie da się przerwać w środku),
 * - w obrębie priorytetu: FIFO.
 */
export class PriorityQueue<R> {
  private pendingJobs = new Map<string, Job<R>>();
  private running?: Job<R>;
  private seq = 0;
  private pumping = false;

  constructor(
    private worker: (key: string) => Promise<R>,
    private onChange: () => void = () => undefined,
  ) {}

  /** liczba oczekujących (bez trwającego) */
  get pending(): number {
    return this.pendingJobs.size;
  }
  get runningKey(): string | undefined {
    return this.running?.key;
  }
  has(key: string): boolean {
    return this.pendingJobs.has(key) || this.running?.key === key;
  }

  add(key: string, priority: Priority): Promise<R> {
    if (this.running?.key === key) {
      return new Promise((resolve, reject) => this.running!.waiters.push({ resolve, reject }));
    }
    let job = this.pendingJobs.get(key);
    if (job) {
      if (PRIORITY_ORDER[priority] < PRIORITY_ORDER[job.priority]) job.priority = priority;
    } else {
      job = { key, priority, seq: this.seq++, waiters: [] };
      this.pendingJobs.set(key, job);
    }
    const p = new Promise<R>((resolve, reject) => job!.waiters.push({ resolve, reject }));
    this.onChange();
    void this.pump();
    return p;
  }

  /** Anuluje oczekujące zadania (trwające dokończy się). Zwraca liczbę anulowanych. */
  cancelPending(filter: (priority: Priority, key: string) => boolean = () => true): number {
    let n = 0;
    for (const [k, j] of this.pendingJobs) {
      if (!filter(j.priority, k)) continue;
      this.pendingJobs.delete(k);
      for (const w of j.waiters) w.reject(new CancelledError());
      n++;
    }
    if (n) this.onChange();
    return n;
  }

  private next(): Job<R> | undefined {
    let best: Job<R> | undefined;
    for (const j of this.pendingJobs.values()) {
      if (
        !best ||
        PRIORITY_ORDER[j.priority] < PRIORITY_ORDER[best.priority] ||
        (j.priority === best.priority && j.seq < best.seq)
      )
        best = j;
    }
    return best;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (let job = this.next(); job; job = this.next()) {
        this.pendingJobs.delete(job.key);
        this.running = job;
        this.onChange();
        try {
          const r = await this.worker(job.key);
          for (const w of job.waiters) w.resolve(r);
        } catch (e) {
          for (const w of job.waiters) w.reject(e);
        }
        this.running = undefined;
        this.onChange();
      }
    } finally {
      this.pumping = false;
    }
  }

  /** Czeka aż kolejka (oczekujące + trwające) będzie pusta. */
  async idle(): Promise<void> {
    while (this.pendingJobs.size || this.running) await new Promise((r) => setTimeout(r, 5));
  }
}
