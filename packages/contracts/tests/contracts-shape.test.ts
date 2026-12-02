import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  BOOK_REQUIRED_TYPES,
  DEVICE_ID_PATTERN,
  EVENT_DEVICE_ID_PATTERN,
  ENDPOINTS,
  EVENT_TYPES,
  GAME_META,
  GAME_KEYS,
  SCHEMAS,
  defaultVerdictTone,
  type ChapterPackage,
  type BookManifest,
  type CollectionEntry,
  type Event,
  type EventOf,
  type GameDefinition,
  type AudioWordTiming,
  type TtsEngine,
  type TtsPhase,
  type WordTiming,
  type BookJob,
} from '../src/index.ts';
import { fixture } from './helpers.ts';

describe('BRIEF: zdarzenia i endpointy', () => {
  it('lista typów zdarzeń = dokładnie 12 typów z BRIEF (bez answer_*; mockup #36, #39, #40)', () => {
    const brief = [
      'word_saved',
      'word_removed',
      'removal_undone',
      'rating',
      'reading_position',
      'book_added',
      'import_started',
      'import_chapter_ready',
      'import_done',
      'import_error',
      'hint_used',
      'translation_revealed',
    ];
    expect([...EVENT_TYPES].sort()).toEqual([...brief].sort());
    for (const removed of ['answer_accepted', 'answer_removed']) {
      expect(EVENT_TYPES).not.toContain(removed);
      expect(SCHEMAS).not.toHaveProperty([`event-payload.${removed}`]);
    }
  });
  it('każdy typ ma własny schemat payload w rejestrze', () => {
    for (const t of EVENT_TYPES) expect(SCHEMAS).toHaveProperty([`event-payload.${t}`]);
  });
  it('koperta: book_id wymagany dokładnie dla zdarzeń o lekturze', () => {
    for (const t of EVENT_TYPES) {
      const ev = structuredClone(fixture(`valid/event.${t}.json`)) as Record<string, unknown>;
      expect('book_id' in ev, t).toBe(BOOK_REQUIRED_TYPES.includes(t) || ev.book_id !== undefined);
    }
  });
  it('endpointy z BRIEF są w rejestrze z właściwą metodą i ścieżką', () => {
    const have = new Set(ENDPOINTS.map((e) => `${e.method} ${e.path}`));
    for (const want of [
      'POST /v1/events',
      'GET /v1/events',
      'GET /v1/books',
      'POST /v1/books',
      'PUT /v1/books/:id/manifest',
      'GET /v1/books/:id/manifest',
      'PUT /v1/books/:id/chapters/:n',
      'GET /v1/books/:id/chapters/:n',
      'PUT /v1/audio/:sentence_id',
      'GET /v1/audio/:sentence_id',
      'PUT /v1/audio/:sentence_id/meta',
      'GET /v1/audio/:sentence_id/meta',
      // dodatkowe endpointy faktycznie wystawione przez API
      'GET /v1/health',
      'GET /v1/books/:id',
      'POST /v1/books/:id/status',
    ])
      expect(have.has(want), want).toBe(true);
  });
  it('każdy endpoint odwołuje się do istniejących schematów', () => {
    const names = new Set(Object.keys(SCHEMAS));
    for (const e of ENDPOINTS) {
      const refs = [
        e.request.query,
        typeof e.request.body === 'string' ? e.request.body : undefined,
        ...Object.values(e.responses).filter((v) => !v.startsWith('(')),
      ].filter(Boolean) as string[];
      for (const r of refs) expect(names.has(r), `${e.id} → ${r}`).toBe(true);
    }
  });
  it('stare trasy monolitu (`…/package`, `?partial=1`) usunięte z rejestru', () => {
    expect(ENDPOINTS.some((e) => e.path.endsWith('/package'))).toBe(false);
    expect(SCHEMAS).not.toHaveProperty(['book']);
    expect(SCHEMAS).not.toHaveProperty(['api.put-package.response']);
    expect(SCHEMAS).not.toHaveProperty(['api.post-books.not-dispatched']);
  });
  it('autoryzacja: wgrywanie rozdziału/manifestu i status importu tylko tokenem pipeline', () => {
    expect(ENDPOINTS.find((e) => e.id === 'put-chapter')?.auth).toBe('pipeline');
    expect(ENDPOINTS.find((e) => e.id === 'put-manifest')?.auth).toBe('pipeline');
    expect(ENDPOINTS.find((e) => e.id === 'get-chapter')?.auth).toBe('access');
    expect(ENDPOINTS.find((e) => e.id === 'get-manifest')?.auth).toBe('access');
    expect(ENDPOINTS.find((e) => e.id === 'post-book-status')?.auth).toBe('pipeline');
    expect(ENDPOINTS.find((e) => e.id === 'health')?.auth).toBe('none');
  });
  it('PUT rozdziału: 201, nagłówki sumy/tekstu/wersji; PUT manifestu: 409 przy niezgodności z rozdziałami', () => {
    const put = ENDPOINTS.find((e) => e.id === 'put-chapter')!;
    expect(put.responses[201]).toBe('api.put-chapter.response');
    expect(put.request.headers?.map((h) => h.name)).toEqual(
      expect.arrayContaining(['X-Content-Sha256', 'X-Text-Hash', 'X-Schema-Version']),
    );
    const man = ENDPOINTS.find((e) => e.id === 'put-manifest')!;
    expect(man.responses[201]).toBe('api.put-manifest.response');
    expect(man.responses[409]).toBe('api.error');
  });
  it('POST /v1/books: jeden kształt odpowiedzi dla 200 i 202', () => {
    const post = ENDPOINTS.find((e) => e.id === 'post-books')!;
    expect(post.responses[200]).toBe('api.post-books.response');
    expect(post.responses[202]).toBe('api.post-books.response');
  });
  it('device_id: jeden wzorzec w common.ts i w kopercie zdarzenia', () => {
    expect(DEVICE_ID_PATTERN).toBe(EVENT_DEVICE_ID_PATTERN);
  });
});

describe('interfejs gier (mockup)', () => {
  it('6 gier w kolejności zakładek, oceny wg logiki finish()', () => {
    expect(GAME_META.map((g) => g.key)).toEqual([...GAME_KEYS]);
    expect(GAME_META.map((g) => g.number)).toEqual([1, 2, 3, 4, 5, 6]);
    // Rozsypanka nigdy nie daje Good (poprawne = Hard) — tak jest w mockupie
    expect(GAME_META[1]!.grades).toEqual(['Hard', 'Again']);
    expect(GAME_META[0]!.grades).toEqual(['Good', 'Hard', 'Again']);
  });
  it('domyślny ton werdyktu jak verdictInfo()', () => {
    expect(defaultVerdictTone('Good', true)).toBe('ok');
    expect(defaultVerdictTone('Hard', true)).toBe('warn');
    expect(defaultVerdictTone('Again', true)).toBe('warn');
    expect(defaultVerdictTone('Again', false)).toBe('bad');
  });
});

describe('typy statyczne (sprawdzane przez tsc/vitest typecheck)', () => {
  it('kształty wynikają ze schematów', () => {
    expectTypeOf<ChapterPackage['schema_version']>().toEqualTypeOf<string>();
    expectTypeOf<BookManifest['chapters'][number]['status']>().toEqualTypeOf<'pending' | 'ready'>();
    expectTypeOf<Event['type']>().toEqualTypeOf<(typeof EVENT_TYPES)[number]>();
    expectTypeOf<EventOf<'rating'>['payload']['grade']>().toEqualTypeOf<
      'Good' | 'Hard' | 'Again'
    >();
    expectTypeOf<CollectionEntry['state']>().toEqualTypeOf<'new' | 'review' | 'mastered'>();
    expectTypeOf<BookJob['status']>().toEqualTypeOf<
      'dispatching' | 'dispatched' | 'running' | 'done' | 'error' | 'dispatch_failed'
    >();
    expectTypeOf<WordTiming['confidence']>().toEqualTypeOf<number>();
    expectTypeOf<TtsEngine['speakSentence']>().toBeFunction();
    expectTypeOf<AudioWordTiming['start']>().toEqualTypeOf<number>();
    expectTypeOf<GameDefinition<{ a: 1 }>['act']>().toBeFunction();
  });
  it('TtsEngine ma metody z kodu @eg/tts (wzorzec kształtów)', () => {
    type Keys = keyof TtsEngine;
    expectTypeOf<
      | 'speakSentence'
      | 'speakWord'
      | 'prefetch'
      | 'state'
      | 'subscribe'
      | 'wordAvailability'
      | 'stop'
    >().toExtend<Keys>();
    expectTypeOf<TtsPhase>().toEqualTypeOf<
      'idle' | 'loading-model' | 'ready' | 'generating' | 'playing' | 'error'
    >();
    expectTypeOf<WordTiming['alignment']>().toEqualTypeOf<'exact' | 'isolated' | 'manual'>();
    expectTypeOf<Parameters<TtsEngine['speakWord']>>().toEqualTypeOf<[string, number]>();
  });
});
