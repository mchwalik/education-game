import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const PKG = join(import.meta.dirname, '..');
const run = (script: string) =>
  execFileSync('node', [join(PKG, 'scripts', script), '--check'], { cwd: PKG, encoding: 'utf8' });

describe('pliki generowane są aktualne (schematy ↔ typy ↔ fixtures ↔ README)', () => {
  it('schemas/*.schema.json odpowiadają src/ (npm run generate)', () => {
    expect(run('generate-schemas.ts')).toMatch(/OK/);
  });
  it('fixtures/* odpowiadają skryptowi i mockupowi', () => {
    expect(run('build-fixtures.ts')).toMatch(/OK/);
  });
  it('tabela mapowania w README odpowiada src/mockup-map.ts', () => {
    expect(run('gen-readme-table.ts')).toMatch(/OK/);
  });
});
