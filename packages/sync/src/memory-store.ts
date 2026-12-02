import type { ParkedEvent, SyncEvent, SyncStore } from './types.ts';

/** Atrapa magazynu w pamięci (testy i środowiska bez IndexedDB). Ten sam kontrakt co IndexedDB. */
export class MemoryStore implements SyncStore {
  private log = new Map<string, SyncEvent>();
  private outbox: string[] = [];
  private parkedMap = new Map<string, ParkedEvent>();
  private cursor = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  async appendLocal(event: SyncEvent): Promise<void> {
    if (this.log.has(event.event_id)) return;
    this.log.set(event.event_id, structuredClone(event));
    this.outbox.push(event.event_id);
  }
  async pending(limit: number): Promise<SyncEvent[]> {
    return this.outbox.slice(0, limit).map((id) => structuredClone(this.log.get(id) as SyncEvent));
  }
  async pendingCount(): Promise<number> {
    return this.outbox.length;
  }
  async markSent(ids: readonly string[]): Promise<void> {
    const s = new Set(ids);
    this.outbox = this.outbox.filter((id) => !s.has(id));
  }
  async park(entries: readonly { event_id: string; reason: string }[]): Promise<void> {
    for (const { event_id, reason } of entries) {
      const ev = this.log.get(event_id);
      if (!ev) continue;
      this.outbox = this.outbox.filter((id) => id !== event_id);
      this.parkedMap.set(event_id, {
        event: structuredClone(ev),
        reason,
        parked_at: this.now().toISOString(),
      });
    }
  }
  async parked(): Promise<ParkedEvent[]> {
    return [...this.parkedMap.values()].map((p) => structuredClone(p));
  }
  async requeueParked(): Promise<number> {
    const ids = [...this.parkedMap.keys()];
    this.outbox.push(...ids);
    this.parkedMap.clear();
    return ids.length;
  }
  async ingestRemote(events: readonly SyncEvent[], cursor: number): Promise<{ added: number }> {
    let added = 0;
    for (const e of events) {
      if (this.log.has(e.event_id)) continue;
      this.log.set(e.event_id, structuredClone(e));
      added++;
    }
    this.cursor = Math.max(this.cursor, cursor);
    return { added };
  }
  async getCursor(): Promise<number> {
    return this.cursor;
  }
  async readLog(): Promise<SyncEvent[]> {
    return [...this.log.values()].map((e) => structuredClone(e));
  }
  close(): void {}
}
