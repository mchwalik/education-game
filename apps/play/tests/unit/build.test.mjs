// Test bez przeglądarki (npm test w CI): build dist/, wstrzyknięcie dodatków Play do ekranów, odciski podmienianych funkcji.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, checkOverrides } from '../../scripts/build.mjs';

test('build: dist z ekranami, rdzeniem i service workerem', () => {
  const r = build();
  for (const s of ['biblioteka', 'czytanie', 'utrwalanie', 'kolekcja']) {
    const html = readFileSync(join(r.dist, 'screens', s + '.html'), 'utf8');
    assert.match(
      html,
      /<script src="\/play-adapter\.js"><\/script>\n<script src="\/offline-badge\.js" defer><\/script>\n<\/body>/,
    );
  }
  assert.ok(existsSync(join(r.dist, 'data', 'books', 'polecane.json')));
  const core = readFileSync(join(r.dist, 'eg-core.js'), 'utf8');
  assert.doesNotMatch(core, /window\.claude\.use|claude\.use\(/);
  assert.match(core, /X-EG-Device/);
  const index = readFileSync(join(r.dist, 'index.html'), 'utf8');
  assert.doesNotMatch(index, /<script[^>]+(uwagi|h2c)/);
  if (r.sw) assert.match(readFileSync(join(r.dist, 'sw.js'), 'utf8'), new RegExp(r.sw.version));
  // uwagi głosowe: moduł w powłoce, oba pliki w precache (zrzut działa też offline)
  assert.match(index, /<script src="\/notes\.js" defer><\/script>/);
  if (r.sw) {
    const sw = readFileSync(join(r.dist, 'sw.js'), 'utf8');
    assert.match(sw, /"\/notes\.js"/);
    assert.match(sw, /"\/h2c\.js"/);
  }
});

test('odciski funkcji ekranów podmienianych przez play-adapter.js są aktualne', () => {
  const warnings = [];
  assert.equal(
    checkOverrides((m) => warnings.push(m)),
    0,
    warnings.join('\n'),
  );
});

test('dist: żadnej wzmianki „Gutenberg” w tekstach widocznych dla użytkownika (znak towarowy)', () => {
  const r = build();
  const files = [
    'index.html',
    'privacy.html',
    'manifest.webmanifest',
    'eg-core.js',
    'play-adapter.js',
    'offline-badge.js',
    ...['biblioteka', 'czytanie', 'utrwalanie', 'kolekcja', 'info'].map((s) => `screens/${s}.html`),
  ];
  for (const f of files) {
    const stripped = readFileSync(join(r.dist, f), 'utf8')
      .replace(/<!--[\s\S]*?-->/g, '') // komentarze HTML
      .replace(/\/\*[\s\S]*?\*\//g, '') // komentarze blokowe JS/CSS
      .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1') // komentarze liniowe JS
      .replace(/gutenberg:/gi, 'id:') // identyfikatory techniczne gutenberg:45
      .replace(/https?:\/\/\S*gutenberg\S*/gi, ''); // adresy URL
    assert.doesNotMatch(stripped, /gutenberg/i, `${f}: nazwa widoczna dla użytkownika`);
  }
});
