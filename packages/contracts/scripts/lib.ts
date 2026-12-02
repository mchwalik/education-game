/** Wspólne narzędzia skryptów generujących: zapis/sprawdzanie plików sformatowanych prettierem. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';

export const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_DIR = join(PKG_DIR, '..', '..');
export const MOCKUP_DIR = join(REPO_DIR, 'docs', 'mockup');

export async function formatJson(path: string, value: unknown): Promise<string> {
  const cfg = (await prettier.resolveConfig(path)) ?? {};
  return prettier.format(JSON.stringify(value), { ...cfg, filepath: path });
}

export async function formatFile(path: string, text: string): Promise<string> {
  const cfg = (await prettier.resolveConfig(path)) ?? {};
  return prettier.format(text, { ...cfg, filepath: path });
}

export interface Output {
  path: string;
  content: string;
}

/** Zapisuje pliki albo (przy `check`) porównuje je z dyskiem; zwraca listę rozjazdów. */
export function writeOrCheck(outputs: Output[], check: boolean): string[] {
  const diffs: string[] = [];
  for (const o of outputs) {
    const current = existsSync(o.path) ? readFileSync(o.path, 'utf8') : null;
    if (current === o.content) continue;
    if (check) {
      diffs.push(o.path.replace(PKG_DIR + '/', ''));
    } else {
      mkdirSync(dirname(o.path), { recursive: true });
      writeFileSync(o.path, o.content);
    }
  }
  return diffs;
}

export function finish(diffs: string[], what: string): void {
  if (diffs.length) {
    console.error(
      `${what}: pliki nieaktualne (uruchom \`npm run generate\`):\n  ${diffs.join('\n  ')}`,
    );
    process.exit(1);
  }
  console.log(`${what}: OK`);
}
