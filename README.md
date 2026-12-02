# Education game

Prywatna aplikacja (PWA) do nauki angielskiego na poziomie B1–C1, z interfejsem po polsku.
Użytkownik czyta książki z Project Gutenberg (pierwsza: #45 „Anne of Green Gables”), zapisuje
słówka do kolekcji, a potem utrwala je w sześciu grach: Luka, Rozsypanka, Definicja,
Podstawienie, Krzyżówka, Pary. Aplikacja działa offline i synchronizuje dane między telefonem
a komputerem przez własne API.

> Etap: **szkielet infrastruktury** — bez ekranów aplikacji i logiki gier.

## Układ monorepo (npm workspaces)

```
apps/web/             PWA (Vite + TypeScript) — na razie pusty szkielet
apps/tts-lab/         eksperymenty z syntezą mowy
packages/contracts/   wspólne typy TypeScript + JSON Schema (źródło prawdy formatów)
packages/tts/         synteza mowy Kokoro-82M w przeglądarce (kokoro-js)
services/api/         Cloudflare Worker + D1 + R2 (synchronizacja, paczki książek)
pipeline/             Python (GitHub Actions) — przygotowanie paczki książki
docs/                 brief i zamrożony mockup (docs/mockup)
```

## Moduły i właściciele

| katalog                                                                                 | właściciel (agent) |
| --------------------------------------------------------------------------------------- | ------------------ |
| `/` (konfiguracja roota, README, CONTRIBUTING), `apps/web/`, `.github/workflows/ci.yml` | REPO               |
| `packages/contracts/`                                                                   | CONTRACTS          |
| `services/api/`                                                                         | API                |
| `pipeline/`, `.github/workflows/book.yml`                                               | PIPELINE           |
| `packages/tts/`, `apps/tts-lab/`                                                        | TTS                |
| `docs/`                                                                                 | koordynator        |

## Uruchomienie lokalne

Wymagania: Node 22 (`.nvmrc`), Python 3.13 (tylko dla `pipeline/`), Google Chrome (testy Playwright).

```bash
npm install            # instaluje wszystkie workspace'y
npm run lint           # ESLint + Prettier (sprawdzenie)
npm run typecheck      # tsc --noEmit w workspace'ach
npm test               # testy jednostkowe (Vitest) we wszystkich workspace'ach
npm run build          # build workspace'ów
npm run test:e2e       # testy Playwright (apps/web; Chrome z /usr/bin/google-chrome lub CHROME_PATH)

npm run dev --workspace @eg/web   # serwer deweloperski PWA
npm run format                    # Prettier --write
```

Skrypty roota używają `--if-present`, więc workspace'y bez danego skryptu są pomijane.
Moduły mają własne `README.md` z opisem uruchomienia i wymaganych sekretów.

## Zasady

- **Mockup w `docs/mockup` jest zamrożonym wzorcem** wyglądu i logiki — nie zmieniamy go; aplikacja
  ma go odtwarzać, a nie wymyślać od nowa.
- Moduły komunikują się wyłącznie przez `packages/contracts`.
- W repozytorium nie ma sekretów; zob. [CONTRIBUTING.md](CONTRIBUTING.md).
