// Education game — build wersji Play (statyczna PWA, bez frameworka): apps/play/src -> apps/play/dist.
//
//  1. kopiuje src/ (razem z .well-known/) do dist/;
//  2. do ekranów z artefaktu (screens/biblioteka|czytanie|utrwalanie|kolekcja.html) dokleja przed </body>:
//       <script src="/play-adapter.js"></script>        (dodatki Play: limity, offline, kopia zapasowa — agent WEB)
//       <script src="/offline-badge.js" defer></script> (wskaźnik „Offline” + rejestracja /sw.js — agent OFFLINE)
//     Pliki w src/screens/ zostają niezmienionymi kopiami artefaktu claude.ai — kolejne poprawki z artefaktu = skopiowanie pliku;
//  3. sprawdza odciski funkcji ekranów podmienianych przez play-adapter.js (ostrzeżenie, gdy artefakt je zmienił);
//  4. pakiet „głosu wysokiej jakości” (scripts/voice-build.mjs): worker Kokoro, ONNX Runtime, słowniki misaki → dist/voice/
//     (poza precache — pobierany na żądanie) i lista plików wpisana do dist/voice.js;
//  5. wpisuje wersję i listę precache do dist/sw.js (scripts/sw-manifest.mjs agenta OFFLINE).
//
// Użycie: node scripts/build.mjs   (npm run build -w apps/play)
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { injectServiceWorker } from './sw-manifest.mjs';
import { buildVoice } from './voice-build.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const DIST = join(ROOT, 'dist');
const SCREENS = ['biblioteka', 'czytanie', 'utrwalanie', 'kolekcja'];
const INJECT =
  '<script src="/play-adapter.js"></script>\n<script src="/offline-badge.js" defer></script>\n';

/* Wersja Play nie używa nazwy „Project Gutenberg” w tekstach widocznych dla użytkownika (znak towarowy — decyzja 03.12.2026).
   Ekrany z artefaktu zostają niezmienione w src/, a w dist/ podmieniamy teksty (najpierw dokładne frazy, na końcu reszta).
   Identyfikatory techniczne (gutenberg:45) i adresy URL zostają. */
export const TEXT_REPLACEMENTS = [
  ['Sprawdzone książki z Project Gutenberg', 'Sprawdzone klasyki w domenie publicznej'],
  ['numer książki z Project Gutenberg', 'numer książki z katalogu'],
  [' z Project Gutenberg', ' z katalogu domeny publicznej'],
  ['katalogu Project Gutenberg', 'katalogu klasyki w domenie publicznej'],
  ['katalog Project Gutenberg', 'katalog klasyki w domenie publicznej'],
  ['Project Gutenberg', 'klasyka w domenie publicznej'],
];
export function replaceTexts(html) {
  for (const [from, to] of TEXT_REPLACEMENTS) html = html.replaceAll(from, to);
  return html;
}

/* funkcje ekranów podmieniane albo opakowywane w play-adapter.js — sha256 tekstu funkcji z artefaktu (wersja 1796306219-18e3).
   null = sprawdzamy tylko, czy funkcja istnieje (opakowanie nie zależy od treści). */
const OVERRIDES = {
  biblioteka: {
    requestOnServer: 'COPY',
    prepare: null,
    renderLib: null,
    readRequests: null,
    writeRequests: null,
    toast: null,
    loadLib: null,
    limMark: null,
  },
  czytanie: { showMsg: null, start: null },
};
const FINGERPRINTS = JSON.parse(readFileSync(join(ROOT, 'scripts', 'fingerprints.json'), 'utf8'));

function fnText(src, name) {
  const re = new RegExp('\\n(?:async )?function ' + name + '\\(');
  const m = re.exec(src);
  if (!m) return null;
  const end = src.indexOf('\n}\n', m.index + 1);
  return end < 0 ? null : src.slice(m.index + 1, end + 2);
}
const sha = (s) => createHash('sha256').update(s).digest('hex');

export function checkOverrides(log = console.warn) {
  let warnings = 0;
  for (const [screen, fns] of Object.entries(OVERRIDES)) {
    const src = readFileSync(join(SRC, 'screens', screen + '.html'), 'utf8');
    for (const [name, mode] of Object.entries(fns)) {
      const t = fnText(src, name);
      if (!t) {
        log(
          `UWAGA: screens/${screen}.html nie ma funkcji ${name}() — play-adapter.js jej potrzebuje.`,
        );
        warnings++;
        continue;
      }
      if (mode === 'COPY') {
        const want = FINGERPRINTS[`${screen}.${name}`];
        const got = sha(t);
        if (want && want !== got) {
          log(
            `UWAGA: ${name}() w screens/${screen}.html zmieniła się w artefakcie — play-adapter.js ma jej kopię z poprawkami Play; nanieś zmiany i zaktualizuj scripts/fingerprints.json (${got}).`,
          );
          warnings++;
        }
      }
    }
  }
  return warnings;
}

/* katalog.json (wyszukiwarka offline, ~5,3 MB) nie jest w repo — generuje go scripts/build-catalog.py z oficjalnego katalogu
   Project Gutenberg (cache w apps/play/.cache). Brak sieci/pythona nie psuje buildu: Biblioteka użyje wtedy małego katalogu
   wbudowanego i wyszukiwarki serwera (ostrzeżenie niżej). EG_SKIP_CATALOG=1 pomija generowanie (testy). */
function ensureCatalog() {
  const out = join(SRC, 'screens', 'katalog.json');
  if (process.env.EG_SKIP_CATALOG === '1') return;
  if (existsSync(out) && statSync(out).size > 1_000_000 && !process.env.EG_REFRESH_CATALOG) return;
  const r = spawnSync('python3', ['-I', join(ROOT, 'scripts', 'build-catalog.py')], {
    stdio: 'inherit',
    timeout: 900_000,
  });
  if (r.status !== 0)
    console.warn('UWAGA: generowanie katalog.json nie powiodło się (kod ' + r.status + ').');
}

export function build() {
  rmSync(DIST, { recursive: true, force: true });
  ensureCatalog();
  cpSync(SRC, DIST, { recursive: true });
  for (const s of SCREENS) {
    const p = join(DIST, 'screens', s + '.html');
    let html = readFileSync(p, 'utf8');
    const i = html.lastIndexOf('</body>');
    if (i < 0) throw new Error(`screens/${s}.html: brak </body>`);
    if (!html.includes('/play-adapter.js')) html = html.slice(0, i) + INJECT + html.slice(i);
    html = replaceTexts(html);
    writeFileSync(p, html);
  }
  const warnings = checkOverrides();
  const kat = join(DIST, 'screens', 'katalog.json');
  if (!existsSync(kat) || statSync(kat).size < 1000) {
    console.warn(
      'UWAGA: brak src/screens/katalog.json (katalog wyszukiwarki ~5,4 MB z artefaktu) — Biblioteka użyje małego katalogu wbudowanego i wyszukiwarki serwera.',
    );
  }
  const voice = buildVoice(DIST);
  for (const f of [
    'eg-core.js',
    'voice.js',
    'play-adapter.js',
    'index.html',
    'data/books/polecane.json',
  ]) {
    if (!existsSync(join(DIST, f))) throw new Error('brak ' + f);
  }
  let sw = null;
  if (existsSync(join(DIST, 'sw.js'))) sw = injectServiceWorker(DIST);
  else console.warn('UWAGA: brak src/sw.js (agent OFFLINE) — build bez service workera.');
  console.log(
    `build: ${DIST}` +
      (sw ? ` · sw ${sw.version} (${sw.count} plików precache)` : '') +
      ` · głos ${voice.version} (${(voice.total / 1048576).toFixed(1)} MiB, ${voice.source})` +
      (warnings ? ` · ostrzeżenia: ${warnings}` : ''),
  );
  return { dist: DIST, sw, warnings, voice };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--print-fingerprints')) {
    const out = {};
    for (const [screen, fns] of Object.entries(OVERRIDES)) {
      const src = readFileSync(join(SRC, 'screens', screen + '.html'), 'utf8');
      for (const [name, mode] of Object.entries(fns))
        if (mode === 'COPY') out[`${screen}.${name}`] = sha(fnText(src, name) || '');
    }
    console.log(JSON.stringify(out, null, 2));
  } else build();
}
