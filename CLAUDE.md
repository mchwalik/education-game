# Education game — instrukcje dla Claude Code

Prywatna aplikacja PWA do nauki angielskiego (B1–C1), interfejs po polsku. Użytkownik czyta książki z Project Gutenberg,
zbiera słówka i utrwala je w 6 grach (Luka, Rozsypanka, Definicja, Podstawienie, Krzyżówka, Pary). Właściciel: Marcin
(nietechniczny — tłumacz prosto, po polsku, bez żargonu).

## Wersja główna (decyzja 09.12.2026)

Główną linią jest strona na Cloudflare Workers: https://eg-batches.eg-marcin.workers.dev (Worker `eg-batches`).
Frontend to `apps/play/` (build w `apps/play/dist`, serwowany jako Workers Static Assets), backend to `services/batches/`.
Artefakt claude.ai „Education game — makiety z uwagami” jest ZAMROŻONYM wzorcem wyglądu i logiki — nie rozwijamy go,
aplikacja ma go odtwarzać. Wersja na Google Play (`apps/android/`) jest wstrzymana (decyzja z 04.12) — nie rozwijać bez prośby.

## Układ repo (npm workspaces)

- `apps/play/` — PWA (strona główna), `apps/web/` — wcześniejszy szkielet PWA, `apps/android/` — TWA (wstrzymane), `apps/tts-lab/` — eksperymenty z mową
- `services/batches/` — Worker `eg-batches` (batche, publiczne API `/p/v1`, MCP `/mcp`), `services/api/` — starszy Worker (D1/R2)
- `packages/` — `contracts` (typy i JSON Schema = źródło prawdy formatów), `core`, `sync`, `tts`
- `pipeline/` — Python, uruchamiany w GitHub Actions (`.github/workflows/book.yml`, `audio.yml`, `audio-batch.yml`)
- `docs/claude/` — decyzje i wymagania Marcina (czytaj przed pracą; nie powtarzaj pytań, na które już odpowiedział)
- `docs/` — `BRIEF.md`, `PLAY.md` (kontrakt i stan z 08.12), `WDROZENIE.md`, zamrożony `docs/mockup/`

Komendy (root): `npm install`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`.
Node 22 (`.nvmrc`), Python 3.13 tylko dla `pipeline/`.

## Twarde ograniczenia produktu

- Aplikacja działa offline (tryb samolotowy) z nagraniami i tekstem pobranymi z góry.
- Audio: Kokoro-82M, MP3 32 kb/s; pierwsze audio ma być gotowe w ok. 1 minutę.
- Model do przygotowania książek: Sonnet 5.5 „lite”; dzienny limit kosztów API: 15 USD (`MAX_USD_PER_DAY`).
- Batche liczone na rozdział (k, potem k+2); moduły komunikują się tylko przez `packages/contracts`.
- Aplikacja publiczna i darmowa, bez kont — dane użytkownika tylko w telefonie.

## Zasady pracy (od Marcina — obowiązują zawsze)

- Przed pracą nad większym zadaniem upewnij się, że rozumiesz wymagania; przy wątpliwościach pytaj. Pytania zadawaj
  pojedynczo, z wadami i zaletami każdej opcji z punktu widzenia użytkownika (nie technicznie).
- Commit i push TYLKO po wyraźnej akceptacji Marcina. Większe zmiany rób na osobnym branchu, żeby dało się wrócić do działającej wersji.
- Nie zmieniaj funkcjonalności, o którą nie poproszono. Nowe uwagi Marcina zapisuj jako wymagania w dokumentacji.
- Dokumentację (`docs/`, `docs/claude/`) aktualizuj na bieżąco razem ze zmianami.
- Przy dużych zadaniach: dziel pracę na równoległych subagentów (jeden koordynator „Chief of Staff” pilnuje, żeby nikt nie czekał bezczynnie).
- Używaj najtańszego modelu, który da radę; droższy tylko za zgodą Marcina. Model Fable — nie używać bez wyraźnej zgody.
- Podawaj tylko zweryfikowane dane; nie zgaduj. Przy zadaniach długich podawaj status (zrobione / w toku / dalej) i zużycie tokenów z rzeczywistych danych.

## Sekrety

Sekrety nie trafiają do repo. `.secrets/` i `.handoff/` są w `.gitignore`. Nie wypisuj zawartości `.secrets/*`, kluczy ani tokenów
w odpowiedziach, logach i commitach. Logowanie do `gh` i `wrangler` — przez przeglądarkę.
