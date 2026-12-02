/**
 * Rejestr wszystkich schematów (jedno źródło prawdy → typy TS, walidatory i pliki `schemas/*.schema.json`).
 * Nazwa schematu = nazwa pliku bez `.schema.json`.
 */
import type { TSchema } from './common.ts';
import { JSON_SCHEMA_DIALECT, SCHEMA_ID_PREFIX } from './common.ts';
import { BookManifest, ChapterPackage } from './book.ts';
import { CollectionEntry } from './collection.ts';
import { CrosswordFallback } from './crossword.ts';
import { Event, EventEnvelope, PAYLOADS, type EventType } from './events.ts';
import { BookJob } from './import-job.ts';
import { AudioMeta } from './tts.ts';
import {
  ApiError,
  DispatchFailed,
  GetBookResponse,
  GetBooksResponse,
  GetEventsQuery,
  GetEventsResponse,
  HealthResponse,
  PostBookStatusRequest,
  PostBookStatusResponse,
  PostBooksRequest,
  PostBooksResponse,
  PostEventsRequest,
  PostEventsResponse,
  PutAudioResponse,
  PutChapterResponse,
  PutManifestResponse,
  ValidationDetails,
} from './api.ts';

type PayloadSchemas = { [K in EventType as `event-payload.${K}`]: (typeof PAYLOADS)[K] };

const payloadSchemas = Object.fromEntries(
  (Object.keys(PAYLOADS) as EventType[]).map((t) => [`event-payload.${t}`, PAYLOADS[t]]),
) as PayloadSchemas;

export const SCHEMAS = {
  'book-manifest': BookManifest,
  'chapter-package': ChapterPackage,
  event: Event,
  'event-envelope': EventEnvelope,
  ...payloadSchemas,
  'collection-entry': CollectionEntry,
  'crossword-fallback': CrosswordFallback,
  'import-job': BookJob,
  'audio-meta': AudioMeta,
  'api.error': ApiError,
  'api.validation-details': ValidationDetails,
  'api.health.response': HealthResponse,
  'api.post-events.request': PostEventsRequest,
  'api.post-events.response': PostEventsResponse,
  'api.get-events.query': GetEventsQuery,
  'api.get-events.response': GetEventsResponse,
  'api.get-books.response': GetBooksResponse,
  'api.post-books.request': PostBooksRequest,
  'api.get-book.response': GetBookResponse,
  'api.post-books.response': PostBooksResponse,
  'api.dispatch-failed': DispatchFailed,
  'api.post-book-status.request': PostBookStatusRequest,
  'api.post-book-status.response': PostBookStatusResponse,
  'api.put-manifest.response': PutManifestResponse,
  'api.put-chapter.response': PutChapterResponse,
  'api.put-audio.response': PutAudioResponse,
} as const;

export type SchemaName = keyof typeof SCHEMAS;
export const SCHEMA_NAMES = Object.keys(SCHEMAS) as SchemaName[];

export const schemaId = (name: string) => `${SCHEMA_ID_PREFIX}${name}:v1`;

/** `anyOf` samych `{const, type:'string'}` → `{type:'string', enum}` (to samo znaczenie, czytelniej). */
function collapseEnums(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(collapseEnums);
  if (node === null || typeof node !== 'object') return node;
  const o = node as Record<string, unknown>;
  const any = o.anyOf;
  if (
    Array.isArray(any) &&
    any.length > 1 &&
    any.every(
      (m) =>
        m !== null &&
        typeof m === 'object' &&
        Object.keys(m).sort().join() === 'const,type' &&
        (m as { type: unknown }).type === 'string',
    )
  ) {
    const { anyOf: _drop, ...rest } = o;
    void _drop;
    return { ...rest, type: 'string', enum: any.map((m) => (m as { const: string }).const) };
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, collapseEnums(v)]));
}

/** Schemat w postaci czystego JSON (dokładnie to, co trafia do pliku i co wczytuje Python). */
export function toJsonSchema(name: SchemaName): Record<string, unknown> {
  const raw = JSON.parse(
    JSON.stringify(SCHEMAS[name as keyof typeof SCHEMAS] as TSchema),
  ) as Record<string, unknown>;
  return { $schema: JSON_SCHEMA_DIALECT, $id: schemaId(name), ...(collapseEnums(raw) as object) };
}
