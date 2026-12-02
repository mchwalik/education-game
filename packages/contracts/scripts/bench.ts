/**
 * Pomiar kosztu walidacji SCHEMATU syntetycznej paczki rozdziału o przeciętnej wielkości rozdziału lektury #45
 * (liczby kanoniczne z BRIEF: 6 751 zdań, 38 rozdziałów → 178 zdań na rozdział). Zdania klonowane z 3. zdania
 * fixture'a (36 tokenów; średnio w mockupie jest 32 tokenów na zdanie). Mierzy TYLKO schemat (nie spójność)
 * trzema walidatorami; koszt całej książki = 38 × koszt rozdziału (walidacja per rozdział, bez O(n²)).
 *   node scripts/bench.ts
 */
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { makeSentenceId } from '../src/ids.ts';
import { toJsonSchema, validate } from '../src/index.ts';
import { buildChapterFixture } from './fixtures-data.ts';

const SENTENCES = Math.round(6751 / 38);
const base = buildChapterFixture();
const tpl = base.sentences[2]!;
const pkg = structuredClone(base);
pkg.sentences = Array.from({ length: SENTENCES }, (_, i) => ({
  ...structuredClone(tpl),
  sentence_id: makeSentenceId(45, 1, i + 1),
  chapter: 1,
}));
pkg.chapter.sentence_count = SENTENCES;
const tokens = pkg.sentences.reduce((a: number, s) => a + s.tokens.length, 0);
const json = JSON.stringify(pkg);

const time = (f: () => unknown, runs = 5) => {
  f();
  const ts: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    f();
    ts.push(performance.now() - t0);
  }
  return Math.round(ts.sort((a, b) => a - b)[Math.floor(runs / 2)]!);
};

console.log(
  `paczka rozdziału (syntetyczna): ${SENTENCES} zdań, ${tokens} tokenów, ${(json.length / 1e6).toFixed(2)} MB JSON`,
);
console.log(
  `TypeBox Value.Check (bez eval): mediana ${time(() => validate('chapter-package', pkg))} ms`,
);
const ajv = new Ajv2020({ strict: true });
const fn = ajv.compile(toJsonSchema('chapter-package'));
console.log(`Ajv (z kompilacją wcześniej):   mediana ${time(() => fn(pkg))} ms`);

const dir = mkdtempSync(join(tmpdir(), 'eg-bench-'));
const file = join(dir, 'pkg.json');
writeFileSync(file, json);
const py = spawnSync(
  'python3',
  [
    '-I',
    '-c',
    `import json,sys,time\nsys.path.insert(0, ${JSON.stringify(join(import.meta.dirname, '..', 'python'))})\n` +
      `import eg_contracts as c\nd=json.load(open(${JSON.stringify(file)}))\nv=c._validator('chapter-package')\nv.is_valid(d)\n` +
      `t=[]\nfor _ in range(3):\n  s=time.perf_counter(); v.is_valid(d); t.append((time.perf_counter()-s)*1000)\n` +
      `t.sort(); print('Python jsonschema:               mediana', round(t[1]), 'ms')`,
  ],
  { encoding: 'utf8' },
);
console.log((py.stdout || py.stderr).trim());
