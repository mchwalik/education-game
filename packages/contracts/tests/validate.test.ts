import { describe, expect, it } from 'vitest';
import {
  ContractError,
  assertValid,
  checkSchemaVersion,
  parseLenient,
  parseSchemaVersion,
  validate,
  validateAudioMeta,
  validateBookManifest,
  validateChapterPackage,
  checkChapterAgainstManifest,
  CROSS_CHECK_CODES,
  type BookManifest,
  type ChapterPackage,
  MAX_EVENTS_PER_REQUEST,
  uuidv7,
} from '../src/index.ts';
import { fixture } from './helpers.ts';

const book = () => fixture('valid/chapter-package.anne-ch01.json') as Record<string, unknown>;
const manifest = () =>
  fixture('valid/book-manifest.anne-importing.json') as Record<string, unknown>;

describe('walidator łagodny (odczyt nowszego MINOR)', () => {
  it('ścisły odrzuca nieznane pole, łagodny je usuwa i przepuszcza resztę', () => {
    const b = book();
    (b as { future_field?: number }).future_field = 1;
    (
      (b.sentences as Record<string, unknown>[])[0]!.tokens as Record<string, unknown>[]
    )[0]!.new_flag = true;
    expect(validate('chapter-package', b).ok).toBe(false);
    const r = parseLenient('chapter-package', b);
    expect(r.ok).toBe(true);
    if (r.ok) expect('future_field' in r.value).toBe(false);
    // oryginał nietknięty
    expect((b as { future_field?: number }).future_field).toBe(1);
  });
  it('łagodny NIE ratuje błędu typu ani obcego MAJOR', () => {
    const b = book();
    b.schema_version = '3.0';
    expect(parseLenient('chapter-package', b).ok).toBe(false);
    const c = book();
    (c.sentences as Record<string, unknown>[])[0]!.para = 'x';
    expect(parseLenient('chapter-package', c).ok).toBe(false);
  });
  it('łagodny działa na zdarzeniach (nowe pole payloadu)', () => {
    const e = structuredClone(fixture('valid/event.rating.json')) as {
      payload: Record<string, unknown>;
    };
    e.payload.confidence = 0.9;
    expect(validate('event', e).ok).toBe(false);
    expect(parseLenient('event', e).ok).toBe(true);
  });
});

describe('wersje schematu', () => {
  it('parseSchemaVersion', () => {
    expect(parseSchemaVersion('1.12')).toEqual({ major: 1, minor: 12 });
    for (const bad of ['1', '1.x', 'v1.0', '01.0', 1, null])
      expect(parseSchemaVersion(bad)).toBeNull();
  });
  it('checkSchemaVersion: ten sam MAJOR ok, nowszy MINOR sygnalizowany, inny MAJOR odrzucony', () => {
    const sup = { major: 1, minor: 2 };
    expect(checkSchemaVersion('1.2', sup)).toBe('ok');
    expect(checkSchemaVersion('1.0', sup)).toBe('ok');
    expect(checkSchemaVersion('1.3', sup)).toBe('newer-minor');
    expect(checkSchemaVersion('2.0', sup)).toBe('unsupported-major');
    expect(checkSchemaVersion('x', sup)).toBe('invalid');
  });
});

describe('walidacja złożona', () => {
  it('validateChapterPackage łączy schemat i spójność', () => {
    expect(validateChapterPackage(book()).ok).toBe(true);
    const b = book();
    (b.sentences as Record<string, unknown>[])[1]!.text = 'inny tekst';
    const r = validateChapterPackage(b);
    expect(r.ok).toBe(false);
    expect(r.integrity.map((i) => i.code)).toEqual(['text_mismatch']);
  });
  it('validateBookManifest łączy schemat i spójność (status ↔ package)', () => {
    expect(validateBookManifest(manifest()).ok).toBe(true);
    const m = manifest();
    (m.chapters as Record<string, unknown>[])[1]!.status = 'ready';
    const r = validateBookManifest(m);
    expect(r.ok).toBe(false);
    expect(r.integrity.map((i) => i.code)).toEqual(['manifest_chapter_state']);
  });
  it('kontrola krzyżowa rozdział ↔ manifest', () => {
    expect(CROSS_CHECK_CODES).toEqual(['chapter_manifest_mismatch']);
    const m = manifest() as unknown as BookManifest;
    const c = book() as unknown as ChapterPackage;
    expect(checkChapterAgainstManifest(m, c)).toEqual([]);
    const other = { ...c, text_hash: 'f'.repeat(64) };
    expect(checkChapterAgainstManifest(m, other).map((i) => i.path)).toEqual(['/text_hash']);
    const wrongTitle = { ...c, chapter: { ...c.chapter, title: 'Inny' } };
    expect(checkChapterAgainstManifest(m, wrongTitle).map((i) => i.path)).toEqual([
      '/chapter/title',
    ]);
    const unknown = { ...c, chapter: { ...c.chapter, n: 9 } };
    expect(checkChapterAgainstManifest(m, unknown).map((i) => i.path)).toEqual(['/chapter/n']);
  });
  it('schema_version: manifest i rozdział przyjmują tylko MAJOR 2', () => {
    for (const v of ['1.0', '3.0', '2', '2.x']) {
      const m = manifest();
      m.schema_version = v;
      expect(validate('book-manifest', m).ok, v).toBe(false);
    }
    const m = manifest();
    m.schema_version = '2.7';
    expect(validate('book-manifest', m).ok).toBe(true);
  });
  it('validateAudioMeta wykrywa nakładające się znaczniki', () => {
    const a = structuredClone(fixture('valid/audio-meta.sentence.json')) as {
      words: { start: number }[];
    };
    expect(validateAudioMeta(a).ok).toBe(true);
    a.words[1]!.start = 0.1;
    expect(validateAudioMeta(a).ok).toBe(false);
  });
  it('assertValid rzuca ContractError z listą problemów', () => {
    try {
      assertValid('event', { type: 'rating' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ContractError);
      expect((e as ContractError).issues.length).toBeGreaterThan(0);
    }
  });
  it('limit paczki zdarzeń jest egzekwowany', () => {
    const e = fixture('valid/event.word_removed.json');
    const mk = (n: number) => ({
      events: Array.from({ length: n }, () => ({ ...(e as object), event_id: uuidv7() })),
    });
    expect(validate('api.post-events.request', mk(MAX_EVENTS_PER_REQUEST)).ok).toBe(true);
    expect(validate('api.post-events.request', mk(MAX_EVENTS_PER_REQUEST + 1)).ok).toBe(false);
  });
  it('komunikaty błędów wskazują ścieżkę', () => {
    const r = validate('event', {
      ...(fixture('valid/event.rating.json') as object),
      ts: 'wczoraj',
    });
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.path === '/ts')).toBe(true);
  });
});

describe('koperta zdarzenia (to, co waliduje Worker)', () => {
  const rating = () =>
    structuredClone(fixture('valid/event.rating.json')) as Record<string, unknown>;

  it('przyjmuje dowolny obiekt payload, brak payload, book_id null i device_id z kropką', () => {
    expect(validate('event-envelope', rating()).ok).toBe(true);
    expect(validate('event-envelope', { ...rating(), payload: { cokolwiek: [1, 2] } }).ok).toBe(
      true,
    );
    const bez = rating();
    delete bez.payload;
    expect(validate('event-envelope', bez).ok).toBe(true);
    expect(validate('event-envelope', { ...rating(), book_id: null }).ok).toBe(true);
    expect(validate('event-envelope', { ...rating(), device_id: 'a.b' }).ok).toBe(true);
    expect(validate('event-envelope', { ...rating(), device_id: 'server' }).ok).toBe(true);
  });
  it('odrzuca nieznany typ (w tym usunięte answer_*), payload nie-obiekt i złe id', () => {
    for (const type of ['answer_accepted', 'answer_removed', 'bogus'])
      expect(validate('event-envelope', { ...rating(), type }).ok, type).toBe(false);
    expect(validate('event-envelope', { ...rating(), payload: [] }).ok).toBe(false);
    expect(validate('event-envelope', { ...rating(), payload: 'x' }).ok).toBe(false);
    expect(validate('event-envelope', { ...rating(), event_id: 'nie-uuid' }).ok).toBe(false);
    expect(validate('event-envelope', { ...rating(), book_id: 'isbn:1' }).ok).toBe(false);
    expect(validate('event-envelope', { ...rating(), ts: 'wczoraj' }).ok).toBe(false);
  });
  it('zdarzenia serwerowe (device_id server) przechodzą ścisły schemat Event', () => {
    for (const t of ['import_started', 'import_chapter_ready', 'import_done', 'import_error']) {
      const ev = fixture(`valid/event.${t}.json`) as { device_id: string };
      expect(ev.device_id, t).toBe('server');
      expect(validate('event', ev).ok, t).toBe(true);
    }
  });
});

describe('kształty HTTP API (wzorzec: services/api)', () => {
  it('błąd jest płaski: { error: "<kod>", message, details? }', () => {
    expect(validate('api.error', { error: 'not_found', message: 'x' }).ok).toBe(true);
    expect(validate('api.error', { error: { code: 'not_found', message: 'x' } }).ok).toBe(false);
  });
  it('odpowiedź na POST /v1/events: accepted, duplicates, server_cursor, results[seq, duplicate]', () => {
    const ok = validate(
      'api.post-events.response',
      fixture('valid/api.post-events.response.sample.json'),
    );
    expect(ok.ok).toBe(true);
  });
  it('GET /v1/events: zdarzenia mają seq, a book_id jest nullable', () => {
    const r = structuredClone(fixture('valid/api.get-events.response.sample.json')) as {
      events: Record<string, unknown>[];
    };
    r.events[0]!.book_id = null;
    expect(validate('api.get-events.response', r).ok).toBe(true);
  });
});
