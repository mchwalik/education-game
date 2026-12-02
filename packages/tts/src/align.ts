/** Dopasowanie tokenów z paczki książki (`tokens[].t`) do tokenów G2P (misaki-js / spaCy). */

export interface G2PToken {
  text: string;
  phonemes: string;
  whitespace: string;
}

export interface WordSpan {
  tokenIndex: number;
  /** zakres tokenów G2P [from, to) */
  from: number;
  to: number;
}

/** Rdzeń alfanumeryczny (małe litery) – porównujemy bez interpunkcji i apostrofów. */
export function core(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** Domyślny podział na tokeny, gdy paczka ich nie dostarcza: białe znaki (jak w mockupie). */
export function defaultTokens(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

/**
 * Zachłannie dopasowuje każdy token wejściowy do ciągłego zakresu tokenów G2P, których
 * połączone rdzenie dają rdzeń tokenu ("don't" = "do"+"n't", "well-conducted" = "well"+"-"+"conducted").
 * Tokeny bez liter/cyfr (sama interpunkcja) nie są wymawiane -> null.
 * Przy niezgodności przeskakuje do 3 tokenów G2P (resynchronizacja); jeśli się nie da -> null.
 */
export function alignTokens(input: string[], g2p: G2PToken[]): (WordSpan | null)[] {
  const gc = g2p.map((t) => core(t.text));
  const result: (WordSpan | null)[] = [];
  let j = 0;
  for (let i = 0; i < input.length; i++) {
    const c = core(input[i] ?? '');
    if (!c) {
      result.push(null);
      continue;
    }
    let found: WordSpan | null = null;
    for (let skip = 0; skip <= 3 && !found; skip++) {
      let k = j + skip;
      while (k < g2p.length && !gc[k]) k++; // pomiń interpunkcję G2P
      if (k >= g2p.length) break;
      let acc = '';
      const from = k;
      while (k < g2p.length) {
        const part = gc[k] ?? '';
        if (part) {
          acc += part;
          if (acc === c) {
            found = { tokenIndex: i, from, to: k + 1 };
            break;
          }
          if (!c.startsWith(acc)) break;
        }
        k++;
      }
    }
    if (found) {
      result.push(found);
      j = found.to;
    } else {
      result.push(null);
    }
  }
  return result;
}

/** Fonemy jak z misaki: tokeny + spacja wg `whitespace`. Zwraca też zakresy znakowe tokenów. */
export function joinPhonemes(tokens: G2PToken[]): { text: string; ranges: [number, number][] } {
  let out = '';
  const ranges: [number, number][] = [];
  for (const t of tokens) {
    const start = out.length;
    out += t.phonemes;
    ranges.push([start, out.length]);
    if (t.whitespace) out += ' ';
  }
  return { text: out, ranges };
}
