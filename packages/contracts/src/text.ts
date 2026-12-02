/**
 * Funkcje tekstowe przeniesione z mockupu czytanie.html bez zmiany semantyki
 * (`sentText`, `plainSentence`, `speechText`, `wordSpeech`, rozbicie tokenu na interpunkcję i rdzeń).
 *
 * Kursywa z lektury jest zapisana jako `_słowo_` — zarówno w `Sentence.text`, jak i w `Token.t`.
 */

export interface TextToken {
  t: string;
  sep: ' ' | '--';
  prt?: { a: number; b: number; key: string; gl: string } | null;
}

/** Tekst zdania dokładnie jak w lekturze (separator `--` bez spacji), z markerami kursywy. */
export function sentenceText(tokens: readonly Pick<TextToken, 't' | 'sep'>[]): string {
  return tokens.map((t, i) => (i === 0 ? '' : t.sep === '--' ? '--' : ' ') + t.t).join('');
}

/** Zdanie do pokazania poza tekstem (kolekcja): bez markerów kursywy. */
export const plainText = (text: string): string => text.replace(/_/g, '');

/** Tekst do odczytu: `--` zamienione na pauzę, żeby syntezator nie skleił „once--went”. */
export const speechText = (text: string): string => plainText(text).replace(/--/g, ' — ');

/** Pojedynczy wyraz do odczytu: forma z tekstu bez interpunkcji; dla pary — całe wyrażenie. */
export function wordSpeech(t: Pick<TextToken, 't' | 'prt'>): string {
  if (t.prt) return t.prt.key;
  return t.t.replace(/^[^A-Za-z']+|[^A-Za-z']+$/g, '');
}

/** Interpunkcja przed i po słowie stoi poza podkreśleniem; `core` to to, co klikalne. */
export function splitToken(t: string): { lead: string; core: string; trail: string } {
  const m = /^([^A-Za-z0-9_]*)(.*?)([^A-Za-z0-9_']*)$/.exec(t);
  const lead = m?.[1] ?? '';
  const core = m?.[2] || t;
  const trail = m?.[3] ?? '';
  return { lead, core, trail };
}

/** Rdzeń tokenu bez interpunkcji i bez markerów kursywy, małymi literami (do porównań w grach). */
export const coreOf = (t: string): string => splitToken(t).core.replace(/_/g, '').toLowerCase();
