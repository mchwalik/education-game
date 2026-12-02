import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  coreOf,
  plainText,
  sentenceText,
  speechText,
  splitToken,
  wordSpeech,
} from '../src/index.ts';
import { MOCKUP_DIR } from '../scripts/lib.ts';
import { loadReading } from '../scripts/mockup.ts';

describe('funkcje tekstowe z mockupu', () => {
  it('sentenceText składa tokeny w tekst (`--` bez spacji)', () => {
    expect(
      sentenceText([
        { t: 'once', sep: ' ' },
        { t: 'went', sep: '--' },
        { t: 'on', sep: ' ' },
      ]),
    ).toBe('once--went on');
  });
  it('plainText zdejmuje markery kursywy, speechText zamienia -- na pauzę', () => {
    expect(plainText('he _never_ visits')).toBe('he never visits');
    expect(speechText('once--went _far_')).toBe('once — went far');
  });
  it('splitToken oddziela interpunkcję od rdzenia (apostrof w środku zostaje)', () => {
    expect(splitToken('"Marilla!"')).toEqual({ lead: '"', core: 'Marilla', trail: '!"' });
    expect(splitToken("Lynde's")).toEqual({ lead: '', core: "Lynde's", trail: '' });
    expect(splitToken('_staying_,')).toEqual({ lead: '', core: '_staying_', trail: ',' });
  });
  it('coreOf: małe litery bez markerów', () => {
    expect(coreOf('_Never_,')).toBe('never');
  });
  it('wordSpeech: forma bez interpunkcji, dla pary całe wyrażenie', () => {
    expect(wordSpeech({ t: 'place;' })).toBe('place');
    expect(wordSpeech({ t: 'ferreted', prt: { a: 1, b: 2, key: 'ferret out', gl: '' } })).toBe(
      'ferret out',
    );
  });
  const d = existsSync(MOCKUP_DIR) ? describe : describe.skip;
  d('na wszystkich 31 zdaniach mockupu', () => {
    it('sentenceText(tokens) === raw', () => {
      for (const s of loadReading().sents) expect(sentenceText(s.toks as never)).toBe(s.raw);
    });
  });
});
