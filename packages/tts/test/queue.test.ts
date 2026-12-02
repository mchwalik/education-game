import { describe, expect, it } from 'vitest';
import { CancelledError, PriorityQueue } from '../src/queue';

function make() {
  const order: string[] = [];
  let release: () => void = () => undefined;
  let gate: Promise<void> = Promise.resolve();
  const q = new PriorityQueue<string>(async (key) => {
    await gate;
    order.push(key);
    return key.toUpperCase();
  });
  return {
    q,
    order,
    hold() {
      gate = new Promise((r) => (release = r));
    },
    release: () => release(),
  };
}

describe('PriorityQueue', () => {
  it('obsługuje wg priorytetu: now > chapter > vocab > next, FIFO w obrębie', async () => {
    const t = make();
    t.hold();
    const first = t.q.add('first', 'next'); // zaczyna się od razu (trwające)
    const ps = [
      t.q.add('n1', 'next'),
      t.q.add('v1', 'vocab'),
      t.q.add('c1', 'chapter'),
      t.q.add('c2', 'chapter'),
      t.q.add('now1', 'now'),
    ];
    t.release();
    await Promise.all([first, ...ps]);
    expect(t.order).toEqual(['first', 'now1', 'c1', 'c2', 'v1', 'n1']);
  });

  it('nie dubluje zadań o tym samym kluczu i podnosi priorytet', async () => {
    const t = make();
    t.hold();
    const run = t.q.add('busy', 'next');
    const a = t.q.add('x', 'next');
    const b = t.q.add('x', 'now');
    const c = t.q.add('y', 'chapter');
    expect(t.q.pending).toBe(2);
    t.release();
    expect(await Promise.all([run, a, b, c])).toEqual(['BUSY', 'X', 'X', 'Y']);
    expect(t.order).toEqual(['busy', 'x', 'y']);
  });

  it('dołącza do trwającego zadania', async () => {
    const t = make();
    t.hold();
    const a = t.q.add('same', 'next');
    const b = t.q.add('same', 'now');
    t.release();
    expect(await Promise.all([a, b])).toEqual(['SAME', 'SAME']);
    expect(t.order).toEqual(['same']);
  });

  it('cancelPending odrzuca oczekujące, nie trwające', async () => {
    const t = make();
    t.hold();
    const running = t.q.add('r', 'now');
    const p1 = t.q.add('a', 'next');
    const p2 = t.q.add('b', 'now');
    expect(t.q.cancelPending((p) => p === 'next')).toBe(1);
    await expect(p1).rejects.toBeInstanceOf(CancelledError);
    t.release();
    await Promise.all([running, p2]);
    expect(t.order).toEqual(['r', 'b']);
  });

  it('błąd zadania nie zatrzymuje kolejki', async () => {
    const q = new PriorityQueue<string>(async (k) => {
      if (k === 'bad') throw new Error('boom');
      return k;
    });
    const bad = q.add('bad', 'now');
    const ok = q.add('ok', 'chapter');
    await expect(bad).rejects.toThrow('boom');
    expect(await ok).toBe('ok');
  });
});
