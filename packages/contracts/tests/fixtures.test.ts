import { describe, expect, it } from 'vitest';
import {
  checkAudioTimings,
  checkChapterIntegrity,
  checkManifestIntegrity,
  INTEGRITY_CODES,
  validate,
  type ChapterPackage,
  type BookManifest,
  type AudioMeta,
} from '../src/index.ts';
import { brokenData, fixture, manifest } from './helpers.ts';

const m = manifest();
const codes = (schema: string, data: unknown) => {
  const issues =
    schema === 'chapter-package'
      ? checkChapterIntegrity(data as ChapterPackage)
      : schema === 'book-manifest'
        ? checkManifestIntegrity(data as BookManifest)
        : schema === 'audio-meta'
          ? checkAudioTimings(data as AudioMeta)
          : [];
  return [...new Set(issues.map((i) => i.code))].sort();
};

describe('fixtures poprawne', () => {
  it.each(m.valid.map((v) => [v.file, v] as const))('%s przechodzi schemat', (_f, v) => {
    const r = validate(v.schema, fixture(v.file));
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it.each(m.valid.filter((v) => v.integrity_codes).map((v) => [v.file, v] as const))(
    '%s nie ma problemów ze spójnością',
    (_f, v) => {
      expect(codes(v.schema, fixture(v.file))).toEqual([]);
    },
  );

  it('pokrywa każdy schemat z rejestru (poza zapytaniem bez wariantów — też jest)', async () => {
    const { SCHEMA_NAMES } = await import('../src/index.ts');
    const covered = new Set(m.valid.map((v) => v.schema));
    expect(SCHEMA_NAMES.filter((n) => !covered.has(n))).toEqual([]);
  });

  it('zawiera po jednym zdarzeniu każdego typu (BRIEF + rozszerzenia)', async () => {
    const { EVENT_TYPES } = await import('../src/index.ts');
    const have = new Set(
      m.valid
        .filter((v) => v.schema === 'event')
        .map((v) => (fixture(v.file) as { type: string }).type),
    );
    expect([...have].sort()).toEqual([...EVENT_TYPES].sort());
  });
});

describe('fixtures celowo zepsute', () => {
  it.each(m.invalid.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const data = brokenData(c);
    const r = validate(c.schema, data);
    if (c.schema_valid) {
      expect(r.issues).toEqual([]);
      expect(codes(c.schema, data)).toEqual([...new Set(c.integrity_codes)].sort());
    } else {
      expect(r.ok).toBe(false);
      expect(r.issues.length).toBeGreaterThan(0);
    }
  });

  it('każdy kod reguły spójności ma przynajmniej jeden przypadek testowy', () => {
    const used = new Set(m.invalid.flatMap((c) => c.integrity_codes ?? []));
    expect(INTEGRITY_CODES.filter((c) => !used.has(c))).toEqual([]);
  });
});
