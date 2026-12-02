import { describe, expect, it } from 'vitest';
import {
  isEventId,
  isItemId,
  isLemmaKey,
  isSentenceId,
  itemId,
  lemmaKey,
  lemmaKeyFor,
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

describe('lemma_key i item_id', () => {
  it('przykłady z BRIEF', () => {
    expect(lemmaKey('Brook', 'noun')).toBe('en:brook:noun');
    expect(itemId('en:brook:noun', 1)).toBe('en:brook:noun#1');
  });
  it('fraza i para mają własne „pos”', () => {
    expect(lemmaKeyFor('phrase', 'Keep a sharp eye on')).toBe('en:keep a sharp eye on:phrase');
    expect(lemmaKeyFor('pair', 'grow  up')).toBe('en:grow up:pv');
    expect(() => lemmaKeyFor('word', 'brook')).toThrow();
  });
  it('normalizuje apostrofy typograficzne i białe znaki', () => {
    expect(normalizeLemma('  Ladies’  Eardrops ')).toBe("ladies' eardrops");
  });
  it('parseItemId rozbija i rozpoznaje rodzaj', () => {
    expect(parseItemId('en:grow up:pv#2')).toEqual({
      lemmaKey: 'en:grow up:pv',
      lemma: 'grow up',
      pos: 'pv',
      epoch: 2,
      kind: 'pair',
    });
    expect(parseItemId('en:brook:noun#1')?.kind).toBe('word');
    expect(parseItemId('en:keep a sharp eye on:phrase#1')?.kind).toBe('phrase');
  });
  it('odrzuca epokę 0, brak epoki, dwukropek w lemacie i nieznane pos', () => {
    for (const bad of [
      'en:brook:noun#0',
      'en:brook:noun',
      'en:a:b:noun#1',
      'en:brook:noun phrase#1',
      'pl:brook:noun#1',
    ]) {
      expect(isItemId(bad), bad).toBe(false);
    }
    expect(isLemmaKey('en:brook:noun#1')).toBe(false);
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
