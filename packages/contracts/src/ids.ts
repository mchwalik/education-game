/**
 * Identyfikatory i ich konstruktory/parsery. Jedyne miejsce, w którym buduje się klucze haseł.
 *
 *  book_id     = `gutenberg:45`
 *  sentence_id = `g45:c04:s0072`   (lektura + rozdział + numer zdania W ROZDZIALE; 1-based)
 *  lemma_key   = `en:<lemat>`                słowo (D1: sam lemat, BEZ części mowy)
 *                `en:phrase:<klucz frazy>`   fraza
 *                `en:<czasownik>+<cząstka>`  czasownik frazowy (np. `en:grow+up`)
 *  item_id     = `<lemma_key>#<epoka>`       epoka ≥ 1
 */
import {
  BOOK_ID_PATTERN,
  ITEM_ID_PATTERN,
  LEMMA_KEY_PATTERN,
  LEMMA_POS_VALUES,
  SENTENCE_ID_PATTERN,
  UUID_V7_PATTERN,
} from './common.ts';

export type LemmaPosValue = (typeof LEMMA_POS_VALUES)[number];
export type EntryKind = 'word' | 'phrase' | 'pair';

const BOOK_ID_RE = new RegExp(BOOK_ID_PATTERN);
const SENTENCE_ID_RE = new RegExp(SENTENCE_ID_PATTERN);
const LEMMA_KEY_RE = new RegExp(LEMMA_KEY_PATTERN);
const ITEM_ID_RE = new RegExp(ITEM_ID_PATTERN);
const UUID_V7_RE = new RegExp(UUID_V7_PATTERN);

export const isBookId = (s: unknown): s is string => typeof s === 'string' && BOOK_ID_RE.test(s);
export const isSentenceId = (s: unknown): s is string =>
  typeof s === 'string' && SENTENCE_ID_RE.test(s);
export const isLemmaKey = (s: unknown): s is string =>
  typeof s === 'string' && LEMMA_KEY_RE.test(s);
export const isItemId = (s: unknown): s is string => typeof s === 'string' && ITEM_ID_RE.test(s);
export const isEventId = (s: unknown): s is string => typeof s === 'string' && UUID_V7_RE.test(s);

const pad = (n: number, width: number) => String(n).padStart(width, '0');

export function bookId(gutenbergId: number): string {
  if (!Number.isInteger(gutenbergId) || gutenbergId < 1) throw new RangeError('gutenbergId < 1');
  return `gutenberg:${gutenbergId}`;
}

/** `makeSentenceId(45, 4, 72)` → `g45:c04:s0072`. Numery zaczynają się od 1. */
export function makeSentenceId(gutenbergId: number, chapter: number, sentence: number): string {
  for (const n of [gutenbergId, chapter, sentence]) {
    if (!Number.isInteger(n) || n < 1) throw new RangeError('numery muszą być całkowite i ≥ 1');
  }
  return `g${gutenbergId}:c${pad(chapter, 2)}:s${pad(sentence, 4)}`;
}

export interface ParsedSentenceId {
  gutenbergId: number;
  chapter: number;
  sentence: number;
  bookId: string;
}

export function parseSentenceId(id: string): ParsedSentenceId | null {
  if (!isSentenceId(id)) return null;
  const m = /^g([0-9]+):c([0-9]+):s([0-9]+)$/.exec(id);
  if (!m) return null;
  const gutenbergId = Number(m[1]);
  return {
    gutenbergId,
    chapter: Number(m[2]),
    sentence: Number(m[3]),
    bookId: bookId(gutenbergId),
  };
}

/** Normalizacja lematu w kluczu: NFC, małe litery, apostrofy typograficzne → `'`, spacje zwinięte. */
export function normalizeLemma(lemma: string): string {
  return lemma.normalize('NFC').toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();
}

/**
 * Klucz hasła zależny od rodzaju wpisu (D1): słowo → `en:<lemat>`, fraza → `en:phrase:<klucz>`,
 * czasownik frazowy → `en:<czasownik>+<cząstka>` (lemat „grow up” → `en:grow+up`).
 * Lemat jest normalizowany (`normalizeLemma`). Rzuca `RangeError`, gdy wynik nie jest poprawnym kluczem
 * (np. słowo ze spacją — to powinna być fraza; para z jednego wyrazu).
 */
export function lemmaKey(kind: EntryKind, lemma: string): string {
  const l = normalizeLemma(lemma);
  let key: string;
  if (kind === 'phrase') key = `en:phrase:${l}`;
  else if (kind === 'pair') {
    const parts = l.split(' ');
    if (parts.length < 2) throw new RangeError('czasownik frazowy wymaga czasownika i cząstki');
    key = `en:${parts.join('+')}`;
  } else key = `en:${l}`;
  if (!isLemmaKey(key)) throw new RangeError(`niepoprawny klucz hasła: ${JSON.stringify(key)}`);
  return key;
}

export function itemId(key: string, epoch: number): string {
  if (!isLemmaKey(key)) throw new RangeError('niepoprawny lemma_key');
  if (!Number.isInteger(epoch) || epoch < 1) throw new RangeError('epoka musi być całkowita i ≥ 1');
  return `${key}#${epoch}`;
}

export interface ParsedItemId {
  lemmaKey: string;
  /** Lemat w postaci znormalizowanej (para: czasownik i cząstka rozdzielone spacją). */
  lemma: string;
  epoch: number;
  kind: EntryKind;
}

export function parseLemmaKey(key: string): Omit<ParsedItemId, 'epoch'> | null {
  if (!isLemmaKey(key)) return null;
  const body = key.slice('en:'.length);
  if (body.startsWith('phrase:')) {
    return { lemmaKey: key, lemma: body.slice('phrase:'.length), kind: 'phrase' };
  }
  if (body.includes('+')) return { lemmaKey: key, lemma: body.split('+').join(' '), kind: 'pair' };
  return { lemmaKey: key, lemma: body, kind: 'word' };
}

export function parseItemId(id: string): ParsedItemId | null {
  if (!isItemId(id)) return null;
  const hash = id.lastIndexOf('#');
  const parsed = parseLemmaKey(id.slice(0, hash));
  if (!parsed) return null;
  return { ...parsed, epoch: Number(id.slice(hash + 1)) };
}

/** Czy `item_id` odpowiada podanemu lematowi (do kontroli spójności `rating.target_lemma` ↔ `item_id`). */
export function itemIdMatchesLemma(id: string, lemma: string): boolean {
  const p = parseItemId(id);
  return p !== null && p.lemma === normalizeLemma(lemma);
}

/**
 * UUID v7 (RFC 9562): 48 bitów czasu w ms, wersja 7, wariant 10, reszta losowa.
 * `now` i `random` są wstrzykiwalne, żeby testy były deterministyczne.
 */
export function uuidv7(
  now: number = Date.now(),
  random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b),
): string {
  if (!Number.isInteger(now) || now < 0 || now >= 2 ** 48)
    throw new RangeError('now poza 48 bitami');
  const b = random(new Uint8Array(16));
  let t = now;
  for (let i = 5; i >= 0; i--) {
    b[i] = t % 256;
    t = Math.floor(t / 256);
  }
  b[6] = ((b[6] as number) & 0x0f) | 0x70;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
