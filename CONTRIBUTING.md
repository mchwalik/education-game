# Zasady współpracy

## Modułowość

- Każdy moduł ma własny katalog i własnego właściciela (tabela w [README.md](README.md)).
  Nie edytujemy cudzych katalogów — potrzebę zgłaszamy właścicielowi (issue / opis w PR).
- Moduły komunikują się **tylko przez `packages/contracts`** (typy TypeScript i JSON Schema).
  Żadnych importów z wnętrza innego modułu ani ukrytych założeń o formacie danych; zmiana
  formatu = zmiana kontraktu (z podniesieniem `schema_version`).
- Każdy moduł ma własne `README.md` (po polsku): co to jest, jak uruchomić, jak testować,
  jakich sekretów wymaga wdrożenie — oraz testy uruchamiane jedną komendą.
- Mockup w `docs/mockup` jest zamrożonym wzorcem — nie zmieniamy go.

## Gałęzie i PR

- Jedna gałąź na moduł: `mod/<nazwa>` (np. `mod/api`, `mod/pipeline`, `mod/web`).
- Zmiany trafiają do `main` wyłącznie przez Pull Request z **zielonym CI**
  (lint, typecheck, testy jednostkowe, Playwright, pytest dla `pipeline/`).
- Commity małe i opisowe; przed PR: `npm run lint && npm run typecheck && npm test`.

## Sekrety

- **Żadnych sekretów w repozytorium** — kluczy API, tokenów, haseł, `.dev.vars`, plików `.env`
  (są w `.gitignore`, ale to nie zwalnia z uwagi).
- Sekret czytamy ze zmiennej środowiskowej: w Cloudflare przez `wrangler secret`, w GitHub
  Actions przez `secrets.*`. Testy działają na atrapach (mock), nigdy na prawdziwych kluczach.
- Podejrzenie wycieku = natychmiastowa rotacja klucza, nie samo usunięcie commita.
