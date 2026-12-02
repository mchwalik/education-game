import { describe, expect, it } from 'vitest';
import {
  isEventId,
  isItemId,
  isLemmaKey,
  isSentenceId,
  itemId,
  lemmaKey,
  itemIdMatchesLemma,
  makeSentenceId,
  normalizeLemma,
  parseItemId,
  parseSentenceId,
  uuidv7,
} from '../src/index.ts';

describe('sentence_id', () => {
  it('buduje i parsuje przykład z BRIEF (g45:c04:s0072)', () => {
    expect(makeSentenceId(45, 4, 72)).toBe('g45:c04:s0072');
    expect(parseSentenceId('g45:c04:s0072')).toEqual({
      gutenbergId: 45,
      chapter: 4,
      sentence: 72,
      bookId: 'gutenberg:45',
    });
  });
  it('liczby kanoniczne #45 mieszczą się w formacie (38 rozdziałów, 6751 zdań)', () => {
    expect(isSentenceId(makeSentenceId(45, 38, 6751))).toBe(true);
  });
  it('większe numery rozszerzają szerokość zamiast się obcinać', () => {
    expect(makeSentenceId(45, 120, 12345)).toBe('g45:c120:s12345');
    expect(isSentenceId('g45:c120:s12345')).toBe(true);
  });
  it('odrzuca stary format z mockupu i numery < 1', () => {
    expect(isSentenceId('c1s01')).toBe(false);
    expect(() => makeSentenceId(45, 0, 1)).toThrow();
  });
});

describe('lemma_key i item_id (D1: sam lemat, bez części mowy)', () => {
  it('słowo: en:<lemat>, epoka w item_id', () => {
    expect(lemmaKey('word', 'Brook')).toBe('en:brook');
    expect(itemId('en:brook', 1)).toBe('en:brook#1');
  });
  it('to samo słowo z czytania i z gry daje ten sam klucz (brak pos w kluczu)', () => {
    expect(lemmaKey('word', 'light')).toBe(lemmaKey('word', ' Light '));
  });
  it('fraza: en:phrase:<klucz>; czasownik frazowy: en:<czasownik>+<cząstka>', () => {
    expect(lemmaKey('phrase', 'Keep a sharp eye on')).toBe('en:phrase:keep a sharp eye on');
    expect(lemmaKey('pair', 'grow  up')).toBe('en:grow+up');
    expect(lemmaKey('pair', 'put up with')).toBe('en:put+up+with');
    expect(() => lemmaKey('word', 'grow up')).toThrow();
    expect(() => lemmaKey('pair', 'grow')).toThrow();
  });
  it('słowo „phrase” nie myli się z prefiksem frazy', () => {
    expect(lemmaKey('word', 'phrase')).toBe('en:phrase');
    expect(parseItemId('en:phrase#1')?.kind).toBe('word');
    expect(parseItemId('en:phrase:by dint of#1')?.kind).toBe('phrase');
  });
  it('normalizuje apostrofy typograficzne i białe znaki', () => {
    expect(normalizeLemma('  Ladies’  Eardrops ')).toBe("ladies' eardrops");
  });
  it('parseItemId rozbija i rozpoznaje rodzaj', () => {
    expect(parseItemId('en:grow+up#2')).toEqual({
      lemmaKey: 'en:grow+up',
      lemma: 'grow up',
      epoch: 2,
      kind: 'pair',
    });
    expect(parseItemId('en:brook#1')?.kind).toBe('word');
    expect(parseItemId('en:phrase:keep a sharp eye on#1')).toMatchObject({
      kind: 'phrase',
      lemma: 'keep a sharp eye on',
    });
  });
  it('itemIdMatchesLemma porównuje lemat znormalizowany', () => {
    expect(itemIdMatchesLemma('en:brook#1', 'Brook')).toBe(true);
    expect(itemIdMatchesLemma('en:grow+up#1', 'grow up')).toBe(true);
    expect(itemIdMatchesLemma('en:brook#1', 'creek')).toBe(false);
  });
  it('odrzuca epokę 0, brak epoki, stary format z pos, dwukropek w lemacie', () => {
    for (const bad of [
      'en:brook#0',
      'en:brook',
      'en:brook:noun#1',
      'en:a:b#1',
      'en:grow up#1',
      'en:+up#1',
      'pl:brook#1',
    ]) {
      expect(isItemId(bad), bad).toBe(false);
    }
    expect(isLemmaKey('en:brook#1')).toBe(false);
    expect(isLemmaKey('en:brook:noun')).toBe(false);
    expect(isLemmaKey('en:brook')).toBe(true);
  });
});

describe('uuidv7', () => {
  const fixedRandom = (b: Uint8Array) => b.fill(0xab);
  it('ma wersję 7, wariant 10 i koduje czas w pierwszych 48 bitach', () => {
    const id = uuidv7(1_796_000_000_000, fixedRandom);
    expect(isEventId(id)).toBe(true);
    const ms = parseInt(id.replace(/-/g, '').slice(0, 12), 16);
    expect(ms).toBe(1_796_000_000_000);
  });
  it('kolejne milisekundy dają leksykograficznie rosnące identyfikatory', () => {
    const a = uuidv7(1_796_000_000_000, fixedRandom);
    const b = uuidv7(1_796_000_000_001, fixedRandom);
    expect(a < b).toBe(true);
  });
  it('domyślne źródło losowości też daje poprawny UUID v7', () => {
    for (let i = 0; i < 50; i++) expect(isEventId(uuidv7())).toBe(true);
  });
});
