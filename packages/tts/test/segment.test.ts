import { describe, expect, it } from 'vitest';
import { boundaryStrength, planSegments } from '../src/segment';

const it_ = (len: number, strength = 0, cutOk = true) => ({ len, strength, cutOk });

describe('planSegments', () => {
  it('jeden segment, gdy się mieści', () => {
    expect(planSegments([it_(5), it_(5), it_(5)], 100)).toEqual([[0, 3]]);
  });
  it('tnie po najsilniejszej interpunkcji w segmencie', () => {
    const items = [it_(10), it_(10, 1), it_(10), it_(10, 3), it_(10), it_(10)];
    expect(planSegments(items, 45)).toEqual([
      [0, 4],
      [4, 6],
    ]);
  });
  it('przy równej sile wybiera najpóźniejsze cięcie', () => {
    const items = [it_(10, 1), it_(10, 1), it_(10, 1), it_(10)];
    expect(planSegments(items, 35)).toEqual([
      [0, 3],
      [3, 4],
    ]);
  });
  it('nie tnie w środku słowa wielotokenowego', () => {
    const items = [it_(10), it_(10, 0, false), it_(10), it_(10)];
    const segs = planSegments(items, 25);
    for (const [, to] of segs.slice(0, -1)) expect(items[to - 1]!.cutOk).toBe(true);
  });
  it('żaden segment (poza niecięliwym) nie przekracza limitu', () => {
    const items = Array.from({ length: 50 }, (_, i) => it_(7, i % 9 === 0 ? 1 : 0));
    for (const [a, b] of planSegments(items, 60)) {
      expect(items.slice(a, b).reduce((s, x) => s + x.len, 0)).toBeLessThanOrEqual(60);
    }
  });
  it('pokrywa wszystkie elementy bez dziur', () => {
    const items = Array.from({ length: 33 }, () => it_(9, 1));
    const segs = planSegments(items, 40);
    expect(segs[0]![0]).toBe(0);
    for (let i = 1; i < segs.length; i++) expect(segs[i]![0]).toBe(segs[i - 1]![1]);
    expect(segs.at(-1)![1]).toBe(33);
  });
});

describe('boundaryStrength', () => {
  it('rozpoznaje interpunkcję końcową (także w cudzysłowie)', () => {
    expect(boundaryStrength(',')).toBe(1);
    expect(boundaryStrength(';')).toBe(2);
    expect(boundaryStrength('.”')).toBe(3);
    expect(boundaryStrength('word')).toBe(0);
  });
});
