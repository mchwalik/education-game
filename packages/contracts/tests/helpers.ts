import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyPatch, type PatchOp } from '../scripts/patch.ts';
import type { SchemaName } from '../src/schemas.ts';

export const PKG = join(import.meta.dirname, '..');
export const readJson = (rel: string): unknown => JSON.parse(readFileSync(join(PKG, rel), 'utf8'));

export interface Manifest {
  valid: { schema: SchemaName; file: string; integrity_codes?: string[] }[];
  invalid: {
    id: string;
    schema: SchemaName;
    base: string;
    patch: PatchOp[];
    schema_valid: boolean;
    integrity_codes?: string[];
  }[];
}
export const manifest = (): Manifest => readJson('fixtures/manifest.json') as Manifest;
export const fixture = (rel: string): unknown => readJson(`fixtures/${rel}`);
export const brokenData = (c: Manifest['invalid'][number]): unknown =>
  applyPatch(fixture(c.base), c.patch);
