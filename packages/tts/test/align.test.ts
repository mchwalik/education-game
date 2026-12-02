import { describe, expect, it } from 'vitest';
import { alignTokens, core, defaultTokens, joinPhonemes } from '../src/align';

const g = (text: string, phonemes = 'x', whitespace = ' ') => ({ text, phonemes, whitespace });

describe('core', () => {
  it('usuwa interpunkcję i apostrofy, zostawia litery/cyfry', () => {
    expect(core('Hollow,')).toBe('hollow');
    expect(core("don't")).toBe('dont');
    expect(core('“Marilla!”')).toBe('marilla');
    expect(core('--')).toBe('');
  });
});

describe('defaultTokens', () => {
  it('dzieli po białych znakach', () => {
    expect(defaultTokens('She  was\nthere.')).toEqual(['She', 'was', 'there.']);
  });
});

describe('alignTokens', () => {
  it('dopasowuje 1:1 i pomija interpunkcję G2P', () => {
    const spans = alignTokens(['She', 'ran.'], [g('She'), g('ran'), g('.', '.', '')]);
    expect(spans).toEqual([
      { tokenIndex: 0, from: 0, to: 1 },
      { tokenIndex: 1, from: 1, to: 2 },
    ]);
  });

  it('łączy kilka tokenów G2P w jedno słowo (kontrakcja, myślnik)', () => {
    const spans = alignTokens(
      ["don't", 'well-conducted'],
      [g('do'), g("n't"), g('well'), g('-'), g('conducted')],
    );
    expect(spans[0]).toEqual({ tokenIndex: 0, from: 0, to: 2 });
    expect(spans[1]).toEqual({ tokenIndex: 1, from: 2, to: 5 });
  });

  it('token złożony wyłącznie z interpunkcji nie ma zakresu', () => {
    const spans = alignTokens(['a', '--', 'meek'], [g('a'), g('--'), g('meek')]);
    expect(spans[1]).toBeNull();
    expect(spans[2]).toEqual({ tokenIndex: 2, from: 2, to: 3 });
  });

  it('resynchronizuje po nadmiarowym tokenie G2P', () => {
    const spans = alignTokens(['one', 'two'], [g('one'), g('EXTRA'), g('two')]);
    expect(spans[0]).toEqual({ tokenIndex: 0, from: 0, to: 1 });
    expect(spans[1]).toEqual({ tokenIndex: 1, from: 2, to: 3 });
  });

  it('niedopasowane słowo daje null i nie psuje następnych', () => {
    const spans = alignTokens(['one', 'zzz', 'two'], [g('one'), g('two')]);
    expect(spans[1]).toBeNull();
    expect(spans[2]).toEqual({ tokenIndex: 2, from: 1, to: 2 });
  });
});

describe('joinPhonemes', () => {
  it('skleja fonemy ze spacjami wg whitespace i zwraca zakresy znakowe', () => {
    const r = joinPhonemes([g('a', 'ab'), g('b', 'cd', ''), g('.', '.', '')]);
    expect(r.text).toBe('ab cd.');
    expect(r.ranges).toEqual([
      [0, 2],
      [3, 5],
      [5, 6],
    ]);
  });
});
