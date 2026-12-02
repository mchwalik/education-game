/**
 * Walidatory w TypeScript. Działają BEZ `eval`/`new Function` (interpretujący `Value.Check`
 * z TypeBox), więc nadają się do Cloudflare Workera i przeglądarki z ostrym CSP — Ajv generuje kod
 * w locie i w Workerze by nie działał (Ajv jest tylko w testach, jako drugi, niezależny walidator).
 */
import { Value } from '@sinclair/typebox/value';
import type { Static, TSchema } from '@sinclair/typebox';
import { EVENT_SCHEMAS, type EventType } from './events.ts';
import { SCHEMAS, type SchemaName } from './schemas.ts';
import {
  checkAudioTimings,
  checkChapterIntegrity,
  checkManifestIntegrity,
  type IntegrityIssue,
} from './integrity.ts';

export interface ValidationIssue {
  path: string;
  message: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T; issues: [] }
  | { ok: false; issues: ValidationIssue[] };

type Inferred<N extends SchemaName> = Static<(typeof SCHEMAS)[N]>;

/** Dla unii zdarzeń wybiera wariant po `type`, żeby błędy były czytelne (a nie „nie pasuje do żadnego”). */
function pickSchema(name: SchemaName, data: unknown): TSchema {
  if (name === 'event' && data !== null && typeof data === 'object') {
    const t = (data as { type?: unknown }).type;
    if (typeof t === 'string' && t in EVENT_SCHEMAS) return EVENT_SCHEMAS[t as EventType];
  }
  return SCHEMAS[name] as TSchema;
}

function issuesOf(schema: TSchema, data: unknown): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  for (const e of Value.Errors(schema, data)) {
    out.push({ path: e.path || '/', message: e.message });
    if (out.length >= 50) break;
  }
  return out.length ? out : [{ path: '/', message: 'wartość nie spełnia schematu' }];
}

/** Ścisła walidacja (nieznane pola = błąd). Nie zmienia danych. */
export function validate<N extends SchemaName>(
  name: N,
  data: unknown,
): ValidationResult<Inferred<N>> {
  const schema = pickSchema(name, data);
  if (Value.Check(schema, data)) return { ok: true, value: data as Inferred<N>, issues: [] };
  return { ok: false, issues: issuesOf(schema, data) };
}

/**
 * Walidacja łagodna dla ODCZYTU danych z nowszą wersją MINOR: nieznane pola są usuwane (na kopii),
 * reszta musi się zgadzać. Zmiana MAJOR nadal jest odrzucana przez `schema_version`/wzorce.
 */
export function parseLenient<N extends SchemaName>(
  name: N,
  data: unknown,
): ValidationResult<Inferred<N>> {
  const copy = structuredClone(data);
  const schema = pickSchema(name, copy);
  const cleaned = Value.Clean(schema, copy);
  if (Value.Check(schema, cleaned)) return { ok: true, value: cleaned as Inferred<N>, issues: [] };
  return { ok: false, issues: issuesOf(schema, cleaned) };
}

export class ContractError extends Error {
  readonly issues: ValidationIssue[];
  constructor(name: string, issues: ValidationIssue[]) {
    super(
      `${name}: ${issues
        .map((i) => `${i.path} ${i.message}`)
        .slice(0, 5)
        .join('; ')}`,
    );
    this.name = 'ContractError';
    this.issues = issues;
  }
}

export function assertValid<N extends SchemaName>(name: N, data: unknown): Inferred<N> {
  const r = validate(name, data);
  if (!r.ok) throw new ContractError(name, r.issues);
  return r.value;
}

type WithIntegrity<N extends SchemaName> = ValidationResult<Inferred<N>> & {
  integrity: IntegrityIssue[];
};

function withIntegrity<N extends SchemaName>(
  r: ValidationResult<Inferred<N>>,
  check: (v: Inferred<N>) => IntegrityIssue[],
): WithIntegrity<N> {
  if (!r.ok) return { ...r, integrity: [] };
  const integrity = check(r.value);
  if (integrity.length) {
    return {
      ok: false,
      issues: integrity.map((i) => ({ path: i.path, message: `${i.code}: ${i.message}` })),
      integrity,
    };
  }
  return { ...r, integrity };
}

/** Schemat + spójność międzypolowa paczki jednego rozdziału (to wołaj w pipeline przed `PUT …/chapters/:n`). */
export function validateChapterPackage(data: unknown): WithIntegrity<'chapter-package'> {
  return withIntegrity(validate('chapter-package', data), checkChapterIntegrity);
}

/** Schemat + spójność manifestu (to samo robi API przy `PUT …/manifest`). */
export function validateBookManifest(data: unknown): WithIntegrity<'book-manifest'> {
  return withIntegrity(validate('book-manifest', data), checkManifestIntegrity);
}

export function validateAudioMeta(
  data: unknown,
): ValidationResult<Inferred<'audio-meta'>> & { integrity: IntegrityIssue[] } {
  const r = validate('audio-meta', data);
  if (!r.ok) return { ...r, integrity: [] };
  const integrity = checkAudioTimings(r.value);
  if (integrity.length) {
    return {
      ok: false,
      issues: integrity.map((i) => ({ path: i.path, message: `${i.code}: ${i.message}` })),
      integrity,
    };
  }
  return { ...r, integrity };
}

/** `1.3` → { major: 1, minor: 3 }; null, gdy to nie `MAJOR.MINOR`. */
export function parseSchemaVersion(v: unknown): { major: number; minor: number } | null {
  if (typeof v !== 'string') return null;
  const m = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(v);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/** Czytelnik obsługuje wersję, gdy MAJOR jest ten sam (nowszy MINOR → użyj `parseLenient`). */
export function checkSchemaVersion(
  v: unknown,
  supported: { major: number; minor: number },
): 'ok' | 'newer-minor' | 'unsupported-major' | 'invalid' {
  const p = parseSchemaVersion(v);
  if (!p) return 'invalid';
  if (p.major !== supported.major) return 'unsupported-major';
  return p.minor > supported.minor ? 'newer-minor' : 'ok';
}
