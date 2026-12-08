/**
 * Dane fixtures budowane deterministycznie (bez losowości i bez zegara).
 * Paczka książki jest konwertowana z 3 pierwszych zdań mockupu czytania.html.
 */
import { createHash } from 'node:crypto';
import { CROSSWORD_FALLBACK_VERSION } from '../src/crossword.ts';
import { loadGames } from './mockup.ts';
import { itemId, lemmaKey, makeSentenceId, normalizeLemma, uuidv7 } from '../src/ids.ts';
import { plainText } from '../src/text.ts';
import { coreOf } from '../src/text.ts';
import type { BookManifest, ChapterPackage } from '../src/book.ts';
import { loadReading, type MockupToken } from './mockup.ts';

export const SENTENCES_IN_FIXTURE = 3;

const POS_TO_UPOS: Record<string, string> = {
  czasownik: 'VERB',
  rzeczownik: 'NOUN',
  przymiotnik: 'ADJ',
  przysłówek: 'ADV',
  'przysłówek pytający': 'ADV',
  'nazwa własna': 'PROPN',
  tytuł: 'PROPN',
  liczebnik: 'NUM',
  'zaimek nieokreślony': 'PRON',
  'czasownik frazowy': 'VERB',
};
const UPOS_TO_LEMMA_POS: Record<string, string> = {
  NOUN: 'noun',
  VERB: 'verb',
  ADJ: 'adj',
  ADV: 'adv',
  NUM: 'num',
  INTJ: 'intj',
  PRON: 'pron',
};

/** Mockup trzyma w `upos` mieszankę; kontrakt wymaga prawdziwego UPOS. */
export function toUpos(t: MockupToken): string {
  if (t.upos === 'treściowy') {
    const u = t.pos ? POS_TO_UPOS[t.pos] : undefined;
    if (!u) throw new Error(`brak mapowania pos → UPOS dla „${t.pos}”`);
    return u;
  }
  if (t.upos === 'PRON Prs') return 'PRON';
  if (t.upos === 'NUM-DET') return 'NUM';
  return t.upos;
}

/** Paczka rozdziału 1 z 3 pierwszych zdań mockupu (nazwa historyczna: to nadal „fixture książki”). */
export function buildChapterFixture(): ChapterPackage {
  const mock = loadReading();
  const sents = mock.sents.slice(0, SENTENCES_IN_FIXTURE);
  const sentenceIds = sents.map((s) => {
    const m = /^c(\d+)s(\d+)$/.exec(s.id);
    if (!m) throw new Error(`nieznany format id: ${s.id}`);
    return makeSentenceId(45, Number(m[1]), Number(m[2]));
  });

  // Frazy: mockup ma wpis na każde wystąpienie — scalamy po `key`.
  const phraseIndex = new Map<number, number>();
  const phrases: ChapterPackage['phrases'] = [];
  const byKey = new Map<string, number>();
  mock.phrases.forEach((p, oldIdx) => {
    if (p.si >= SENTENCES_IN_FIXTURE) return;
    let idx = byKey.get(p.key);
    if (idx === undefined) {
      idx = phrases.length;
      byKey.set(p.key, idx);
      phrases.push({ key: p.key, label: p.label, gl: p.gl, ctx: p.ctx, occurrences: [] });
    }
    phraseIndex.set(oldIdx, idx);
    const ph = phrases[idx] as ChapterPackage['phrases'][number];
    const occ: ChapterPackage['phrases'][number]['occurrences'][number] = {
      sentence_id: sentenceIds[p.si] as string,
      a: p.a,
      b: p.b,
    };
    if (p.label !== ph.label) occ.label = p.label;
    if (p.ctx !== ph.ctx) occ.ctx = p.ctx;
    ph.occurrences.push(occ);
  });

  const sentences: ChapterPackage['sentences'] = sents.map((s, si) => ({
    sentence_id: sentenceIds[si] as string,
    chapter: 1,
    para: s.p,
    text: s.raw,
    pl: s.pl,
    tokens: s.toks.map((t, ti) => {
      const out: ChapterPackage['sentences'][number]['tokens'][number] = {
        t: t.t,
        sep: t.sep as ' ' | '--',
        k: t.k,
        lem: t.lem,
        upos: toUpos(t) as ChapterPackage['sentences'][number]['tokens'][number]['upos'],
        func: t.f,
        pl: t.pl,
      };
      if (t.pn) out.pn = true;
      if (t.prt && ti === t.prt[1]) out.dep = 'prt';
      if (t.ph !== undefined) out.ph = phraseIndex.get(t.ph) as number;
      if (t.gl !== undefined) out.gl = t.gl;
      if (t.ctx !== undefined) out.ctx = t.ctx;
      if (t.pos) out.pos = t.pos;
      if (t.blk) out.blk = t.blk;
      if (t.cls) out.cls = t.cls;
      out.n = t.n;
      if (t.prt) out.prt = { a: t.prt[0], b: t.prt[1], key: t.prt[2], gl: t.prt[3] };
      if (t.po) out.po = true;
      return out;
    }),
  }));

  // Leksykon z tokenów treściowych (bez par, bez nazw własnych).
  const lex = new Map<string, { gl: string; pos: string; forms: Set<string>; allPo: boolean }>();
  for (const s of sentences) {
    for (const t of s.tokens) {
      const pos = UPOS_TO_LEMMA_POS[t.upos];
      if (t.func || t.pn || t.prt || !pos || !t.gl) continue;
      const key = normalizeLemma(t.lem);
      const e = lex.get(key) ?? { gl: t.gl, pos, forms: new Set<string>(), allPo: true };
      e.forms.add(t.k.toLowerCase());
      if (!t.po) e.allPo = false;
      lex.set(key, e);
    }
  }
  const lexicon: ChapterPackage['lexicon'] = {};
  for (const key of [...lex.keys()].sort()) {
    const e = lex.get(key) as NonNullable<ReturnType<typeof lex.get>>;
    lexicon[key] = {
      gl: e.gl,
      pos: e.pos as ChapterPackage['lexicon'][string]['pos'],
      forms: [...e.forms].sort(),
      ...(e.allPo ? { phrase_only: true } : {}),
    };
  }

  const tokenIndex = (si: number, core: string) =>
    (sentences[si] as ChapterPackage['sentences'][number]).tokens.findIndex(
      (t) => coreOf(t.t) === core,
    );

  // ---- materiały gier (autorskie, ręczne — oznaczone walidatorem `fixture-manual@1`) ----
  const s3 = sentences[2] as ChapterPackage['sentences'][number];
  const plain3 = plainText(s3.text);
  const gapIdx = tokenIndex(2, 'housewife');
  const gapTok = s3.tokens[gapIdx] as ChapterPackage['sentences'][number]['tokens'][number];
  const gapStart = plain3.toLowerCase().indexOf('housewife');
  const strongIdx = tokenIndex(2, 'strongest');

  const text = sentences.map((s) => s.text).join('\n');
  const book: ChapterPackage = {
    schema_version: '2.0',
    book_id: 'gutenberg:45',
    text_hash: createHash('sha256').update(text).digest('hex'),
    chapter: { n: 1, title: 'Mrs. Rachel Lynde Is Surprised', sentence_count: sentences.length },
    sentences,
    phrases,
    lexicon,
    games: {
      gap: [
        {
          sentence_id: s3.sentence_id,
          token_index: gapIdx,
          lemma: 'housewife',
          pos: 'noun',
          answer: 'housewife',
          gloss: gapTok.ctx ?? gapTok.gl ?? 'gospodyni',
          pre: plain3.slice(0, gapStart),
          post: plain3.slice(gapStart + 'housewife'.length),
          opts: [
            { w: 'housewife', src: 'current_chapter' },
            { w: 'hollow', src: 'current_chapter' },
            { w: 'decency', src: 'current_chapter' },
            { w: 'economic', src: 'general_list' },
          ],
          validated: true,
          validator: 'fixture-manual@1',
        },
      ],
      scramble: [{ sentence_id: s3.sentence_id, validated: true, validator: 'length-filter@1' }],
      definition: [
        {
          sentence_id: sentenceIds[0] as string,
          lemma: 'brook',
          pos: 'noun',
          def: 'A small natural stream of fresh water.',
          dist: [
            { w: 'energy', src: 'current_chapter' },
            { w: 'lane', src: 'current_chapter' },
            { w: 'bell', src: 'current_chapter' },
          ],
          gloss: 'strumień',
          leak: null,
          validated: true,
          validator: 'leak-check@1',
        },
      ],
      substitution: [
        {
          sentence_id: s3.sentence_id,
          token_index: strongIdx,
          lemma: 'strong',
          pos: 'adj',
          orig: 'strongest',
          sub: 'heaviest',
          bad: false,
          field: 'siła i ciężar: strong · heavy · sturdy · stout',
          why: '„heaviest prop” nie istnieje jako zwrot; „strongest prop” to utarte „najsilniejsza podpora”.',
          gloss: {
            orig: { lemma: 'strong', gl: 'silny, mocny' },
            sub: { lemma: 'heavy', gl: 'ciężki' },
          },
          token_gloss: { prop: 'podpora', notable: 'znakomity, wzorowy' },
          validated: true,
          validator: 'fixture-manual@1',
        },
      ],
      daily: [
        {
          id: 'd45-b001-01',
          en: 'I forgot my umbrella at home.',
          pl: 'Zostawiłem parasol w domu.',
          toks: [
            ['I', 1],
            ['forgot', 0],
            ['my', 1],
            ['umbrella', 0],
            ['at', 1],
            ['home', 0],
          ],
          target: { i: 1, form: 'forgot', lemma: 'forget', pos: 'verb', gl: 'zapomnieć' },
          gap: {
            pre: 'I',
            answer: 'forgot',
            post: 'my umbrella at home.',
            gloss: 'zapomnieć',
            opts: ['forgot', 'painted', 'swam', 'folded'],
          },
          sub: {
            orig: 'forgot',
            sub: 'painted',
            why: 'Malowanie parasola w domu nie tłumaczy, że go nie ma.',
            field: 'sztuka',
            gl_orig: 'zapomniał',
            gl_sub: 'malował',
          },
        },
      ],
    },
    provenance: {
      pipeline_version: 'fixture-from-mockup@0',
      model: { name: 'none (fixture)', version: '' },
      prompt_version: 'none',
      generated_at: '2026-12-02T00:00:00Z',
    },
  };
  return book;
}

/** Manifest spójny z `buildChapterFixture()`: rozdział 1 gotowy, 2–3 oczekują (import w toku). */
export function buildManifestFixture(): BookManifest {
  const ch = buildChapterFixture();
  const bytes = JSON.stringify(ch);
  return {
    schema_version: '2.0',
    book: {
      book_id: ch.book_id,
      title: loadReading().book,
      author: 'Lucy Maud Montgomery',
      source: {
        type: 'gutenberg',
        id: 45,
        repo: 'Anne-of-Green-Gables_45',
        file: '45.txt',
        url: 'https://raw.githubusercontent.com/GITenberg/Anne-of-Green-Gables_45/master/45.txt',
      },
      text_hash: ch.text_hash,
    },
    chapters: [
      {
        n: 1,
        title: ch.chapter.title,
        status: 'ready',
        sentence_count: ch.chapter.sentence_count,
        package: {
          sha256: createHash('sha256').update(bytes).digest('hex'),
          size: Buffer.byteLength(bytes),
          schema_version: '2.0',
        },
      },
      {
        n: 2,
        title: 'Chapter II (przykład)',
        status: 'pending',
        sentence_count: null,
        package: null,
      },
      {
        n: 3,
        title: 'Chapter III (przykład)',
        status: 'pending',
        sentence_count: null,
        package: null,
      },
    ],
    provenance: ch.provenance,
  };
}

// ---------------------------------------------------------------------------------------------
// Pozostałe fixtures
// ---------------------------------------------------------------------------------------------

const T0 = Date.UTC(2026, 11, 2, 8, 0, 0);
let counter = 0;
/** Deterministyczne UUID v7: czas rośnie o sekundę, „losowość” z licznika. */
export function fixtureUuid(): string {
  counter++;
  return uuidv7(T0 + counter * 1000, (b) => {
    for (let i = 0; i < b.length; i++) b[i] = (counter * 31 + i * 17) % 256;
    return b;
  });
}
export const resetFixtureCounter = () => {
  counter = 0;
};

const ISO = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const BOOK = 'gutenberg:45';
const SID = (n: number) => makeSentenceId(45, 1, n);

export function buildEventFixtures(): Record<string, Record<string, unknown>> {
  resetFixtureCounter();
  const brook = itemId(lemmaKey('word', 'brook'), 1);
  const common = (sec: number, device = 'dev-phone-01') => ({
    event_id: fixtureUuid(),
    ts: ISO(sec),
    device_id: device,
  });
  const job = '0b3f4a52-6c1e-4f0a-9d63-7a1f2f9c0e11';
  const e = (type: string, sec: number, payload: unknown, book = true) => ({
    ...common(sec),
    type,
    ...(book ? { book_id: BOOK } : {}),
    payload,
  });
  /** Zdarzenie wygenerowane przez Worker (`device_id: server`). */
  const server = (type: string, sec: number, payload: unknown) => ({
    ...common(sec, 'server'),
    type,
    book_id: BOOK,
    payload,
  });
  const sha256 = createHash('sha256').update('fixture').digest('hex');
  return {
    word_saved: e('word_saved', 1, {
      item_id: brook,
      kind: 'word',
      word: 'brook',
      lemma: 'brook',
      gloss: 'strumień, potok',
      gloss_ctx: 'strumień, potok',
      sentence_id: SID(1),
      sentence:
        'MRS. Rachel Lynde lived just where the Avonlea main road dipped down into a little hollow.',
      source: 'reading',
    }),
    word_removed: e('word_removed', 2, { item_id: brook }),
    removal_undone: e('removal_undone', 3, { item_id: brook, removed_event_id: fixtureUuid() }),
    rating: e('rating', 4, {
      game: 3,
      item_id: brook,
      target_lemma: 'brook',
      outcome: 'correct',
      grade: 'Good',
      task_id: fixtureUuid(),
      hint_used: false,
      translation_revealed: false,
    }),
    reading_position: e('reading_position', 5, { sentence_id: SID(2), chapter: 1, index: 1 }),
    book_added: e('book_added', 6, {
      title: 'Anne of Green Gables',
      author: 'Lucy Maud Montgomery',
    }),
    import_started: server('import_started', 7, { job_id: job }),
    import_chapter_ready: server('import_chapter_ready', 8, {
      job_id: job,
      chapter: 1,
      chapters_total: 38,
    }),
    import_done: server('import_done', 9, { job_id: job, package_sha256: sha256, size: 1024 }),
    import_error: server('import_error', 10, {
      job_id: job,
      message: 'Model nie odpowiedział w czasie.',
    }),
    hint_used: e('hint_used', 11, { game: 1, item_id: brook, hint: 'gloss_pl' }),
    translation_revealed: e('translation_revealed', 12, {
      context: 'game',
      sentence_id: SID(1),
      item_id: brook,
      game: 3,
      before_verdict: true,
    }),
  };
}

export function buildMiscFixtures(): Record<string, unknown> {
  const events = buildEventFixtures();
  const job = '0b3f4a52-6c1e-4f0a-9d63-7a1f2f9c0e11';
  const sha = createHash('sha256').update('fixture').digest('hex');
  const jobRunning = {
    job_id: job,
    book_id: BOOK,
    status: 'running',
    dispatch_http_status: 204,
    detail: null,
    created_at: ISO(0),
    updated_at: ISO(60),
    finished_at: null,
  };
  const jobDone = {
    job_id: job,
    book_id: BOOK,
    status: 'done',
    dispatch_http_status: 204,
    detail: null,
    created_at: ISO(0),
    updated_at: ISO(900),
    finished_at: ISO(900),
  };
  const jobError = {
    job_id: job,
    book_id: BOOK,
    status: 'error',
    dispatch_http_status: 204,
    detail: 'Claude API 529',
    created_at: ISO(0),
    updated_at: ISO(120),
    finished_at: ISO(120),
  };
  const entry = (extra: Record<string, unknown>) => ({
    gloss_ctx: 'strumień, potok',
    source: 'reading',
    added_at: ISO(1),
    state: 'new',
    contexts: [
      {
        book_id: BOOK,
        book_title: 'Anne of Green Gables',
        chapter: 1,
        sentence_id: SID(1),
        text: 'Lynde’s Hollow was a quiet little stream.',
      },
    ],
    accepted_answers: [],
    ...extra,
  });
  const bookReady = {
    book_id: BOOK,
    title: 'Anne of Green Gables',
    author: 'Lucy Maud Montgomery',
    status: 'ready',
    status_detail: null,
    chapters_ready: 38,
    chapters_total: 38,
    text_hash: sha,
    schema_version: '2.0',
    epoch: 1,
    manifest: { sha256: sha, size: 4096, uploaded_at: ISO(900) },
    created_at: ISO(0),
    updated_at: ISO(900),
  };
  const bookImporting = {
    book_id: 'gutenberg:1342',
    title: 'Pride and Prejudice',
    author: 'Jane Austen',
    status: 'importing',
    status_detail: null,
    chapters_ready: 3,
    chapters_total: 61,
    text_hash: null,
    schema_version: null,
    epoch: 1,
    manifest: null,
    created_at: ISO(10),
    updated_at: ISO(60),
  };
  const bookJobDone = {
    job_id: job,
    book_id: BOOK,
    status: 'done',
    dispatch_http_status: 204,
    detail: null,
    created_at: ISO(0),
    updated_at: ISO(900),
    finished_at: ISO(900),
  };
  return {
    'collection-entry.word': entry({
      item_id: 'en:brook#1',
      lemma_key: 'en:brook',
      epoch: 1,
      kind: 'word',
      pos: 'noun',
      word: 'brook',
      lemma: 'brook',
      gloss: 'strumień, potok',
    }),
    'collection-entry.phrase': entry({
      item_id: 'en:phrase:keep a sharp eye on#1',
      lemma_key: 'en:phrase:keep a sharp eye on',
      epoch: 1,
      kind: 'phrase',
      word: 'keeping a sharp eye on',
      lemma: 'keep a sharp eye on',
      gloss: 'bacznie obserwować, mieć (coś) na oku',
      gloss_ctx: 'bacznie obserwując',
      state: 'review',
    }),
    'collection-entry.pair': entry({
      item_id: 'en:grow+up#2',
      lemma_key: 'en:grow+up',
      epoch: 2,
      kind: 'pair',
      word: 'grow up',
      lemma: 'grow up',
      gloss: 'dorosnąć, wyrosnąć',
      source: 'game-5',
      state: 'mastered',
      accepted_answers: ['dorastać'],
      phrase_only: false,
    }),
    'crossword-fallback.sample': {
      schema_version: CROSSWORD_FALLBACK_VERSION,
      source: 'docs/mockup/utrwalanie.html, DATA.cw (przeniesione dosłownie)',
      tasks: [loadGames().DATA.cw[0]],
    },
    'event-payload.rating.dunno': {
      game: 3,
      item_id: 'en:brook#1',
      target_lemma: 'brook',
      outcome: 'dunno',
      grade: 'Again',
      task_id: '0b3f4a52-6c1e-4f0a-9d63-7a1f2f9c0e12',
      hint_used: true,
      translation_revealed: false,
    },
    'event-payload.rating.outside-collection': {
      game: 1,
      item_id: null,
      target_lemma: 'cottage',
      outcome: 'wrong',
      grade: 'Again',
      task_id: '0b3f4a52-6c1e-4f0a-9d63-7a1f2f9c0e13',
      hint_used: false,
      translation_revealed: true,
    },
    'event-payload.rating.scramble': {
      game: 2,
      item_id: null,
      target_lemma: null,
      outcome: 'correct',
      grade: 'Hard',
      task_id: '0b3f4a52-6c1e-4f0a-9d63-7a1f2f9c0e14',
      hint_used: false,
      translation_revealed: false,
      sentence_id: 'g45:c01:s0002',
      item_ids: ['en:brook#1', 'en:phrase:keep a sharp eye on#1'],
    },
    'import-job.running': jobRunning,
    'import-job.done': jobDone,
    'import-job.error': jobError,
    'audio-meta.sentence': {
      schema_version: '1.0',
      sentence_id: SID(3),
      text_hash: `sha256:${sha}`,
      engine_key: 'onnx-community/Kokoro-82M-v1.0-ONNX-timestamped|fp32|af_heart|1|0',
      voice: 'af_heart',
      format: { mime: 'audio/wav', sample_rate: 24000, channels: 1 },
      duration_sec: 1.5,
      words: [
        {
          token_index: 0,
          text: 'She',
          start: 0,
          end: 0.3,
          confidence: 0.98,
          alignment: 'exact',
          phoneme_count: 3,
        },
        {
          token_index: 1,
          text: 'was',
          start: 0.3,
          end: 0.55,
          confidence: 0.97,
          alignment: 'exact',
          phoneme_count: 3,
        },
        {
          token_index: 2,
          text: 'a',
          start: 0.55,
          end: 0.65,
          confidence: 0.6,
          alignment: 'isolated',
        },
      ],
      phonemes: 'ʃi wʌz ə',
      generated_at: ISO(30),
    },
    'api.error': {
      error: 'validation_failed',
      message: 'Niepoprawne zdarzenia.',
      details: [{ index: 0, field: 'type', message: 'Nieznany typ zdarzenia.' }],
    },
    'api.validation-details': [
      { index: 0, field: 'type', message: 'Nieznany typ zdarzenia.' },
      { index: 2, field: 'event_id', message: 'Wymagany UUID v7.' },
    ],
    'api.health.response': { ok: true, service: 'eg-api', time: ISO(900) },
    'event-envelope.sample': {
      event_id: (events.rating as { event_id: string }).event_id,
      type: 'rating',
      ts: ISO(4),
      device_id: 'dev-phone.01',
      book_id: null,
      payload: { item_id: 'en:cottage#1', grade: 'Good', extra_field_from_newer_client: 1 },
    },
    'api.post-events.request': {
      events: [events.word_saved, events.rating, events.reading_position],
    },
    'api.post-events.response': {
      accepted: 2,
      duplicates: 1,
      server_cursor: 1044,
      results: [
        {
          event_id: (events.word_saved as { event_id: string }).event_id,
          seq: 1043,
          duplicate: false,
        },
        { event_id: (events.rating as { event_id: string }).event_id, seq: 1020, duplicate: true },
        {
          event_id: (events.reading_position as { event_id: string }).event_id,
          seq: 1044,
          duplicate: false,
        },
      ],
    },
    'api.get-events.query': { since: '1042', limit: '200' },
    'api.get-events.response': {
      events: [
        { seq: 1043, ...(events.word_saved as object) },
        { seq: 1044, ...(events.import_chapter_ready as object) },
      ],
      next_cursor: 1044,
      has_more: false,
    },
    'api.get-books.response': { books: [bookReady, bookImporting] },
    'api.get-book.response': {
      book: { ...bookImporting, book_id: BOOK, chapters_total: 3, chapters_ready: 1 },
      jobs: [{ ...bookJobDone, status: 'running', finished_at: null }],
      chapters: [
        { n: 1, status: 'ready', sha256: sha, size: 1024, uploaded_at: ISO(30) },
        { n: 2, status: 'uploaded', sha256: sha, size: 2048, uploaded_at: ISO(60) },
        { n: 3, status: 'pending', sha256: null, size: null, uploaded_at: null },
      ],
    },
    'api.post-books.request': {
      book_id: 'gutenberg:1342',
      title: 'Pride and Prejudice',
      author: 'Jane Austen',
      reimport: false,
    },
    'api.post-books.response': {
      book: bookImporting,
      job: { ...bookJobDone, book_id: 'gutenberg:1342', status: 'dispatched', finished_at: null },
      dispatched: true,
    },
    'api.post-books.response.not-dispatched': {
      book: bookReady,
      job: null,
      dispatched: false,
      note: 'already_ready',
    },
    'api.dispatch-failed': {
      error: 'dispatch_failed',
      message: 'Nie udalo sie uruchomic importu w GitHub Actions.',
      reason: 'dispatch_not_configured',
      book: { ...bookImporting, status: 'error', status_detail: 'dispatch_not_configured' },
      job: {
        ...bookJobDone,
        book_id: 'gutenberg:1342',
        status: 'dispatch_failed',
        dispatch_http_status: null,
        detail: 'dispatch_not_configured',
      },
    },
    'api.post-book-status.request': {
      state: 'started',
      chapters_total: 38,
      title: 'Anne of Green Gables',
      author: 'Lucy Maud Montgomery',
      text_hash: sha,
      schema_version: '2.0',
    },
    'api.post-book-status.response': { book: bookImporting },
    'api.put-manifest.response': {
      book_id: BOOK,
      status: 'importing',
      sha256: sha,
      size: 4096,
      chapters_ready: 1,
      chapters_total: 3,
    },
    'api.put-chapter.response': {
      book_id: BOOK,
      chapter: 2,
      status: 'uploaded',
      sha256: sha,
      size: 2048,
    },
    'api.put-audio.response': { sentence_id: SID(3), size: 48000, sha256: sha },
  };
}
