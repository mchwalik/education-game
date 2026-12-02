/**
 * Reguły spójności, których nie da się wyrazić samym JSON Schema (zależności między polami).
 * Ta sama lista reguł (te same kody) jest zaimplementowana w Pythonie: python/eg_contracts.py —
 * pipeline MUSI przepuścić paczkę rozdziału i manifest przez `check_chapter_integrity` /
 * `check_manifest_integrity` przed uploadem; API przepuszcza manifest przez `checkManifestIntegrity`
 * (paczek rozdziałów nie parsuje, patrz README).
 */
import { TIMING_EPSILON_SEC, type AudioMeta } from './tts.ts';
import type { BookManifest, ChapterPackage } from './book.ts';
import { parseSentenceId } from './ids.ts';
import { coreOf, plainText, sentenceText } from './text.ts';
import { normalizeLemma } from './ids.ts';

export interface IntegrityIssue {
  code: string;
  path: string;
  message: string;
}

export const INTEGRITY_CODES = [
  // manifest
  'book_id_source',
  'chapter_numbering',
  'manifest_chapter_state',
  // paczka rozdziału
  'sentence_id_duplicate',
  'sentence_id_mismatch',
  'chapter_mismatch',
  'sentence_order',
  'chapter_count_mismatch',
  'para_order',
  'text_mismatch',
  'phrase_index',
  'phrase_occurrence',
  'prt_invalid',
  'lexicon_key',
  'game_sentence_unknown',
  'game_token_mismatch',
  'gap_options',
  'definition_flag',
  'definition_dist',
  'substitution_flag',
  'timing_order',
] as const;
export type IntegrityCode = (typeof INTEGRITY_CODES)[number];

/** Gutenberg id z `gutenberg:<numer>` (schemat gwarantuje kształt). */
const gutenbergIdOf = (bookId: string): number => Number(bookId.slice('gutenberg:'.length));

/** Spójność manifestu: źródło ↔ `book_id`, numeracja rozdziałów, zgodność `status` z `package`/`sentence_count`. */
export function checkManifestIntegrity(m: BookManifest): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const add = (code: IntegrityCode, path: string, message: string) =>
    issues.push({ code, path, message });

  if (m.book.book_id !== `gutenberg:${m.book.source.id}`) {
    add('book_id_source', '/book/book_id', 'book_id nie zgadza się z source.id');
  }
  m.chapters.forEach((c, i) => {
    const prev = m.chapters[i - 1];
    if (prev && c.n <= prev.n) {
      add('chapter_numbering', `/chapters/${i}/n`, 'numery rozdziałów muszą ściśle rosnąć');
    }
    const ready = c.status === 'ready';
    if (ready !== (c.package !== null) || ready !== (c.sentence_count !== null)) {
      add(
        'manifest_chapter_state',
        `/chapters/${i}`,
        ready
          ? '`ready` wymaga `package` i `sentence_count`'
          : '`pending` wymaga `package` = null i `sentence_count` = null',
      );
    }
  });
  return issues;
}

/**
 * Zgodność paczki rozdziału z manifestem (kontrola krzyżowa; pipeline robi ją przed uploadem rozdziału
 * i manifestu). Osobna lista kodów, bo dotyczy pary dokumentów, a nie jednego pliku.
 */
export const CROSS_CHECK_CODES = ['chapter_manifest_mismatch'] as const;
export function checkChapterAgainstManifest(
  m: BookManifest,
  pkg: ChapterPackage,
): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const add = (path: string, message: string) =>
    issues.push({ code: 'chapter_manifest_mismatch', path, message });
  if (pkg.book_id !== m.book.book_id) add('/book_id', 'book_id paczki ≠ book_id manifestu');
  if (pkg.text_hash !== m.book.text_hash) {
    add('/text_hash', 'text_hash paczki ≠ book.text_hash manifestu (inna edycja tekstu)');
  }
  const c = m.chapters.find((x) => x.n === pkg.chapter.n);
  if (!c) add('/chapter/n', `rozdziału ${pkg.chapter.n} nie ma w manifeście`);
  else {
    if (c.title !== pkg.chapter.title)
      add('/chapter/title', 'tytuł rozdziału ≠ tytuł w manifeście');
    if (c.sentence_count !== null && c.sentence_count !== pkg.chapter.sentence_count) {
      add('/chapter/sentence_count', 'sentence_count ≠ wartość w manifeście');
    }
  }
  return issues;
}

/** Spójność paczki jednego rozdziału (zdania, frazy, leksykon, materiały gier). */
export function checkChapterIntegrity(pkg: ChapterPackage): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  const add = (code: IntegrityCode, path: string, message: string) =>
    issues.push({ code, path, message });

  const { sentences, phrases, lexicon, games, chapter } = pkg;
  const gutenbergId = gutenbergIdOf(pkg.book_id);

  const byId = new Map<string, ChapterPackage['sentences'][number]>();
  let lastSentenceNo = 0;
  let lastPara = 0;
  sentences.forEach((s, i) => {
    const p = `/sentences/${i}`;
    if (byId.has(s.sentence_id)) add('sentence_id_duplicate', `${p}/sentence_id`, s.sentence_id);
    byId.set(s.sentence_id, s);
    const parsed = parseSentenceId(s.sentence_id);
    if (!parsed || parsed.gutenbergId !== gutenbergId || parsed.chapter !== s.chapter) {
      add(
        'sentence_id_mismatch',
        `${p}/sentence_id`,
        'numer lektury/rozdziału w id ≠ book_id/chapter',
      );
    }
    if (s.chapter !== chapter.n) {
      add(
        'chapter_mismatch',
        `${p}/chapter`,
        `zdanie z rozdziału ${s.chapter} w paczce rozdziału ${chapter.n}`,
      );
    }
    if (parsed) {
      if (parsed.sentence <= lastSentenceNo) {
        add('sentence_order', `${p}/sentence_id`, 'numery zdań muszą rosnąć');
      }
      lastSentenceNo = parsed.sentence;
    }
    if (s.para < lastPara) {
      add('para_order', `${p}/para`, 'numer akapitu nie może maleć w obrębie rozdziału');
    }
    lastPara = s.para;

    if (sentenceText(s.tokens) !== s.text) {
      add('text_mismatch', `${p}/text`, 'text ≠ złożone tokeny (t + sep)');
    }

    s.tokens.forEach((t, ti) => {
      const tp = `${p}/tokens/${ti}`;
      if (t.ph !== undefined && t.ph !== null) {
        const ph = phrases[t.ph];
        const covered = ph?.occurrences.some(
          (o) => o.sentence_id === s.sentence_id && o.a <= ti && ti <= o.b,
        );
        if (!ph || !covered) {
          add(
            'phrase_index',
            `${tp}/ph`,
            'ph wskazuje frazę bez wystąpienia obejmującego ten token',
          );
        }
      }
      if (t.prt) {
        const { a, b } = t.prt;
        const ta = s.tokens[a];
        const tb = s.tokens[b];
        const same = (x: typeof ta) => JSON.stringify(x?.prt) === JSON.stringify(t.prt);
        if (!(a < b && b < s.tokens.length) || !same(ta) || !same(tb) || (ti !== a && ti !== b)) {
          add('prt_invalid', `${tp}/prt`, 'prt: a<b<len, tokeny a i b muszą nieść identyczne prt');
        }
      }
    });
  });

  if (sentences.length !== chapter.sentence_count) {
    add(
      'chapter_count_mismatch',
      '/chapter/sentence_count',
      `sentence_count=${chapter.sentence_count}, a w sentences[] jest ${sentences.length}`,
    );
  }

  phrases.forEach((ph, pi) => {
    ph.occurrences.forEach((o, oi) => {
      const op = `/phrases/${pi}/occurrences/${oi}`;
      const s = byId.get(o.sentence_id);
      if (!s || o.a > o.b || o.b >= s.tokens.length) {
        add('phrase_occurrence', op, 'nieznane zdanie albo zły zakres a..b');
        return;
      }
      for (let ti = o.a; ti <= o.b; ti++) {
        if (s.tokens[ti]?.ph !== pi) {
          add('phrase_occurrence', `${op}`, `token ${ti} nie ma ph=${pi}`);
          break;
        }
      }
    });
  });

  for (const key of Object.keys(lexicon)) {
    if (normalizeLemma(key) !== key) {
      add('lexicon_key', `/lexicon/${key}`, 'klucz leksykonu musi być znormalizowanym lematem');
    }
  }

  const tokenOf = (sid: string, idx: number, path: string) => {
    const s = byId.get(sid);
    if (!s) {
      add('game_sentence_unknown', path, `zdanie ${sid} nie istnieje w paczce`);
      return null;
    }
    const t = s.tokens[idx];
    if (!t) {
      add('game_token_mismatch', path, `token_index ${idx} poza zdaniem`);
      return null;
    }
    return { s, t };
  };

  (games.gap ?? []).forEach((g, i) => {
    const p = `/games/gap/${i}`;
    const hit = tokenOf(g.sentence_id, g.token_index, p);
    if (hit) {
      const plain = plainText(hit.s.text);
      const mid = plain.slice(g.pre.length, plain.length - g.post.length);
      if (
        !plain.startsWith(g.pre) ||
        !plain.endsWith(g.post) ||
        mid.toLowerCase() !== g.answer.toLowerCase()
      ) {
        add('game_token_mismatch', p, 'pre + answer + post ≠ tekst zdania');
      }
      if (coreOf(hit.t.t) !== g.answer.toLowerCase()) {
        add('game_token_mismatch', `${p}/token_index`, 'token_index nie wskazuje słowa z luki');
      }
    }
    const words = g.opts.map((o) => o.w.toLowerCase());
    const answers = words.filter((w) => w === g.answer.toLowerCase()).length;
    if (answers !== 1 || new Set(words).size !== words.length) {
      add(
        'gap_options',
        `${p}/opts`,
        'odpowiedź musi wystąpić dokładnie raz, opcje nie mogą się powtarzać',
      );
    }
  });

  (games.scramble ?? []).forEach((g, i) => {
    if (!byId.has(g.sentence_id)) {
      add('game_sentence_unknown', `/games/scramble/${i}`, `zdanie ${g.sentence_id} nie istnieje`);
    }
  });

  (games.definition ?? []).forEach((g, i) => {
    const p = `/games/definition/${i}`;
    if (!byId.has(g.sentence_id))
      add('game_sentence_unknown', p, `zdanie ${g.sentence_id} nie istnieje`);
    if (g.leak !== null && g.validated) {
      add('definition_flag', p, 'zadanie z wyciekiem (leak) nie może mieć validated=true');
    }
    const ws = g.dist.map((d) => d.w.toLowerCase());
    if (new Set(ws).size !== ws.length || ws.includes(g.lemma.toLowerCase())) {
      add('definition_dist', `${p}/dist`, 'dystraktory muszą być różne i różne od lematu');
    }
  });

  (games.substitution ?? []).forEach((g, i) => {
    const p = `/games/substitution/${i}`;
    const hit = tokenOf(g.sentence_id, g.token_index, p);
    if (hit && coreOf(hit.t.t) !== g.orig.toLowerCase()) {
      add('game_token_mismatch', `${p}/token_index`, 'token_index nie wskazuje słowa orig');
    }
    if (g.sub.toLowerCase() === g.orig.toLowerCase()) {
      add('game_token_mismatch', `${p}/sub`, 'sub musi różnić się od orig');
    }
    if (g.bad && g.validated) add('substitution_flag', p, 'bad=true wymaga validated=false');
  });

  return issues;
}

/**
 * Znaczniki czasu słów (sekundy): start ≤ end, rosnące, bez nakładania, w granicach `duration_sec`.
 * Tolerancja `TIMING_EPSILON_SEC` na zaokrąglenia.
 */
export function checkAudioTimings(meta: AudioMeta): IntegrityIssue[] {
  const issues: IntegrityIssue[] = [];
  let prevEnd = 0;
  meta.words.forEach((w, i) => {
    if (
      w.end < w.start ||
      w.start < prevEnd - TIMING_EPSILON_SEC ||
      w.end > meta.duration_sec + TIMING_EPSILON_SEC
    ) {
      issues.push({
        code: 'timing_order',
        path: `/words/${i}`,
        message: 'znaczniki muszą być rosnące, nienakładające się i mieścić się w duration_sec',
      });
    }
    prevEnd = Math.max(prevEnd, w.end);
  });
  return issues;
}
