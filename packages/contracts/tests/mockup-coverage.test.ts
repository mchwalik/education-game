/**
 * Test pokrycia: KAŻDE pole występujące w danych zamrożonego mockupu musi mieć wiersz w
 * `MOCKUP_FIELD_MAP`, a wiersze oznaczone `same`/`renamed` muszą wskazywać pole, które istnieje
 * w schemacie JSON. Test pomija się, gdy katalogu docs/mockup nie ma (np. publikacja samego pakietu).
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GAME_META, MOCKUP_FIELD_MAP, toJsonSchema, SCHEMA_NAMES } from '../src/index.ts';
import { MOCKUP_DIR } from '../scripts/lib.ts';
import { loadCollection, loadGames, loadReading } from '../scripts/mockup.ts';

const has = existsSync(MOCKUP_DIR);
const d = has ? describe : describe.skip;

const mapped = (area: string) =>
  new Set(MOCKUP_FIELD_MAP.filter((m) => m.area === area).map((m) => m.field));
const keysOf = (rows: Record<string, unknown>[]) =>
  [...new Set(rows.flatMap((r) => Object.keys(r)))].sort();
const missing = (area: string, keys: string[]) => keys.filter((k) => !mapped(area).has(k));

d('pokrycie pól mockupu', () => {
  const reading = has ? loadReading() : null;
  const games = has ? loadGames() : null;
  const coll = has ? loadCollection() : null;

  it('czytanie: zdania, tokeny, frazy', () => {
    const r = reading!;
    expect(missing('czytanie.DATA.sents[]', keysOf(r.sents as never))).toEqual([]);
    expect(
      missing('czytanie.DATA.sents[].toks[]', keysOf(r.sents.flatMap((s) => s.toks) as never)),
    ).toEqual([]);
    expect(missing('czytanie.DATA.phrases[]', keysOf(r.phrases as never))).toEqual([]);
    expect(missing('czytanie.DATA', Object.keys(r))).toEqual([]);
  });

  it('utrwalanie: materiały gier 1–6', () => {
    const g = games!;
    expect(missing('utrwalanie.MAT.g5[]', keysOf(g.MAT.g5))).toEqual([]);
    expect(
      missing('utrwalanie.MAT.g5[].opts[]', keysOf(g.MAT.g5.flatMap((x) => x.opts as never[]))),
    ).toEqual([]);
    expect(missing('utrwalanie.MAT.g6[]', keysOf(g.MAT.g6))).toEqual([]);
    expect(missing('utrwalanie.G3[]', keysOf(g.G3))).toEqual([]);
    expect(
      missing('utrwalanie.G3[].dist[]', keysOf(g.G3.flatMap((x) => x.dist as never[]))),
    ).toEqual([]);
    expect(
      missing('utrwalanie.G3[].leak', keysOf(g.G3.map((x) => x.leak).filter(Boolean) as never[])),
    ).toEqual([]);
    expect(missing('utrwalanie.G4[]', keysOf(g.G4))).toEqual([]);
    expect(missing('utrwalanie.G4[].entry', keysOf(g.G4.map((x) => x.entry) as never[]))).toEqual(
      [],
    );
    expect(missing('utrwalanie.DATA.cw[]', keysOf(g.DATA.cw))).toEqual([]);
    expect(
      missing('utrwalanie.DATA.cw[].e[]', keysOf(g.DATA.cw.flatMap((x) => x.e as never[]))),
    ).toEqual([]);
    expect(missing('utrwalanie.DATA.pr[]', keysOf(g.DATA.pr))).toEqual([]);
    const g4pl = Object.values(g.G4PL);
    expect([...new Set(g4pl.flatMap((x) => Object.keys(x)))].sort()).toEqual(['orig', 'sub', 't']);
  });

  it('kolekcja: wpisy i konteksty', () => {
    const c = coll!;
    expect(missing('kolekcja.DATA.entries[]', keysOf(c.entries))).toEqual([]);
    expect(
      missing('kolekcja.DATA.entries[].ctx[]', keysOf(c.entries.flatMap((e) => e.ctx as never[]))),
    ).toEqual([]);
  });

  it('tytuły i leady gier = GAME_META', () => {
    const g = games!;
    expect(g.games).toHaveLength(6);
    for (const m of g.games) {
      const meta = GAME_META[m.number - 1]!;
      expect(meta.number).toBe(m.number);
      expect(meta.title).toBe(m.title);
      expect(meta.lead).toBe(m.lead);
    }
  });

  it('dane mockupu potwierdzają założenia kontraktu', () => {
    const r = reading!;
    // `w` = liczba tokenów
    expect(r.sents.every((s) => s.w === s.toks.length)).toBe(true);
    // `raw` = złożone tokeny (reguła text_mismatch)
    for (const s of r.sents) {
      const joined = s.toks
        .map((t, i) => (i === 0 ? '' : t.sep === '--' ? '--' : ' ') + t.t)
        .join('');
      expect(joined).toBe(s.raw);
    }
    // oba tokeny pary niosą identyczne `prt`
    for (const s of r.sents) {
      for (const t of s.toks) {
        if (!t.prt) continue;
        expect(s.toks[t.prt[0]]?.prt).toEqual(t.prt);
        expect(s.toks[t.prt[1]]?.prt).toEqual(t.prt);
      }
    }
    // frazy z tym samym `key` mogą się różnić etykietą, ale nie znaczeniem
    const byKey = new Map<string, string>();
    for (const p of r.phrases) {
      const sig = `${p.gl}|${p.ctx}`;
      expect(byKey.get(p.key) ?? sig).toBe(sig);
      byKey.set(p.key, sig);
    }
  });
});

describe('tabela mapowania wskazuje istniejące pola kontraktu', () => {
  const fieldNames = (schemaName: string) => {
    const names = new Set<string>();
    const walk = (n: unknown) => {
      if (Array.isArray(n)) n.forEach(walk);
      else if (n && typeof n === 'object') {
        const o = n as Record<string, unknown>;
        if (o.properties && typeof o.properties === 'object') {
          for (const [k, v] of Object.entries(o.properties)) {
            names.add(k);
            walk(v);
          }
        }
        for (const [k, v] of Object.entries(o)) if (k !== 'properties') walk(v);
      }
    };
    walk(toJsonSchema(schemaName as never));
    return names;
  };
  const fields = new Map(SCHEMA_NAMES.map((n) => [n, fieldNames(n)]));
  const allEventFields = new Set<string>();
  for (const n of SCHEMA_NAMES)
    if (n === 'event' || n.startsWith('event-payload.'))
      fields.get(n)!.forEach((f) => allEventFields.add(f));

  it('dla book-manifest / chapter-package / collection-entry / event: ostatni człon ścieżki jest polem schematu', () => {
    const bad: string[] = [];
    for (const m of MOCKUP_FIELD_MAP) {
      if (!['same', 'renamed', 'changed'].includes(m.how)) continue;
      const pattern =
        /^(book-manifest|chapter-package|collection-entry|crossword-fallback|event [a-z_]+) › ([A-Za-z_.[\]]+)/.exec(
          m.contract,
        );
      if (!pattern) continue;
      const schema = pattern[1]!.startsWith('event') ? 'event' : pattern[1]!;
      const last = pattern[2]!.replace(/\[\]/g, '').split('.').pop()!;
      const pool = schema === 'event' ? allEventFields : fields.get(schema as never)!;
      if (!pool.has(last)) bad.push(`${m.area}.${m.field} → ${m.contract} (brak „${last}”)`);
    }
    expect(bad).toEqual([]);
  });
});
