import {
  createBart,
  createG2P,
  createTagger,
  createTokenizer,
  Lexicon,
  normalize,
} from 'misaki-js';
import type { G2PToken } from '../align';
import { fetchBytes, fetchJson } from './assets';

export type G2P = (text: string) => G2PToken[];

/** misaki-js (port Pythona misaki, bez eSpeak): tokenizer spaCy + tagger POS + leksykon + BART dla nieznanych słów. */
export async function loadMisaki(baseUrl: string, accent: 'us' | 'gb' = 'us'): Promise<G2P> {
  const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
  const [rules, model, gold, silver, manifest, weights] = await Promise.all([
    fetchJson(base + 'spacy-tokenizer.json'),
    fetchJson(base + 'tagger.json'),
    fetchJson(base + `${accent}_gold.json`),
    fetchJson(base + `${accent}_silver.json`),
    fetchJson(base + `bart-${accent}.json`),
    fetchBytes(base + `bart-${accent}.bin`),
  ]);
  const tokenize = createTokenizer(rules);
  const tag = createTagger(model);
  const g2p = createG2P({
    lexicon: new Lexicon({ gold, silver, british: accent === 'gb' }),
    fallback: createBart(manifest, new Float32Array(weights)),
  });
  return (text) => {
    const tokens = tokenize(normalize(text));
    const tags = tag(tokens.map((t) => t.text));
    const { tokens: out } = g2p(tokens.map((t, i) => ({ ...t, tag: tags[i] ?? '' })));
    return out.map((t) => ({ text: t.text, phonemes: t.phonemes ?? '', whitespace: t.whitespace }));
  };
}

const PUNCT_EDGE = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su;

/**
 * Plan awaryjny: eSpeak NG (pakiet `phonemizer`, ten sam co w kokoro-js) – fonemy PER TOKEN w izolacji,
 * bo tylko tak mamy pewne dopasowanie słowo↔fonemy. Gorsza prozodia (formy słabe „the/a”) i brak
 * rozróżniania homografów po kontekście. Zwraca tokeny 1:1 z wejściem.
 */
export async function loadEspeak(): Promise<(tokens: string[]) => Promise<G2PToken[]>> {
  const { phonemize } = await import('phonemizer');
  return async (tokens) => {
    const out: G2PToken[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      const m = PUNCT_EDGE.exec(t) ?? [t, '', t, ''];
      const inner = m[2] ?? '';
      let ph = '';
      if (inner && /[\p{L}\p{N}]/u.test(inner)) {
        ph = (await phonemize(inner, 'en-us'))
          .join(' ')
          .replace(/ʲ/g, 'j')
          .replace(/r/g, 'ɹ')
          .replace(/x/g, 'k')
          .replace(/ɬ/g, 'l')
          .trim();
      }
      out.push({
        text: t,
        phonemes: (m[1] ?? '') + ph + (m[3] ?? ''),
        whitespace: i < tokens.length - 1 ? ' ' : '',
      });
    }
    return out;
  };
}
