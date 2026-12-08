import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.wrangler/**',
      '**/coverage/**',
      '**/playwright-report/**',
      '**/test-results/**',
      '**/.venv/**',
      '**/public/ort/**',
      '**/public/misaki/**',
      'docs/mockup/**',
      'pipeline/**',
      // pliki artefaktu claude.ai (dokładne kopie publikowanych plików, własne testy Playwright w artifact-kokoro/test)
      'artifact-kokoro/**',
      // PWA: przeglądarkowy JS bez typów (tak jak artefakt) — kontrolują go testy apps/play, nie ESLint
      'apps/play/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
  },
  {
    // deklaracje środowiska (np. rozszerzanie Env w Cloudflare Workers) bywają puste z założenia
    files: ['**/*.d.ts'],
    rules: { '@typescript-eslint/no-empty-object-type': 'off' },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
    },
  },
  prettier,
);
