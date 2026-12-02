import { describe, expect, it } from 'vitest';

// Test statyczny: kod zrodlowy nie moze modyfikowac dziennika zdarzen, a tabele `events` dotyka tylko src/store/events.ts.
const sources = import.meta.glob('../src/**/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const migrations = import.meta.glob('../migrations/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('dziennik zdarzen jest tylko do dopisywania (kod)', () => {
  it('znalezlismy pliki zrodlowe', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(8);
    expect(Object.keys(migrations).length).toBeGreaterThan(0);
  });

  it('zaden plik src nie zawiera UPDATE/DELETE/REPLACE na tabeli events', () => {
    const forbidden =
      /\b(UPDATE\s+events|DELETE\s+FROM\s+events|REPLACE\s+INTO\s+events|INSERT\s+OR\s+REPLACE\s+INTO\s+events|DROP\s+TABLE\s+events|TRUNCATE)\b/i;
    for (const [file, src] of Object.entries(sources)) {
      expect(forbidden.test(stripComments(src)), file).toBe(false);
    }
  });

  it('tabela events pojawia sie w SQL tylko w src/store/events.ts', () => {
    const sql = /\b(FROM|INTO|UPDATE|JOIN)\s+events\b/i;
    for (const [file, src] of Object.entries(sources)) {
      if (file.endsWith('/store/events.ts')) continue;
      expect(sql.test(stripComments(src)), file).toBe(false);
    }
  });

  it('migracje zawieraja wyzwalacze blokujace UPDATE, DELETE i REPLACE', () => {
    const all = Object.values(migrations).join('\n');
    expect(all).toMatch(/CREATE TRIGGER events_no_update BEFORE UPDATE ON events/);
    expect(all).toMatch(/CREATE TRIGGER events_no_delete BEFORE DELETE ON events/);
    expect(all).toMatch(/CREATE TRIGGER events_no_replace BEFORE INSERT ON events/);
  });
});
