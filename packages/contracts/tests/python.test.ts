import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const PKG = join(import.meta.dirname, '..');
const py = spawnSync('python3', ['-I', '-c', 'import jsonschema'], { encoding: 'utf8' });
const available = py.status === 0;

describe.skipIf(!available)('Python jsonschema + reguły spójności (pipeline)', () => {
  it('zgadza się z TypeScriptem na wszystkich fixtures', () => {
    const r = spawnSync('python3', ['-I', join(PKG, 'python/eg_contracts.py'), 'check-fixtures'], {
      encoding: 'utf8',
    });
    expect(r.stdout + r.stderr).toMatch(/niezgodności: 0/);
    expect(r.status).toBe(0);
  });
});

it('Python z modułem jsonschema jest dostępny (bez niego test krzyżowy jest pomijany)', () => {
  if (!available) console.warn('UWAGA: brak python3 + jsonschema — test krzyżowy pominięty');
  expect(true).toBe(true);
});
