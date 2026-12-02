declare module 'misaki-js' {
  export function createTokenizer(
    rules: unknown,
  ): (text: string) => { text: string; whitespace: string }[];
  export function createTagger(model: unknown): (words: string[]) => string[];
  export function createBart(manifest: unknown, weights: Float32Array): (word: string) => string;
  export class Lexicon {
    constructor(o: { gold: unknown; silver: unknown; british?: boolean });
  }
  export function createG2P(o: {
    lexicon: Lexicon;
    fallback?: ((w: string) => string) | null;
    unk?: string;
  }): (tagged: { text: string; tag: string; whitespace: string }[]) => {
    phonemes: string;
    tokens: { text: string; phonemes?: string | null; whitespace: string; tag?: string }[];
  };
  export function normalize(text: string): string;
}
