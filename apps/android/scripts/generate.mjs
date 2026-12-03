#!/usr/bin/env node
// Generuje projekt Gradle (Trusted Web Activity) z apps/android/twa-manifest.json bez żadnych pytań.
//
// Użycie (z katalogu głównego repozytorium):
//   node apps/android/scripts/generate.mjs --host eg-batches.eg-marcin.workers.dev \
//        [--version-code 7] [--version-name 1.0.0] [--out apps/android/dist/project] [--web-root apps/play/src]
//   albo zmienna EG_HOST zamiast --host.
//
// Co robi:
//   1. podstawia host w kopii twa-manifest.json (placeholder __HOST__ w szablonie, jeśli występuje; w repo jest już docelowy host),
//   2. ikony i manifest PWA bierze Z REPOZYTORIUM (apps/play/src: /icons/*.png, /manifest.webmanifest) przez chwilowy
//      serwer na 127.0.0.1 — Bubblewrap pobiera je po URL-u, a generacja nie zależy od tego, czy Worker jest wdrożony,
//   3. uruchamia `bubblewrap update --skipVersionUpgrade` (CLI w wersji z bubblewrap-version.txt), które odtwarza
//      projekt Gradle i zapisuje manifest-checksum.txt (wymagany przez późniejsze `bubblewrap build`).
// Niczego nie podpisuje i nie buduje — to robi workflow .github/workflows/android.yml (lub README.md, ścieżka lokalna).
// Zmienne: BUBBLEWRAP_BIN = ścieżka do zainstalowanego `bubblewrap` (domyślnie: npm exec --package=@bubblewrap/cli@<wersja>).
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ANDROID_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(ANDROID_DIR, '..', '..');
const PLACEHOLDER = '__HOST__';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Nieoczekiwany argument: ${a}`);
    const eq = a.indexOf('=');
    const key = (eq === -1 ? a.slice(2) : a.slice(2, eq)).trim();
    if (key === 'help' || key === 'manifest-only') {
      out[key] = true;
      continue;
    }
    const val = eq === -1 ? argv[++i] : a.slice(eq + 1);
    if (val === undefined || val.startsWith('--')) throw new Error(`Brak wartości dla --${key}`);
    out[key] = val;
  }
  return out;
}

export function normalizeHost(raw) {
  const host = String(raw ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
  if (!host || host.includes(PLACEHOLDER.toLowerCase())) {
    throw new Error(
      'Podaj host Workera: --host <domena> (np. eg-batches.eg-marcin.workers.dev) albo EG_HOST.',
    );
  }
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
    throw new Error(`Niepoprawny host: "${host}" (oczekiwano samej domeny, bez ścieżki i portu).`);
  }
  return host;
}

export function renderManifest(template, { host, versionCode, versionName, iconBase }) {
  const m = JSON.parse(JSON.stringify(template).replaceAll(PLACEHOLDER, host));
  if (versionCode !== undefined) m.appVersionCode = versionCode;
  if (versionName !== undefined) m.appVersion = versionName;
  if (iconBase) {
    for (const k of ['iconUrl', 'maskableIconUrl', 'webManifestUrl']) {
      if (m[k]) m[k] = `${iconBase}${new URL(m[k]).pathname}`;
    }
  }
  return m;
}

const MIME = {
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
};

function serveDir(root) {
  const server = createServer(async (req, res) => {
    try {
      const rel = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname).replace(
        /^\/+/,
        '',
      );
      const file = resolve(root, rel);
      if (!rel || !file.startsWith(`${root}${sep}`) || !existsSync(file)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
      res.end(await readFile(file));
    } catch {
      res.writeHead(500).end();
    }
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => ok({ server, port: server.address().port }));
  });
}

function run(cmd, args, opts) {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { stdio: 'inherit', ...opts });
    p.once('error', fail);
    p.once('exit', (code) =>
      code === 0 ? ok() : fail(new Error(`${cmd} ${args[0] ?? ''} zakończone kodem ${code}`)),
    );
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      'node apps/android/scripts/generate.mjs --host <domena> [--version-code N] [--version-name X.Y.Z] [--out katalog] [--web-root katalog] [--manifest-only]',
    );
    return;
  }
  const host = normalizeHost(args.host ?? process.env.EG_HOST);
  const outDir = resolve(REPO_ROOT, args.out ?? 'apps/android/dist/project');
  const webRoot = resolve(REPO_ROOT, args['web-root'] ?? 'apps/play/src');
  const versionCode = args['version-code'] === undefined ? undefined : Number(args['version-code']);
  if (
    versionCode !== undefined &&
    (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 2100000000)
  ) {
    throw new Error(
      '--version-code musi być liczbą całkowitą 1..2100000000 (rośnie przy każdym uploadzie do Play).',
    );
  }
  const versionName = args['version-name'];
  const bwVersion = (await readFile(join(ANDROID_DIR, 'bubblewrap-version.txt'), 'utf8')).trim();
  const template = JSON.parse(await readFile(join(ANDROID_DIR, 'twa-manifest.json'), 'utf8'));

  for (const url of [template.iconUrl, template.maskableIconUrl, template.webManifestUrl].filter(
    Boolean,
  )) {
    const f = join(webRoot, new URL(url).pathname);
    if (!existsSync(f)) throw new Error(`Brak pliku ${f} (adres ${url} z twa-manifest.json).`);
  }

  await mkdir(outDir, { recursive: true });
  const { server, port } = await serveDir(webRoot);
  try {
    const manifest = renderManifest(template, {
      host,
      versionCode,
      versionName,
      iconBase: `http://127.0.0.1:${port}`,
    });
    const manifestFile = join(outDir, 'twa-manifest.json');
    await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(
      `host: ${host}; wersja: ${manifest.appVersion} (${manifest.appVersionCode}); projekt: ${outDir}`,
    );
    if (args['manifest-only']) return;

    // Konfiguracja Bubblewrap tylko do `update` (JDK/SDK nie są tu potrzebne, ale pola muszą być niepuste,
    // inaczej CLI zapyta interaktywnie o instalację).
    const cfgDir = await mkdtemp(join(tmpdir(), 'eg-bw-'));
    const cfgFile = join(cfgDir, 'config.json');
    await writeFile(
      cfgFile,
      JSON.stringify({
        jdkPath: process.env.JAVA_HOME || '/unused',
        androidSdkPath: process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '/unused',
      }),
    );
    const bw = process.env.BUBBLEWRAP_BIN
      ? [process.env.BUBBLEWRAP_BIN, []]
      : ['npm', ['exec', '--yes', `--package=@bubblewrap/cli@${bwVersion}`, '--', 'bubblewrap']];
    await run(
      bw[0],
      [
        ...bw[1],
        'update',
        '--skipVersionUpgrade',
        `--config=${cfgFile}`,
        `--manifest=${manifestFile}`,
        `--directory=${outDir}`,
      ],
      { cwd: outDir, env: { ...process.env, CI: '1' } },
    );
    console.log(`OK: projekt Gradle w ${outDir}`);
  } finally {
    server.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`BŁĄD: ${e.message}`);
    process.exit(1);
  });
}
