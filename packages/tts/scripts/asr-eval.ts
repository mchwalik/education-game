/**
 * Ocena jakości znaczników czasu słów „na ucho maszyny”: tniemy audio zdania wg znaczników (tak jak speakWord)
 * i rozpoznajemy wycinek modelem Whisper. Porównujemy z oczekiwanym słowem.
 * Użycie: npx tsx scripts/asr-eval.ts <katalog z <dtype>.json i WAV> <dtype> [model whisper]
 * Uwaga: to proxy (ASR na bardzo krótkich wycinkach bywa omylny nawet dla poprawnych wycinków), nie ocena słuchacza.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from '@huggingface/transformers';
import { wordSliceRange } from '../src/timings';

const dir = process.argv[2] ?? '/tmp/eval';
const dtype = process.argv[3] ?? 'q8';
const model = process.argv[4] ?? 'Xenova/whisper-tiny.en';
/** Tylko te zdania (domyślnie krótkie), żeby ocena mieściła się w kilku minutach na 2 rdzeniach. */
const only = (process.argv[5] ?? 'c1s03,c1s06,c1s07,c1s10').split(',');
const data = JSON.parse(fs.readFileSync(path.join(dir, `${dtype}.json`), 'utf8')) as {
  results: {
    id: string;
    text: string;
    tokens: string[];
    durationSec: number;
    words: {
      tokenIndex: number;
      text: string;
      start: number;
      end: number;
      confidence: number;
      phonemeCount: number;
    }[];
  }[];
};

function readWav(f: string): Float32Array {
  const b = fs.readFileSync(f);
  const n = (b.length - 44) / 2;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = b.readInt16LE(44 + i * 2) / 32768;
  return out;
}
function resample24to16(x: Float32Array): Float32Array {
  const n = Math.floor((x.length * 2) / 3);
  const o = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = (i * 3) / 2;
    const a = Math.floor(p);
    const f = p - a;
    o[i] = (x[a] ?? 0) * (1 - f) + (x[a + 1] ?? x[a] ?? 0) * f;
  }
  return o;
}
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const asr = (await pipeline('automatic-speech-recognition', model, { dtype: 'q8' } as never)) as (
  a: Float32Array,
) => Promise<{ text: string }>;

const out: unknown[] = [];
const sentenceWer: unknown[] = [];
for (const r of data.results.filter((x) => only.includes(x.id))) {
  const pcm = resample24to16(readWav(path.join(dir, `${dtype}_${r.id}.wav`)));
  const total = pcm.length / 16000;
  if (total <= 29) {
    const hyp = (await asr(pcm)).text;
    const ref = r.tokens.map(norm).filter(Boolean);
    const hw = hyp.split(/\s+/).map(norm).filter(Boolean);
    sentenceWer.push({
      id: r.id,
      ref: ref.length,
      hypWords: hw.length,
      hyp: hyp.trim().slice(0, 200),
      exact: ref.join(' ') === hw.join(' '),
    });
  }
  for (const w of r.words) {
    const range = wordSliceRange(r.words as never, w.tokenIndex, r.durationSec, 0.03);
    if (!range) continue;
    const a = Math.floor(range[0] * 16000);
    const b = Math.ceil(range[1] * 16000);
    const slice = pcm.slice(a, b);
    // 0,3 s ciszy po bokach: Whisper źle znosi klipy ucięte „na twardo”
    const pad = new Float32Array(Math.round(0.3 * 16000));
    const clip = new Float32Array(pad.length * 2 + slice.length);
    clip.set(slice, pad.length);
    const hyp = (await asr(clip)).text;
    const want = norm(w.text);
    const got = hyp.split(/\s+/).map(norm).filter(Boolean);
    out.push({
      sentence: r.id,
      i: w.tokenIndex,
      word: w.text,
      ms: Math.round((range[1] - range[0]) * 1000),
      ph: w.phonemeCount,
      conf: w.confidence,
      hyp: hyp.trim(),
      match: got.includes(want) || got.join('') === want,
    });
  }
  console.error(r.id, 'ok');
  fs.writeFileSync(
    path.join(dir, `${dtype}.asr.json`),
    JSON.stringify({ model, partial: true, sentenceWer, words: out }, null, 1),
  );
}
fs.writeFileSync(
  path.join(dir, `${dtype}.asr.json`),
  JSON.stringify({ model, sentenceWer, words: out }, null, 1),
);
