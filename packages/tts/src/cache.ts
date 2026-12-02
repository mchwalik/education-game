import type { SentenceAudio } from './types';

export interface AudioCache {
  get(key: string): Promise<SentenceAudio | undefined>;
  put(key: string, audio: SentenceAudio): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  stats(): Promise<{ count: number; bytes: number }>;
}

export function cacheKey(sentenceId: string, textHash: string, engineKey: string): string {
  return `${engineKey}#${sentenceId}#${textHash}`;
}

export function audioBytes(a: SentenceAudio): number {
  return a.pcm.byteLength + a.words.length * 64 + a.phonemes.length * 2;
}

/** Cache w pamięci (testy, tryb bez IndexedDB). LRU po bajtach. */
export class MemoryAudioCache implements AudioCache {
  private map = new Map<string, SentenceAudio>();
  constructor(private maxBytes = Infinity) {}

  async get(key: string) {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  async put(key: string, audio: SentenceAudio) {
    this.map.delete(key);
    this.map.set(key, audio);
    let total = [...this.map.values()].reduce((s, a) => s + audioBytes(a), 0);
    for (const k of this.map.keys()) {
      if (total <= this.maxBytes || this.map.size <= 1) break;
      total -= audioBytes(this.map.get(k)!);
      this.map.delete(k);
    }
  }
  async has(key: string) {
    return this.map.has(key);
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  async clear() {
    this.map.clear();
  }
  async stats() {
    return {
      count: this.map.size,
      bytes: [...this.map.values()].reduce((s, a) => s + audioBytes(a), 0),
    };
  }
}

interface Meta {
  key: string;
  bytes: number;
  lastAccess: number;
}

const AUDIO = 'audio';
const META = 'meta';

/**
 * Cache trwały w IndexedDB (działa w oknie i w workerze). Dwa magazyny: `audio` (ciężkie PCM)
 * i `meta` (klucz, bajty, ostatni dostęp) – eksmisja LRU czyta tylko `meta`.
 */
export class IdbAudioCache implements AudioCache {
  private dbp?: Promise<IDBDatabase>;
  constructor(
    private dbName = 'eg-tts',
    private maxBytes = 200 * 1024 * 1024,
    private idb: IDBFactory = globalThis.indexedDB,
  ) {}

  private db(): Promise<IDBDatabase> {
    this.dbp ??= new Promise((resolve, reject) => {
      const req = this.idb.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(AUDIO);
        req.result.createObjectStore(META, { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.dbp;
  }

  private async run<T>(
    stores: string[],
    mode: IDBTransactionMode,
    fn: (s: Record<string, IDBObjectStore>) => IDBRequest<T> | void,
  ): Promise<T | undefined> {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const t = db.transaction(stores, mode);
      const map: Record<string, IDBObjectStore> = {};
      for (const n of stores) map[n] = t.objectStore(n);
      const r = fn(map);
      t.oncomplete = () => resolve(r ? (r.result as T) : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  async get(key: string) {
    const audio = (await this.run<SentenceAudio | undefined>([AUDIO], 'readonly', (s) =>
      s[AUDIO]!.get(key),
    )) as SentenceAudio | undefined;
    if (!audio) return undefined;
    void this.run([META], 'readwrite', (s) =>
      s[META]!.put({ key, bytes: audioBytes(audio), lastAccess: Date.now() } satisfies Meta),
    ).catch(() => undefined);
    return audio;
  }

  async put(key: string, audio: SentenceAudio) {
    await this.run([AUDIO, META], 'readwrite', (s) => {
      s[AUDIO]!.put(audio, key);
      s[META]!.put({ key, bytes: audioBytes(audio), lastAccess: Date.now() } satisfies Meta);
    });
    await this.evict();
  }

  async has(key: string) {
    return ((await this.run<number>([META], 'readonly', (s) => s[META]!.count(key))) ?? 0) > 0;
  }

  async delete(key: string) {
    await this.run([AUDIO, META], 'readwrite', (s) => {
      s[AUDIO]!.delete(key);
      s[META]!.delete(key);
    });
  }

  async clear() {
    await this.run([AUDIO, META], 'readwrite', (s) => {
      s[AUDIO]!.clear();
      s[META]!.clear();
    });
  }

  async stats() {
    const rows = ((await this.run<Meta[]>([META], 'readonly', (s) => s[META]!.getAll())) ??
      []) as Meta[];
    return { count: rows.length, bytes: rows.reduce((a, r) => a + r.bytes, 0) };
  }

  private async evict() {
    const rows = (
      ((await this.run<Meta[]>([META], 'readonly', (s) => s[META]!.getAll())) ?? []) as Meta[]
    ).sort((a, b) => a.lastAccess - b.lastAccess);
    let total = rows.reduce((a, r) => a + r.bytes, 0);
    const drop: string[] = [];
    for (const r of rows) {
      if (total <= this.maxBytes || rows.length - drop.length <= 1) break;
      drop.push(r.key);
      total -= r.bytes;
    }
    if (drop.length)
      await this.run([AUDIO, META], 'readwrite', (s) => {
        for (const k of drop) {
          s[AUDIO]!.delete(k);
          s[META]!.delete(k);
        }
      });
  }
}
