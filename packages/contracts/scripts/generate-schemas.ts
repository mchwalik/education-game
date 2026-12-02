/**
 * Generuje `schemas/*.schema.json` ze schematów TypeBox (jedno źródło prawdy z typami TS).
 *   node scripts/generate-schemas.ts           # zapisuje
 *   node scripts/generate-schemas.ts --check   # tylko sprawdza zgodność z dyskiem (CI)
 */
import { join } from 'node:path';
import { SCHEMA_NAMES, toJsonSchema, schemaId } from '../src/schemas.ts';
import { ENDPOINTS } from '../src/api.ts';
import { BOOK_SCHEMA_VERSION } from '../src/book.ts';
import { PKG_DIR, finish, formatJson, writeOrCheck, type Output } from './lib.ts';

const check = process.argv.includes('--check');
const dir = join(PKG_DIR, 'schemas');
const outputs: Output[] = [];

for (const name of SCHEMA_NAMES) {
  const path = join(dir, `${name}.schema.json`);
  outputs.push({ path, content: await formatJson(path, toJsonSchema(name)) });
}

const indexPath = join(dir, 'index.json');
outputs.push({
  path: indexPath,
  content: await formatJson(indexPath, {
    $comment: 'GENEROWANE (npm run generate). Spis schematów JSON Schema 2020-12 i endpointów.',
    book_schema_version: BOOK_SCHEMA_VERSION,
    schemas: SCHEMA_NAMES.map((name) => ({
      name,
      file: `${name}.schema.json`,
      $id: schemaId(name),
    })),
    endpoints: ENDPOINTS,
  }),
});

finish(writeOrCheck(outputs, check), `schemas (${SCHEMA_NAMES.length})`);
