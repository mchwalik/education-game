# Education game — przewodnik wdrożenia (dla Marcina)

Stan: 02.12.2026. Wszystkie liczby i kroki pochodzą z README modułów, z plików `wrangler.toml` / `book.yml` / `package.json`
albo z dokumentacji pobranej 02.12.2026 (adres przy każdym twierdzeniu; lista źródeł na końcu). Czego nie potwierdziliśmy — oznaczone **„nieustalone”**.

Zasada: **Claude robi wszystko, co się da** (przeglądarka Marcina z jego zalogowanymi kontami + terminal w podłączonym folderze).
Marcin robi tylko to, czego Claude zrobić nie może: konta, hasła/2FA, zgody, karta, klucz API i token GitHub (wklejane do skryptu, nie do czatu).

## Szacunek liczby kroków (policzone z list poniżej, nie z zegara)

| kto                           | kroki                                          | gdzie                  |
| ----------------------------- | ---------------------------------------------- | ---------------------- |
| Marcin                        | **11** (w tym 2 decyzje i 1 test na telefonie) | część A, kroki M1–M11  |
| Claude — przeglądarka Marcina | **8**                                          | część B1, kroki P1–P8  |
| Claude — terminal na Macu     | **11**                                         | część B2, kroki T1–T11 |
| Claude — weryfikacja          | **6**                                          | część B3, kroki V1–V6  |

Nie podajemy czasu: część kroków czeka na zewnętrzne zdarzenia (weryfikacja konta, przebieg Actions), których nie mierzyliśmy.

## Kolejność wykonania (skrót)

M1–M5 (konta) → T1–T3 (repo, logowanie) → P1 → T4–T8 (zasoby, deploy Workera) → P2–P4 (Access) → **M9 (skrypt sekretów)** →
T9–T11 (Pages) → P5–P8 → V1–V6 → M11 (telefon).
Numeracja kroków w częściach A/B jest stała (do odhaczania); powyższa kolejność mówi, w jakiej sekwencji je wykonywać.

---

## Część A — co robi Marcin (lista kontrolna)

- [ ] **M1. GitHub: konto + połączenie z claude.ai.** Zaloguj się (hasło/2FA) i połącz konto GitHub z claude.ai (zgoda OAuth), żeby Claude mógł założyć prywatne repo i wypchnąć kod.
      Jeśli Claude pcha z Maca przez `gh`: w Terminalu `gh auth login` i zatwierdź kod w przeglądarce (zgoda OAuth).
- [ ] **M2. Cloudflare: konto** (https://dash.cloudflare.com/sign-up) + włączenie 2FA (zalecenie dokumentacji: https://developers.cloudflare.com/cloudflare-one/setup/).
- [ ] **M3. Zero Trust: wybór nazwy zespołu i plan Free.** Dokumentacja: nazwę zespołu wybiera się na ekranie startowym Zero Trust, a „wybór planu i **podanie danych płatniczych jest wymagane także dla planu Free** (nie jest pobierana opłata)” — https://developers.cloudflare.com/cloudflare-one/setup/. Nazwa daje adres `<nazwa>.cloudflareaccess.com` (to `ACCESS_TEAM_DOMAIN`).
- [ ] **M4. R2: subskrypcja.** Dokumentacja R2: „potrzebne konto z subskrypcją R2 — dokończ proces zakupowy (checkout)”, R2 ma darmowy miesięczny limit, rozliczenie za użycie ponad limit — https://developers.cloudflare.com/r2/get-started/. **Czy wymagana jest karta przy samej aktywacji R2: nieustalone** (README API też tak oznacza; changelog z 25.11.2026 mówi tylko, że aktywacja z CLI wymaga profilu rozliczeniowego z metodą płatności: https://developers.cloudflare.com/changelog/post/2026-11-25-activate-pay-as-you-go-cli-mcp/). W praktyce: miej kartę pod ręką przy M3 i M4.
- [ ] **M5. Domena w Cloudflare — decyzja.** Aplikacja Access typu „self-hosted” wymaga domeny aktywnej w Cloudflare („An active domain on Cloudflare”, https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/). README API zaleca podomenę typu `eg.twojadomena.pl` i PWA+API pod jednym hostem (bez CORS). **Czy Marcin ma domenę: nieustalone.** Bez domeny zostaje wariant `workers.dev` + „Protect this Worker behind Access” (https://developers.cloudflare.com/workers/configuration/cloudflare-access/), ale wtedy PWA (`*.pages.dev`) i API są na różnych originach → potrzebny CORS i osobna konfiguracja preflightów Access (**nieustalone**, README API). Powiedz Claude’owi: mam domenę X / nie mam.
- [ ] **M6. Anthropic: konto w Claude Console** (https://platform.claude.com/) i **utworzenie klucza API** na https://platform.claude.com/settings/keys (instrukcja: https://platform.claude.com/docs/en/get-api-key). Przy tworzeniu wybierasz „Expires” (czas ważności klucza) — **po wygaśnięciu pipeline przestanie działać**, a ustawienia nie da się zmienić później; skopiuj klucz od razu (Console pokazuje go raz). Klucza nie wklejaj do czatu — tylko do skryptu (M9). **Czy Console wymaga wcześniejszego doładowania/karty do pierwszego wywołania API: nieustalone** (nie znaleźliśmy tego w pobranych stronach).
- [ ] **M7. Token GitHub do `repository_dispatch`.** GitHub → Settings → Developer settings → Fine-grained personal access tokens, ograniczony **tylko do repo Education game**. Wymagane uprawnienie: **Contents: Read and write** (dokumentacja GitHub przypisuje `POST /repos/{owner}/{repo}/dispatches` do uprawnienia „Contents”, write: https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens). README API zaznacza to jako „nieustalone, sprawdź przy tworzeniu tokenu” — zweryfikowane powyżej, ale test V4 to potwierdzi (błąd 502 = za słaby token). Token wklej tylko do skryptu (M9).
- [ ] **M8. Zgody „Allow” w przeglądarce** przy `wrangler login` (krok T3), przy ewentualnym logowaniu Claude’a do paneli (hasło/2FA/kody — Marcin wpisuje sam) i przy akceptacji regulaminów (Cloudflare, Anthropic, GitHub).
- [ ] **M9. Uruchom jeden skrypt w Terminalu na Macu** (w katalogu repozytorium): `bash docs/setup-secrets.sh`.
      Skrypt (nic nie wypisuje, wartości idą przez stdin): sam wygeneruje `PIPELINE_TOKEN` (`openssl rand -hex 32`) i ustawi go w GitHubie i w Workerze naraz; zapyta (ukryte wpisywanie) o **klucz Anthropic** i **token GitHub z M7**;
      nietajne wartości (`ACCESS_AUD`, `ACCESS_TEAM_DOMAIN`, `API_BASE_URL`) Claude poda w gotowej komendzie jako zmienne środowiskowe. Można uruchamiać wielokrotnie (pomija istniejące; `--rotate NAZWA` wymusza nową wartość; `--dry-run` tylko sprawdza).
      Uruchamiaj dopiero po kroku T8 (Worker wdrożony) i P3 (jest AUD).
- [ ] **M10. Decyzja: model Claude (`EG_LLM_MODEL`) i budżet tokenów (`EG_TOKEN_BUDGET`).** README pipeline: bez modelu prawdziwy przebieg odmawia startu (placeholder `DO-USTALENIA-PRZEZ-MARCINA`). Lista modeli: https://platform.claude.com/docs/en/about-claude/models/overview. Wybór wymaga próby na kilku rozdziałach (jakość tłumaczeń i glos kontekstowych vs. koszt) — Claude może uruchomić próbę na rozdziałach 1–2 po Twojej zgodzie na koszt. Podaj Claude’owi nazwę modelu; on wpisze ją jako zmienną repozytorium (P1). Tryb `sync` vs `batch`: workflow domyślnie `batch` (tańszy wg dokumentacji, pierwszy rozdział po zakończeniu pierwszej partii).
- [ ] **M11. Test tts-lab na telefonie** (Android + Chrome, WiFi): kroki 1–6 z README tts-lab — patrz V6.

Poza tym: **zgoda na koszt pierwszego prawdziwego przebiegu #45** (V4) — to część M10.

---

## Część B — co robi Claude

### B1. Przez przeglądarkę Marcina (zalogowane konta)

- [ ] **P1. GitHub — ustawienia repo.** Zmienne repozytorium (Settings → Secrets and variables → Actions → Variables): `EG_LLM_MODEL` (z M10); opcjonalnie `EG_LLM_MODE`, `EG_TOKEN_BUDGET`, `EG_PRICE_INPUT_PER_MTOK`, `EG_PRICE_OUTPUT_PER_MTOK` (dokładnie te, które czyta `book.yml`). Sekrety ustawia M9, nie Claude.
- [ ] **P2. GitHub — ochrona gałęzi `main`** (po pierwszym pushu T1!). Wymagaj PR i zielonych sprawdzeń CI o nazwach z `ci.yml`: „Node (lint, typecheck, testy)”, „Playwright (apps/web)”, „Python (pipeline)” (CONTRIBUTING.md: zmiany tylko przez PR z zielonym CI). **Dostępność ochrony gałęzi/rulesetów w prywatnym repo na darmowym koncie osobistym: nieustalone** — dokumentacja wprost wymienia ograniczenia tylko dla „branch restrictions” (https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches); jeśli panel jej nie oferuje, krok można pominąć (nie blokuje wdrożenia).
- [ ] **P3. Cloudflare Zero Trust — Access dla Workera.** Zero Trust → Access controls → Applications → Create new application → Self-hosted → Add public hostname (hostname Workera, np. `eg.twojadomena.pl`); polityka **Allow** z regułą „Emails” = e-mail Marcina (aplikacje Access są domyślnie „deny”). Skopiować **Application Audience (AUD) Tag** → to `ACCESS_AUD`. Źródło: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/. (Wariant bez domeny: Workers & Pages → Worker → zakładka Access → „Protect this Worker behind Access”, https://developers.cloudflare.com/workers/configuration/cloudflare-access/; skąd wziąć AUD w tym wariancie — **nieustalone**, sprawdzić w Zero Trust → Applications.)
- [ ] **P4. Access dla pipeline’u (GitHub Actions nie przejdzie logowania) — patrz „Niespójność N1”.** Dwie drogi:
      (a) **Service token** (Service credentials → Service Tokens; Client Secret widoczny tylko raz; token ma **datę ważności** wybieraną przy tworzeniu) + druga polityka z akcją **Service Auth**; klient wysyła `CF-Access-Client-Id` i `CF-Access-Client-Secret` (https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/). **Wymaga zmiany kodu pipeline’u** (upload.py nie wysyła tych nagłówków) — decyzja koordynatora.
      (b) **Osobna aplikacja Access dla ścieżek pipeline’u z polityką Bypass** (`/v1/books/*/manifest`, `/v1/books/*/chapters/*`, `/v1/books/*/status`): przy kilku regułach na wspólnej ścieżce „bardziej szczegółowa wygrywa” a gwiazdka w środku ścieżki obejmuje wiele segmentów (https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/). Worker i tak odrzuca żądania bez `Authorization: Bearer <PIPELINE_TOKEN>` (401, „fail closed”, README API), a `GET .../manifest` i `GET .../chapters/:n` bez JWT użytkownika też zwróci 401. **Nie sprawdzone na prawdziwym koncie — nieustalone**, w tym zachowanie wzorca przy `gutenberg%3A45` w ścieżce. Wymaga akceptacji Marcina jako decyzji bezpieczeństwa.
- [ ] **P5. Access dla Pages (`apps/tts-lab`, `apps/web`).** Pages → projekt → Settings → General → „Enable access policy” chroni tylko adresy podglądu; aby zabezpieczyć także `*.pages.dev` trzeba w aplikacji Access usunąć `*` z pola Subdomain, a potem ponownie włączyć politykę dla podglądów (https://developers.cloudflare.com/pages/platform/known-issues/#enable-access-on-your-pagesdev-domain, https://developers.cloudflare.com/pages/configuration/preview-deployments/). Polityka: Allow + e-mail Marcina.
      Uwaga: dokumentacja Pages mówi, że dla nowych statycznych stron zaleca się dziś **Workers Static Assets** (https://developers.cloudflare.com/pages/get-started/direct-upload/); README tts-lab i `public/_headers` zakładają Pages — trzymamy się Pages, a zmianę traktujemy jako opcję.
- [ ] **P6. Anthropic Console — limit wydatków.** https://platform.claude.com/settings/spend-limits → „Set limit/Adjust limit” przy „Monthly spend limit”; limit nie może przekraczać limitu poziomu (tier) konta (https://platform.claude.com/docs/en/api/rate-limits). Po osiągnięciu limitu API zwraca HTTP 400 z komunikatem „You have reached your specified API usage limits…” — pipeline zgłosi wtedy błąd importu. **Kwotę limitu ustala Marcin** (nie podajemy liczb z pamięci).
- [ ] **P7. Cloudflare — sprawdzenie R2 i D1 w panelu** po T4–T5 (bucket i baza widoczne, migracja zastosowana).
- [ ] **P8. Cloudflare — alert wygasania service tokenu** (jeśli wybrano P4a): powiadomienie na tydzień przed wygaśnięciem (https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/).

### B2. Przez terminal na Macu (podłączony folder)

Komendy z README modułów; nazwy skryptów npm sprawdzone w `package.json` (tabela na końcu).

- [ ] **T1. Git → prywatne repo → push.** Repozytorium lokalne już ma commity (gałąź `main`, brak remote). `gh repo create <nazwa> --private --source=. --remote=origin --push` (lub przez przeglądarkę + `git push -u origin main`). W repo nie ma sekretów (`.gitignore` wyklucza `.dev.vars`, `.env*`, `secrets/`).
- [ ] **T2. Sprawdzenie lokalne:** `npm install`, potem `npm run lint && npm run typecheck && npm test` (skrypty roota istnieją; Node 22 z `.nvmrc`).
- [ ] **T3. `cd services/api && npx wrangler login`** — Marcin klika „Allow”. Jeśli terminal działa w maszynie wirtualnej i przekierowanie `localhost` się nie uda: `npx wrangler login --device` (OAuth Device Authorization Grant) albo `--browser=false` i ręczne wklejenie adresu (https://developers.cloudflare.com/workers/wrangler/commands/general/#login).
- [ ] **T4. Baza D1:** `npx wrangler d1 create eg-db` → wpisać zwrócone `database_id` w `services/api/wrangler.toml` (obecnie zerowy UUID zastępczy). Uwaga: komenda może zaproponować automatyczne dopisanie bindingu do konfiguracji (https://developers.cloudflare.com/d1/get-started/) — odmówić albo usunąć duplikat `[[d1_databases]]`.
- [ ] **T5. Bucket R2:** `npx wrangler r2 bucket create eg-bucket` (nazwa zgodna z `wrangler.toml`; wymaga aktywnego R2 z M4).
- [ ] **T6. `wrangler.toml`:** ustawić `APP_ORIGIN` (pełny origin PWA; obecnie `https://eg.example.invalid`; przy tym samym hoście można zostawić pusty — wtedy brak CORS) i dodać trasę/domenę Workera (https://developers.cloudflare.com/workers/configuration/cloudflare-access/ opisuje Custom Domain). **Mechanizm „PWA i API pod jednym hostem” nie jest opisany w README — nieustalone** (patrz „Niespójność N6”).
- [ ] **T7. Migracje na produkcji:** `npx wrangler d1 migrations apply DB --remote` (README API; dokumentacja d1 przyjmuje nazwę lub binding, flaga `--remote`: https://developers.cloudflare.com/d1/wrangler-commands/). W `package.json` jest tylko `migrate:local`.
- [ ] **T8. Wdrożenie Workera:** `npx wrangler deploy`. Nie ustawiać `DEV_BYPASS_AUTH` na produkcji. Sekrety jeszcze puste → Worker odpowiada 503 na endpointach chronionych („fail closed”) — to normalne do czasu M9.
- [ ] **T9.** (Po M9) kontrola nazw sekretów: `gh secret list --repo <repo>` i `cd services/api && npx wrangler secret list` — tylko nazwy.
- [ ] **T10. Pages: tts-lab.** `npm run build -w @eg/tts-lab` (kopiuje słowniki misaki i wasm, potem `tsc` i `vite build`), `npx wrangler pages project create <nazwa-projektu>` (dokumentacja podaje: nazwa i gałąź produkcyjna, jeśli nie podano flag, są pytane interaktywnie), `npx wrangler pages deploy apps/tts-lab/dist --project-name <nazwa-projektu>` (https://developers.cloudflare.com/pages/get-started/direct-upload/, https://developers.cloudflare.com/workers/wrangler/commands/pages/). Plik `public/_headers` (COOP/COEP) trafi do `dist/`, co włącza wielowątkowy WASM.
- [ ] **T11. Pages: apps/web** (`npm run build -w @eg/web`, deploy jak wyżej). `apps/web` to na razie pusty szkielet — wdrażamy dla kompletu infrastruktury.

### B3. Weryfikacja

- [ ] **V1. Zdrowie API.** README zaleca `curl https://<host>/v1/health`, ale przy włączonym Access `curl` bez logowania zwróci stronę logowania (README: „to dobrze”). Dlatego Claude otwiera `https://<host>/v1/health` w przeglądarce Marcina (zalogowanej) — oczekiwane `{ok, service, time}` (Worker sprawdza też D1). Dodatkowo `curl -i` bez logowania ma pokazać przekierowanie/blokadę Access (dowód, że bramka działa).
- [ ] **V2. Lista książek:** po zalogowaniu `/v1/books` → `{"books":[]}`.
- [ ] **V3. Bramki:** `PUT /v1/books/x/manifest` bez nagłówków Access jest blokowane przez Access; z dostępem, ale bez Bearera — 401 z Workera (README API, krok 9). Wynik zależy od wyboru P4a/P4b.
- [ ] **V4. Próba bez kosztów:** w GitHub → Actions → workflow „book” → „Run workflow”: `book_id=gutenberg:45`, `chapters=1-2`, `mock=true`, `upload=false` (domyślne wartości `workflow_dispatch`; `mock` = atrapa modelu, bez Claude API). Oczekiwane: zielony przebieg, artefakt `book.json` + `report.json`, podsumowanie w zakładce przebiegu. Workflow z `repository_dispatch` działa tylko z gałęzi domyślnej — `book.yml` musi być już na `main`.
- [ ] **V5. Dodanie książki #45 end-to-end** (po M10 i zgodzie na koszt): `POST /v1/books` z `{"book_id":"gutenberg:45","title":"Anne of Green Gables"}` — Claude wysyła to z konsoli zalogowanej karty przeglądarki (ciasteczko Access), bo `apps/web` nie ma jeszcze ekranów. Oczekiwane: 202; w Actions startuje workflow „book” (`mock=false`, `upload=true`); status książki w `GET /v1/books/gutenberg:45` przechodzi `queued`→`importing`→`ready`, rośnie `chapters_ready` (z 38 rozdziałów, liczby kanoniczne z BRIEF), po końcu zdarzenie `import_done`, a `GET /v1/books/gutenberg:45/package` zwraca manifest (`GET /v1/books/gutenberg:45/manifest`) i rozdziały (`.../chapters/:n`). Błąd 502 = dispatch nie przeszedł (zły/za słaby `GITHUB_DISPATCH_TOKEN` lub `GITHUB_REPO`); błąd 400 od Anthropic = limit wydatków (P6) lub brak modelu/klucza.
- [ ] **V6. tts-lab:** Claude otwiera adres Pages w przeglądarce i sprawdza, że strona się ładuje (bez błędów konsoli). Test na telefonie (M11) wg README tts-lab: telefon musi mieć **https**; (1) Chrome na Androidzie, WiFi; (2) „Pobierz model” (auto: q8 ≈ 92 MB); (3) „Generuj 10 zdań”; (4) posłuchaj zdań, dotknij kilku słów; (5) sekcja „Homografy” — oceń uchem auto vs ręcznie; (6) „Kopiuj wyniki (JSON)” i wklej do rozmowy. Najlepiej powtórzyć z WebGPU/WASM i q8/q4f16.

---

## Tabela zgodności nazw sekretów: Worker ↔ GitHub

Źródła: `services/api/wrangler.toml` (komentarz „Sekrety”) i `services/api/src/env.ts`; `.github/workflows/book.yml` (`secrets.*`, `vars.*`); `pipeline/eg_pipeline/config.py`.

| nazwa                                                                                   | Worker (`wrangler secret put`) | GitHub (`gh secret set` / zmienna) | zgodność                                         | skąd wartość      | kto ustawia                |
| --------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------- | ------------------------------------------------ | ----------------- | -------------------------- |
| `PIPELINE_TOKEN`                                                                        | tak                            | secret                             | **zgodne — ta sama wartość w obu**               | generuje skrypt   | M9 (skrypt, oba naraz)     |
| `ANTHROPIC_API_KEY`                                                                     | nie                            | secret                             | zgodne (czyta `pipeline/llm.py`)                 | konsola Anthropic | M9                         |
| `API_BASE_URL`                                                                          | —                              | secret                             | zgodne (book.yml + config.py); bez końcowego `/` | adres Workera     | M9 (wartość podaje Claude) |
| `GITHUB_DISPATCH_TOKEN`                                                                 | tak                            | nie                                | zgodne                                           | token GitHub (M7) | M9                         |
| `GITHUB_REPO`                                                                           | tak (`wlasciciel/repo`)        | nie                                | zgodne (wrangler.toml: „sekret/zmienna”)         | z `git remote`    | M9 (automatycznie)         |
| `ACCESS_AUD`                                                                            | tak                            | nie                                | zgodne                                           | Access (P3)       | M9 (wartość podaje Claude) |
| `ACCESS_TEAM_DOMAIN`                                                                    | tak                            | nie                                | zgodne                                           | Zero Trust (M3)   | M9 (wartość podaje Claude) |
| `EG_LLM_MODEL`                                                                          | —                              | **variable**                       | zgodne (book.yml `vars.`)                        | decyzja M10       | P1                         |
| `EG_LLM_MODE`, `EG_TOKEN_BUDGET`, `EG_PRICE_INPUT_PER_MTOK`, `EG_PRICE_OUTPUT_PER_MTOK` | —                              | variable (opcjonalnie)             | zgodne                                           | decyzja M10       | P1                         |
| `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET` (nazwy robocze)                       | —                              | **brak w book.yml i w kodzie**     | **NIESPÓJNE (N1)**                               | service token     | —                          |

---

## Wykryte niespójności (do decyzji koordynatora / właścicieli modułów)

- **N1 (blokujące przy P4a).** README API (kroki 6–7) mówi, że pipeline wysyła `CF-Access-Client-Id` i `CF-Access-Client-Secret` ORAZ Bearer, i każe wpisać Client ID/Secret jako sekrety GitHub. **`book.yml` nie przekazuje takich sekretów, a `pipeline/eg_pipeline/upload.py` wysyła wyłącznie `Authorization: Bearer …`** (README pipeline też opisuje tylko Bearera). Przy Access na całym hoście upload i statusy z Actions zostaną zablokowane. Potrzeba od PIPELINE: obsługa dwóch dodatkowych nagłówków i sekretów w `book.yml` — albo wybór wariantu P4b (Bypass dla ścieżek pipeline’u).
- **N2.** README API: Access „Allow” + „Service Auth” traktuje jako niezweryfikowane („nieustalone”); my też nie sprawdzaliśmy na koncie. Dodatkowo service token ma datę ważności (dokumentacja) — po wygaśnięciu pipeline padnie bez wyraźnej przyczyny.
- **N3.** `book.yml` przekazuje do pipeline’u tylko 5 zmiennych `EG_*` (`MODEL`, `MODE`, `TOKEN_BUDGET`, `PRICE_INPUT/OUTPUT`); pozostałe z tabeli konfiguracji README pipeline (`EG_SENTENCES_PER_REQUEST`, `EG_LLM_MAX_TOKENS`, `EG_GAMES_PER_CHAPTER`, `EG_BATCH_DISCOUNT`, `EG_BATCH_POLL_SECONDS`, `EG_BATCH_TIMEOUT_SECONDS`) nie da się ustawić z poziomu GitHub Variables bez zmiany workflow — działają wartości domyślne.
- **N4 (rozwiązane 02.12.2026).** Wersje Pythona i akcji ujednolicone: `ci.yml` i `book.yml` używają Pythona 3.13 oraz `checkout@v7`, `setup-python@v7`, `setup-node@v7`, `cache@v6`, `upload-artifact@v7` (tagi sprawdzone `git ls-remote` na github.com/actions/\*).
- **N5.** Brak skryptów npm do produkcyjnych migracji i wdrożenia (`services/api/package.json` ma `dev`, `migrate:local`, `typecheck`, `test`, `build:dry`) — używa się `npx wrangler …` wprost, zgodnie z README API. To nie błąd, tylko brak skrótu.
- **N6.** README API zaleca PWA i API pod jednym originem, ale nie opisuje mechanizmu (Pages + trasa Workera na tym samym hoście?). **Nieustalone**; bez tego potrzebny CORS (`APP_ORIGIN`) i konfiguracja preflightów Access (też nieustalone).
- **N7.** `wrangler.toml` zawiera wartości zastępcze, które trzeba podmienić przed wdrożeniem: `database_id` (zerowy UUID), `APP_ORIGIN` (`https://eg.example.invalid`).
- **N8.** Dokumentacja Cloudflare dla nowych statycznych stron zaleca Workers Static Assets zamiast Pages; README tts-lab i `_headers` zakładają Pages.

Zgodne bez uwag: nazwy binding/zasobów (`DB`, `BUCKET`, `eg-db`, `eg-bucket`, Worker `eg-api`), flagi CLI pipeline’u (`run --book --mock --chapters --out --upload`, `models`, `verify`), typ zdarzenia `import_book` (github.ts ↔ book.yml), `client_payload.book_id`, nazwy skryptów npm (tabela niżej).

## Co może pójść nie tak (z sekcji „nieustalone” README modułów)

1. **Limit CPU Workera 10 ms na żądanie (plan Free).** Koszt weryfikacji JWT RS256 nie był mierzony. Objaw: błąd 1102. Rozwiązanie: Workers Paid („$5 za miesiąc plus użycie” wg changelogu https://developers.cloudflare.com/changelog/post/2026-11-25-activate-pay-as-you-go-cli-mcp/).
2. **Karta przy R2 / Zero Trust.** Zero Trust Free wymaga danych płatniczych (dokumentacja); R2 wymaga subskrypcji w „checkout”; czy samej karty — nieustalone.
3. **Uprawnienia tokenu `repository_dispatch`.** Klasyczny: scope `repo`; fine-grained: Contents write (dokumentacja GitHub, adres w M7). Objaw: 502 przy `POST /v1/books`.
4. **Układ Access + service token** nie zweryfikowany na koncie (N1, N2); limit liczby aplikacji Access w planie Free i limity zapytań o klucze Access — nieustalone.
5. **CORS/preflight przy osobnych originach** — nieustalone (N6).
6. **Zapisy D1:** pomiar emulatora = 4 wiersze na zdarzenie (≈25 000 zdarzeń na dobę przy limicie 100 000 zapisów/dobę); produkcyjne rozliczenie — nieustalone. Obserwować panel D1 pierwsze dni.
7. **Model Claude i koszt.** `EG_LLM_MODEL` to placeholder; ceny nie są w kodzie (raport kosztu pokazuje tokeny, kwotę dopiero po ustawieniu cen). Limit wydatków w Console zatrzyma przebieg błędem 400. Klucz API ma datę wygaśnięcia.
8. **Walidatory gier 3 (Definicja) i 4 (Podstawienie)** to atrapy (`validated=false`) — po wdrożeniu aplikacja nie ma z czego losować tych gier (README pipeline). Prompty `enrich-v1` nie były stroione na prawdziwym modelu.
9. **GitHub Actions w prywatnym repo:** zużywa miesięczny pakiet minut wg planu konta (https://docs.github.com/en/actions/concepts/billing-and-usage); workflow ma `timeout-minutes: 240`. Ile minut zużyje pełne #45 — nieustalone (pomiar `--mock` dla całej książki dał tylko rozmiar paczki ≈16,6 MiB, nie czas na runnerze). Paczka rośnie przy każdym uploadzie częściowym — `--upload-every` to łagodzi.
10. **TTS na telefonie:** brak pomiarów WebGPU i telefonu (sandbox: RTF 3–4 na WASM 1 wątek, zaszumiony). RTF > ~1 przy ciągłym czytaniu → plan awaryjny (komputer generuje audio, `PUT /v1/audio/…`; format audio — nieustalony). Czy Access przed Pages nie psuje nagłówków COOP/COEP (wielowątkowy WASM) — nieustalone, sprawdzi V6.
11. **Ochrona gałęzi w prywatnym repo na darmowym koncie** — nieustalone (P2).
12. **Terminal w wirtualnej maszynie:** `wrangler login` z przekierowaniem na `localhost` może nie dojść do przeglądarki Maca → `--device` (T3).

## Zgodność komend z plikami (zweryfikowane)

| komenda z README                                                                                                                                     | źródło w repo                                                                                                                       | wynik                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `npm install / lint / typecheck / test / build / test:e2e / format`                                                                                  | `package.json` (root)                                                                                                               | są                                       |
| `npm run dev --workspace @eg/web`                                                                                                                    | `apps/web/package.json` (`dev`)                                                                                                     | jest                                     |
| `npm run dev / migrate:local / typecheck / test` (`@eg/api`)                                                                                         | `services/api/package.json`                                                                                                         | są; brak `migrate:remote`, `deploy` (N5) |
| `npm run build -w @eg/tts-lab`, `dev`, `test:e2e`, `measure`                                                                                         | `apps/tts-lab/package.json` (`predev`/`prebuild` kopiują zasoby)                                                                    | są                                       |
| `python -m eg_pipeline run --book 45 --mock --chapters 1-2 --out out/book`, `models`, `verify --book 45`, `--upload`                                 | `pipeline/eg_pipeline/cli.py`                                                                                                       | są                                       |
| `wrangler d1 create eg-db`, `r2 bucket create eg-bucket`, `d1 migrations apply DB --remote`, `secret put`, `secret list`, `deploy`, `login --device` | dokumentacja Cloudflare (adresy wyżej); `wrangler` 4.170.0 w `services/api` (uruchamia się przez `npx`)                             | zgodne                                   |
| `wrangler pages project create`, `pages deploy <dir> --project-name`                                                                                 | dokumentacja Pages/Wrangler                                                                                                         | zgodne                                   |
| `gh secret set … --repo` ze stdin, `wrangler secret put` ze stdin                                                                                    | dokumentacja: `echo … \| wrangler secret put KEY` (https://developers.cloudflare.com/workers/wrangler/commands/workers/#secret-put) | zgodne                                   |

Skrypt `docs/setup-secrets.sh`: `bash -n` OK, `shellcheck` bez uwag, test na atrapach `gh`/`npx` (logowane tylko nazwy i długości wejścia — żadnej wartości w logu).

## Źródła (pobrane 02.12.2026, przez curl)

- Cloudflare: https://developers.cloudflare.com/cloudflare-one/setup/ · https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/ · https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/ · https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/ · https://developers.cloudflare.com/workers/configuration/cloudflare-access/ · https://developers.cloudflare.com/workers/configuration/secrets/ · https://developers.cloudflare.com/workers/wrangler/commands/general/ · https://developers.cloudflare.com/workers/wrangler/commands/workers/ · https://developers.cloudflare.com/workers/wrangler/commands/pages/ · https://developers.cloudflare.com/d1/get-started/ · https://developers.cloudflare.com/d1/wrangler-commands/ · https://developers.cloudflare.com/r2/get-started/ · https://developers.cloudflare.com/r2/buckets/create-buckets/ · https://developers.cloudflare.com/pages/get-started/direct-upload/ · https://developers.cloudflare.com/pages/configuration/preview-deployments/ · https://developers.cloudflare.com/pages/platform/known-issues/ · https://developers.cloudflare.com/changelog/post/2026-11-25-activate-pay-as-you-go-cli-mcp/
- Anthropic: https://platform.claude.com/docs/en/get-api-key · https://platform.claude.com/docs/en/api/rate-limits (sekcja „Spend limits”) · https://platform.claude.com/docs/en/about-claude/models/overview
- GitHub: https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens · https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches · https://docs.github.com/en/actions/concepts/billing-and-usage
- Repo: `docs/BRIEF.md`, README: root, `services/api`, `pipeline`, `packages/tts`, `apps/tts-lab`, `packages/contracts`; `services/api/wrangler.toml`, `.github/workflows/book.yml`, `ci.yml`, `package.json` wszystkich workspace’ów, `pipeline/eg_pipeline/{cli,config,upload}.py`.
