/**
 * Generuje fixtures: poprawne pliki `fixtures/valid/*.json`, „celowo zepsute” przypadki jako
 * poprawki JSON Patch w `fixtures/manifest.json` (czytelne: widać, CO jest zepsute).
 *   node scripts/build-fixtures.ts           # zapisuje
 *   node scripts/build-fixtures.ts --check   # sprawdza zgodność z dyskiem
 */
import { join } from 'node:path';
import { SCHEMA_NAMES, type SchemaName } from '../src/schemas.ts';
import { PKG_DIR, finish, formatJson, writeOrCheck, type Output } from './lib.ts';
import {
  buildChapterFixture,
  buildEventFixtures,
  buildManifestFixture,
  buildMiscFixtures,
} from './fixtures-data.ts';
import type { PatchOp } from './patch.ts';
import { loadGames } from './mockup.ts';
import { CROSSWORD_FALLBACK_VERSION } from '../src/crossword.ts';

const check = process.argv.includes('--check');
const dir = join(PKG_DIR, 'fixtures');

interface ValidEntry {
  schema: SchemaName;
  file: string;
  integrity_codes?: string[];
}
interface InvalidEntry {
  id: string;
  schema: SchemaName;
  base: string;
  patch: PatchOp[];
  schema_valid: boolean;
  /** Oczekiwane kody reguł spójności (tylko gdy `schema_valid`; dotyczy `book` i `audio-meta`). */
  integrity_codes?: string[];
}

const valid: ValidEntry[] = [];
const files: { rel: string; data: unknown }[] = [];
const add = (schema: SchemaName, name: string, data: unknown, integrity = false) => {
  const rel = `valid/${schema}.${name}.json`;
  files.push({ rel, data });
  valid.push({ schema, file: rel, ...(integrity ? { integrity_codes: [] } : {}) });
  return rel;
};

const CH = add('chapter-package', 'anne-ch01', buildChapterFixture(), true);
const MAN = add('book-manifest', 'anne-importing', buildManifestFixture(), true);
// Tryb batchy (KONTRAKT-BATCHE): pola opcjonalne manifestu; reguły batchy sprawdza check_batch_manifest (Python).
const MANB = add(
  'book-manifest',
  'batches',
  {
    ...buildManifestFixture(),
    batching: { target_sentences: 250, first_sentences: 60 },
    batches: [
      {
        n: 1,
        first_sid: 'g45:c01:s0001',
        last_sid: 'g45:c01:s0060',
        sentences: 60,
        chapters: [1],
        status: 'ready',
      },
      {
        n: 2,
        first_sid: 'g45:c01:s0061',
        last_sid: 'g45:c02:s0120',
        sentences: 250,
        chapters: [1, 2],
        status: 'processing',
      },
      {
        n: 3,
        first_sid: 'g45:c02:s0121',
        last_sid: 'g45:c03:s0200',
        sentences: 270,
        chapters: [2, 3],
        status: 'pending',
      },
    ],
    batches_total: 3,
    batches_ready: 1,
    progress_pct: 10.3,
  },
  true,
);
const events = buildEventFixtures();
const EV = (t: string) => `valid/event.${t}.json`;
for (const [type, ev] of Object.entries(events)) {
  add('event', type, ev);
  add(`event-payload.${type}` as SchemaName, 'sample', (ev as { payload: unknown }).payload);
}
for (const [key, data] of Object.entries(buildMiscFixtures())) {
  const schema = SCHEMA_NAMES.filter((n) => key === n || key.startsWith(`${n}.`)).sort(
    (a, b) => b.length - a.length,
  )[0];
  if (!schema) throw new Error(`brak schematu dla fixture ${key}`);
  const variant = key === schema ? 'sample' : key.slice(schema.length + 1);
  add(schema, variant, data, schema === 'audio-meta');
}

const r = (path: string, value: unknown): PatchOp => ({ op: 'replace', path, value });
const rm = (path: string): PatchOp => ({ op: 'remove', path });
const ad = (path: string, value: unknown): PatchOp => ({ op: 'add', path, value });

const invalid: InvalidEntry[] = [];
const bad = (id: string, schema: SchemaName, base: string, patch: PatchOp[]) =>
  invalid.push({ id, schema, base, patch, schema_valid: false });
const lax = (id: string, schema: SchemaName, base: string, patch: PatchOp[], codes: string[]) =>
  invalid.push({ id, schema, base, patch, schema_valid: true, integrity_codes: codes });

// ---- book: łamie schemat ----
bad('chapter-package.missing-schema-version', 'chapter-package', CH, [rm('/schema_version')]);
bad('chapter-package.unsupported-major', 'chapter-package', CH, [r('/schema_version', '3.0')]);
bad('chapter-package.old-monolith-major-1', 'chapter-package', CH, [r('/schema_version', '1.0')]);
bad('chapter-package.extra-field-in-token', 'chapter-package', CH, [
  ad('/sentences/0/tokens/0/color', 'red'),
]);
bad('chapter-package.mockup-upos-tresciowy', 'chapter-package', CH, [
  r('/sentences/0/tokens/3/upos', 'treściowy'),
]);
bad('chapter-package.mockup-prt-as-array', 'chapter-package', CH, [
  r('/sentences/0/tokens/141/prt', [141, 142, 'ferret out', 'wywęszyć']),
]);
bad('chapter-package.old-sentence-id', 'chapter-package', CH, [
  r('/sentences/0/sentence_id', 'c1s01'),
]);
bad('chapter-package.empty-separator', 'chapter-package', CH, [r('/sentences/0/tokens/1/sep', '')]);
bad('chapter-package.short-text-hash', 'chapter-package', CH, [r('/text_hash', 'abc')]);
bad('chapter-package.gap-single-option', 'chapter-package', CH, [
  r('/games/gap/0/opts', [{ w: 'housewife', src: 'current_chapter' }]),
]);
bad('chapter-package.definition-two-distractors', 'chapter-package', CH, [
  rm('/games/definition/0/dist/2'),
]);
bad('chapter-package.distractor-source-mockup-value', 'chapter-package', CH, [
  r('/games/definition/0/dist/0/src', 'bieżący rozdział'),
]);
// ---- book: schemat OK, łamie spójność ----
lax(
  'chapter-package.text-mismatch',
  'chapter-package',
  CH,
  [r('/sentences/1/text', 'Different text.')],
  ['text_mismatch'],
);
lax(
  'chapter-package.duplicate-sentence-id',
  'chapter-package',
  CH,
  [r('/sentences/1/sentence_id', 'g45:c01:s0001')],
  ['sentence_id_duplicate', 'sentence_order', 'phrase_index', 'phrase_occurrence'],
);
lax(
  'chapter-package.chapter-count-mismatch',
  'chapter-package',
  CH,
  [r('/chapter/sentence_count', 4)],
  ['chapter_count_mismatch'],
);
lax(
  'chapter-package.phrase-index-out-of-range',
  'chapter-package',
  CH,
  [r('/sentences/0/tokens/20/ph', 99)],
  ['phrase_index', 'phrase_occurrence'],
);
lax(
  'chapter-package.prt-halves-differ',
  'chapter-package',
  CH,
  [r('/sentences/0/tokens/141/prt/gl', 'inne')],
  ['prt_invalid'],
);
lax(
  'chapter-package.gap-answer-not-in-options',
  'chapter-package',
  CH,
  [r('/games/gap/0/opts/0/w', 'housewives')],
  ['gap_options'],
);
lax(
  'chapter-package.gap-wrong-token-index',
  'chapter-package',
  CH,
  [r('/games/gap/0/token_index', 0)],
  ['game_token_mismatch'],
);
lax(
  'chapter-package.definition-leak-but-validated',
  'chapter-package',
  CH,
  [
    r('/games/definition/0/leak', {
      type: 'exact',
      word: 'brook',
      by: 'porównanie form powierzchniowych',
    }),
  ],
  ['definition_flag'],
);
lax(
  'chapter-package.substitution-bad-but-validated',
  'chapter-package',
  CH,
  [r('/games/substitution/0/bad', true)],
  ['substitution_flag'],
);
lax(
  'chapter-package.scramble-unknown-sentence',
  'chapter-package',
  CH,
  [r('/games/scramble/0/sentence_id', 'g45:c01:s0099')],
  ['game_sentence_unknown'],
);
lax(
  'chapter-package.lexicon-key-not-normalized',
  'chapter-package',
  CH,
  [ad('/lexicon/Brook', { gl: 'strumień', pos: 'noun', forms: ['brook'] })],
  ['lexicon_key'],
);
lax(
  'chapter-package.sentence-from-other-chapter',
  'chapter-package',
  CH,
  [r('/sentences/2/chapter', 2)],
  ['sentence_id_mismatch', 'chapter_mismatch'],
);
lax(
  'chapter-package.paragraph-decreases',
  'chapter-package',
  CH,
  [r('/sentences/2/para', 0)],
  ['para_order'],
);
lax(
  'chapter-package.definition-distractor-equals-lemma',
  'chapter-package',
  CH,
  [r('/games/definition/0/dist/0/w', 'brook')],
  ['definition_dist'],
);
// ---- book-manifest ----
bad('book-manifest.missing-schema-version', 'book-manifest', MAN, [rm('/schema_version')]);
bad('book-manifest.old-monolith-major-1', 'book-manifest', MAN, [r('/schema_version', '1.0')]);
bad('book-manifest.no-chapters', 'book-manifest', MAN, [r('/chapters', [])]);
bad('book-manifest.unknown-chapter-status', 'book-manifest', MAN, [
  r('/chapters/0/status', 'uploaded'),
]);
bad('book-manifest.short-package-sha', 'book-manifest', MAN, [
  r('/chapters/0/package/sha256', 'abc'),
]);
bad('book-manifest.chapters-inside-book', 'book-manifest', MAN, [ad('/book/chapters', [])]);
bad('book-manifest.unknown-batch-status', 'book-manifest', MANB, [r('/batches/0/status', 'done')]);
bad('book-manifest.extra-field-in-batch', 'book-manifest', MANB, [ad('/batches/0/sha256', 'x')]);
bad('book-manifest.progress-over-100', 'book-manifest', MANB, [r('/progress_pct', 101)]);
bad('book-manifest.batch-bad-sentence-id', 'book-manifest', MANB, [
  r('/batches/0/first_sid', 'c1s1'),
]);
lax(
  'book-manifest.chapter-numbers-repeat',
  'book-manifest',
  MAN,
  [r('/chapters/2/n', 2)],
  ['chapter_numbering'],
);
lax(
  'book-manifest.source-id-differs',
  'book-manifest',
  MAN,
  [r('/book/source/id', 46)],
  ['book_id_source'],
);
lax(
  'book-manifest.ready-without-package',
  'book-manifest',
  MAN,
  [r('/chapters/0/package', null)],
  ['manifest_chapter_state'],
);
lax(
  'book-manifest.pending-with-sentence-count',
  'book-manifest',
  MAN,
  [r('/chapters/1/sentence_count', 12)],
  ['manifest_chapter_state'],
);

// ---- zdarzenia ----
bad('event.unknown-type', 'event', EV('word_saved'), [r('/type', 'word_deleted')]);
bad('event.item-id-without-epoch', 'event', EV('word_saved'), [r('/payload/item_id', 'en:brook')]);
bad('event.event-id-is-uuid-v4', 'event', EV('word_saved'), [
  r('/event_id', 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'),
]);
bad('event.ts-offset-not-utc', 'event', EV('word_saved'), [
  r('/ts', '2026-12-02T10:00:01.000+02:00'),
]);
bad('event.ts-without-milliseconds', 'event', EV('word_saved'), [r('/ts', '2026-12-02T08:00:01Z')]);
bad('event.item-id-with-pos-suffix', 'event', EV('word_saved'), [
  r('/payload/item_id', 'en:brook:noun#1'),
]);
bad('event.rating-without-outcome', 'event', EV('rating'), [rm('/payload/outcome')]);
bad('event.rating-outcome-unknown', 'event', EV('rating'), [r('/payload/outcome', 'skipped')]);
bad('event.rating-without-target-lemma', 'event', EV('rating'), [rm('/payload/target_lemma')]);
bad('event.rating-legacy-solved', 'event', EV('rating'), [ad('/payload/solved', true)]);
bad('event.ts-without-zone', 'event', EV('word_saved'), [r('/ts', '2026-12-02T08:00:01')]);
bad('event.unknown-payload-field', 'event', EV('word_saved'), [ad('/payload/extra', 1)]);
bad('event.source-mockup-value', 'event', EV('word_saved'), [r('/payload/source', 'czytanie')]);
bad('event.reading-position-without-book-id', 'event', EV('reading_position'), [rm('/book_id')]);
bad('event.rating-grade-easy', 'event', EV('rating'), [r('/payload/grade', 'Easy')]);
bad('event.rating-game-7', 'event', EV('rating'), [r('/payload/game', 7)]);
bad('event.rating-without-task-id', 'event', EV('rating'), [rm('/payload/task_id')]);
bad('event.payload-of-other-type', 'event', EV('rating'), [
  r('/payload', { item_id: 'en:brook#1' }),
]);
bad(
  'event-payload.word-saved-without-gloss',
  'event-payload.word_saved',
  'valid/event-payload.word_saved.sample.json',
  [rm('/gloss')],
);
bad(
  'event-payload.import-error-unknown-stage',
  'event-payload.import_error',
  'valid/event-payload.import_error.sample.json',
  [ad('/stage', 'translate')],
);
bad('event.removed-type-answer-accepted', 'event', EV('word_saved'), [
  r('/type', 'answer_accepted'),
]);
bad(
  'event.import-done-without-package-sha256',
  'event-payload.import_done',
  'valid/event-payload.import_done.sample.json',
  [rm('/package_sha256')],
);
bad(
  'event-envelope.removed-type-answer-removed',
  'event-envelope',
  'valid/event-envelope.sample.json',
  [r('/type', 'answer_removed')],
);
bad('event-envelope.payload-is-array', 'event-envelope', 'valid/event-envelope.sample.json', [
  r('/payload', []),
]);
bad('event-envelope.unknown-field', 'event-envelope', 'valid/event-envelope.sample.json', [
  ad('/seq', 1),
]);

// ---- pozostałe ----
const F = (s: string, n: string) => `valid/${s}.${n}.json`;
bad('collection-entry.state-mockup-value', 'collection-entry', F('collection-entry', 'word'), [
  r('/state', 'swieze'),
]);
bad('collection-entry.epoch-zero', 'collection-entry', F('collection-entry', 'word'), [
  r('/epoch', 0),
]);
bad('import-job.status-finished', 'import-job', F('import-job', 'running'), [
  r('/status', 'finished'),
]);
bad('audio-meta.confidence-above-one', 'audio-meta', F('audio-meta', 'sentence'), [
  r('/words/0/confidence', 1.5),
]);
lax(
  'audio-meta.timings-overlap',
  'audio-meta',
  F('audio-meta', 'sentence'),
  [r('/words/1/start', 0.1)],
  ['timing_order'],
);
lax(
  'audio-meta.word-ends-after-duration',
  'audio-meta',
  F('audio-meta', 'sentence'),
  [r('/duration_sec', 0.5)],
  ['timing_order'],
);
bad('audio-meta.alignment-unknown', 'audio-meta', F('audio-meta', 'sentence'), [
  r('/words/0/alignment', 'guess'),
]);
bad('audio-meta.text-hash-plain-hex', 'audio-meta', F('audio-meta', 'sentence'), [
  r('/text_hash', 'abc123'),
]);
bad('audio-meta.legacy-ms-fields', 'audio-meta', F('audio-meta', 'sentence'), [
  ad('/words/0/start_ms', 0),
]);
bad(
  'api.post-events.request.empty',
  'api.post-events.request',
  F('api.post-events.request', 'sample'),
  [r('/events', [])],
);
bad(
  'api.post-events.request.invalid-event-inside',
  'api.post-events.request',
  F('api.post-events.request', 'sample'),
  [r('/events/0/type', 'bogus')],
);
bad(
  'api.get-events.response.without-next-cursor',
  'api.get-events.response',
  F('api.get-events.response', 'sample'),
  [rm('/next_cursor')],
);
bad(
  'api.get-events.response.event-without-seq',
  'api.get-events.response',
  F('api.get-events.response', 'sample'),
  [rm('/events/0/seq')],
);
bad(
  'api.post-events.response.without-server-cursor',
  'api.post-events.response',
  F('api.post-events.response', 'sample'),
  [rm('/server_cursor')],
);
bad('api.error.nested-old-shape', 'api.error', F('api.error', 'sample'), [
  r('/error', { code: 'unprocessable', message: 'x' }),
]);
bad('api.error.code-not-snake-case', 'api.error', F('api.error', 'sample'), [
  r('/error', 'Validation Failed'),
]);
bad(
  'api.post-books.request.not-gutenberg',
  'api.post-books.request',
  F('api.post-books.request', 'sample'),
  [r('/book_id', 'isbn:123')],
);
bad(
  'api.post-books.request.old-force-field',
  'api.post-books.request',
  F('api.post-books.request', 'sample'),
  [ad('/force', true)],
);
bad(
  'api.post-book-status.request.chapter-ready-removed',
  'api.post-book-status.request',
  F('api.post-book-status.request', 'sample'),
  [r('/state', 'chapter_ready')],
);
bad(
  'api.post-books.response.old-job-id-shape',
  'api.post-books.response',
  F('api.post-books.response', 'sample'),
  [rm('/job'), ad('/job_id', '0b3f4a52-6c1e-4f0a-9d63-7a1f2f9c0e11')],
);
bad(
  'api.get-book.response.without-chapters',
  'api.get-book.response',
  F('api.get-book.response', 'sample'),
  [rm('/chapters')],
);
bad(
  'api.post-book-status.request.unknown-state',
  'api.post-book-status.request',
  F('api.post-book-status.request', 'sample'),
  [r('/state', 'done')],
);
bad(
  'api.put-manifest.response.status-draft',
  'api.put-manifest.response',
  F('api.put-manifest.response', 'sample'),
  [r('/status', 'draft')],
);
bad(
  'api.put-chapter.response.status-ready',
  'api.put-chapter.response',
  F('api.put-chapter.response', 'sample'),
  [r('/status', 'ready')],
);

const outputs: Output[] = [];
// D4: pula zapasowa Krzyżówki przeniesiona dosłownie z mockupu (DATA.cw) — plik danych w kontraktach.
const crosswordPath = join(PKG_DIR, 'data', 'crossword-fallback.json');
outputs.push({
  path: crosswordPath,
  content: await formatJson(crosswordPath, {
    schema_version: CROSSWORD_FALLBACK_VERSION,
    source: 'docs/mockup/utrwalanie.html, DATA.cw (przeniesione dosłownie)',
    tasks: loadGames().DATA.cw,
  }),
});
for (const f of files) {
  const path = join(dir, f.rel);
  outputs.push({ path, content: await formatJson(path, f.data) });
}
const manifestPath = join(dir, 'manifest.json');
outputs.push({
  path: manifestPath,
  content: await formatJson(manifestPath, {
    $comment:
      'GENEROWANE (npm run generate). valid = poprawne pliki; invalid = poprawki JSON Patch na poprawnym pliku bazowym.',
    valid,
    invalid,
  }),
});
finish(
  writeOrCheck(outputs, check),
  `fixtures (${valid.length} poprawnych, ${invalid.length} zepsutych)`,
);
