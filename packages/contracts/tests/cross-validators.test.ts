/**
 * Trzy niezależne walidatory muszą dawać ten sam werdykt na każdym fixture:
 *   1) interpretujący walidator TypeBox (src/validate.ts — ten, który pójdzie do Workera/PWA),
 *   2) Ajv 2020-12 w trybie strict, działający na WYGENEROWANYCH plikach `schemas/*.schema.json`,
 *   3) Python `jsonschema` (osobny test w python.test.ts).
 */
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { SCHEMA_NAMES, validate, type SchemaName } from '../src/index.ts';
import { brokenData, fixture, manifest, readJson } from './helpers.ts';

const ajv = new Ajv2020({ strict: true, allErrors: false });
const compiled = new Map<string, ReturnType<typeof ajv.compile>>();
for (const name of SCHEMA_NAMES) {
  compiled.set(name, ajv.compile(readJson(`schemas/${name}.schema.json`) as object));
}

describe('schematy JSON są poprawnymi schematami 2020-12 (Ajv strict)', () => {
  it.each(SCHEMA_NAMES)('%s kompiluje się', (name) => {
    expect(compiled.get(name)).toBeTypeOf('function');
  });
  it('każdy schemat ma $schema 2020-12 i unikalne $id', () => {
    const ids = new Set<string>();
    for (const name of SCHEMA_NAMES) {
      const s = readJson(`schemas/${name}.schema.json`) as { $schema: string; $id: string };
      expect(s.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(ids.has(s.$id)).toBe(false);
      ids.add(s.$id);
    }
  });
});

describe('TypeBox i Ajv zgadzają się co do fixtures', () => {
  const m = manifest();
  const cases = [
    ...m.valid.map((v) => ({ id: v.file, schema: v.schema, data: fixture(v.file) })),
    ...m.invalid.map((c) => ({ id: c.id, schema: c.schema, data: brokenData(c) })),
  ];
  it.each(cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const a = validate(c.schema as SchemaName, c.data).ok;
    const b = (compiled.get(c.schema) as (d: unknown) => boolean)(c.data);
    expect(a).toBe(b);
  });
});

describe('ścisłość schematów', () => {
  it('nieznane pole na szczycie każdego obiektowego schematu jest błędem', () => {
    const m = manifest();
    for (const v of m.valid) {
      const data = fixture(v.file);
      if (data === null || typeof data !== 'object' || Array.isArray(data)) continue;
      const r = validate(v.schema, { ...(data as object), __nieznane: true });
      expect(r.ok, v.file).toBe(false);
    }
  });

  /** Wszystkie ścieżki do liści (tekst/liczba/bool). */
  function leaves(node: unknown, path: (string | number)[] = [], out: (string | number)[][] = []) {
    if (Array.isArray(node)) node.forEach((x, i) => leaves(x, [...path, i], out));
    else if (node && typeof node === 'object') {
      for (const [k, x] of Object.entries(node)) {
        if (k === 'details') continue; // `details` w api.error jest świadomie dowolne (Unknown)
        leaves(x, [...path, k], out);
      }
    } else out.push(path);
    return out;
  }

  it('podmiana KAŻDEGO liścia na obiekt łamie schemat (fixture książki: próbka)', () => {
    const m = manifest();
    let checked = 0;
    for (const v of m.valid) {
      const base = fixture(v.file);
      let paths = leaves(base);
      if (v.schema === 'chapter-package') {
        // pełny przegląd 3 zdań to tysiące liści; bierzemy wszystko poza zdaniami i tokeny 0..3 zdania 0
        paths = paths.filter(
          (p) => p[0] !== 'sentences' || (p[1] === 0 && (p[2] !== 'tokens' || Number(p[3]) < 4)),
        );
      }
      if (v.schema === 'event-envelope' || v.schema.startsWith('api.')) {
        // `payload` koperty to dowolny obiekt (ścisłość payloadów sprawdza schemat `event`)
        paths = paths.filter((p) => !p.includes('payload'));
      }
      for (const path of paths) {
        const copy = structuredClone(base) as Record<string | number, unknown>;
        let node = copy;
        for (const seg of path.slice(0, -1)) node = node[seg] as Record<string | number, unknown>;
        node[path[path.length - 1] as string | number] = { zly: 'typ' };
        expect(validate(v.schema, copy).ok, `${v.file} /${path.join('/')}`).toBe(false);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(500);
  });
});
