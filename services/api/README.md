# @eg/api - zaplecze Education game (Cloudflare Workers + D1 + R2)

Cloudflare Worker, który jest źródłem prawdy dla synchronizacji telefon <-> komputer: dziennik zdarzeń (D1),
lista lektur i stan importu (D1), paczki książek i opcjonalne audio (R2). Uruchamia też import książki w GitHub Actions
(`repository_dispatch`). Bramka dostępu: Cloudflare Access (aplikacja prywatna) + osobny token dla pipeline'u.

Stan: szkielet działający i przetestowany lokalnie (bez konta Cloudflare). Nic nie jest wdrożone.

## Architektura

```
PWA (apps/web) --JWT Access--> Worker --> D1 (events, books, book_jobs, devices)
                                   |----> R2 (books/<book_id>/book.json, audio/<sentence_id>)
                                   |----> GitHub API: repository_dispatch (import_book)
GitHub Actions (pipeline) --Bearer PIPELINE_TOKEN--> Worker (PUT paczki, POST statusu)
```

Kod (`src/`):

| plik                                                     | rola                                                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`                                               | router, bramki (`none` / `user` / `audio-writer` / `pipeline`), obsługa błędów, `createHandler(deps)` (wstrzykiwany `fetch` i zegar - dla testów) |
| `auth.ts`                                                | weryfikacja JWT Cloudflare Access (jose + klucze z `/cdn-cgi/access/certs`), token pipeline'u, tryb dev                                           |
| `cors.ts`                                                | CORS tylko dla `APP_ORIGIN`                                                                                                                       |
| `routes/events.ts`, `routes/books.ts`, `routes/audio.ts` | endpointy                                                                                                                                         |
| `store/events.ts`                                        | jedyne miejsce, które dotyka tabeli `events` (tylko INSERT i SELECT)                                                                              |
| `store/books.ts`                                         | książki i zadania importu                                                                                                                         |
| `github.ts`                                              | `repository_dispatch`                                                                                                                             |
| `validate.ts`                                            | walidacja zdarzeń i identyfikatorów (nazwy z BRIEF)                                                                                               |
| `env.ts`, `http.ts`                                      | typy wiązań/zmiennych, narzędzia HTTP (limitowany odczyt body, UUID v7, SHA-256)                                                                  |

## Endpointy

Wszystkie ścieżki pod `/v1`. Błędy mają postać `{"error": "<kod>", "message": "...", "details"?: ...}`.
Bramka `user` = nagłówek `Cf-Access-Jwt-Assertion` (JWT Access); `pipeline` = `Authorization: Bearer <PIPELINE_TOKEN>`.

| metoda i ścieżka                          | bramka       | opis                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`                          | brak         | `{ok, service, time}`; sprawdza też, że D1 odpowiada                                                                                                                                                                                                                                                                                           |
| `POST /v1/events`                         | user         | `{"events":[{event_id, type, ts, device_id, book_id?, payload?}]}`. Idempotentnie po `event_id`. Cała partia albo nic (400 + lista błędów). Odpowiedź: `{accepted, duplicates, server_cursor, results:[{event_id, seq, duplicate}]}`                                                                                                           |
| `GET /v1/events?since=<kursor>&limit=<n>` | user         | zdarzenia o `seq > since`, rosnąco. Odpowiedź: `{events:[{seq, event_id, type, ts, device_id, book_id, payload}], next_cursor, has_more}`. Kolejne zapytanie: `since=next_cursor`                                                                                                                                                              |
| `GET /v1/books`                           | user         | lista lektur ze statusem importu                                                                                                                                                                                                                                                                                                               |
| `POST /v1/books`                          | user         | `{book_id, title?, author?, reimport?}`: zapis + zadanie importu + `repository_dispatch`. odpowiedź zawsze `{book, job, dispatched}`: 202 przy wysłaniu, 200 gdy książka już gotowa/w toku (`job: null`, `dispatched: false`), 502 gdy dispatch się nie udał (`job` z błędem)                                                                  |
| `GET /v1/books/:id`                       | user         | książka + historia zadań importu + `chapters` (status importu każdego rozdziału)                                                                                                                                                                                                                                                               |
| `GET /v1/books/:id/manifest`              | user         | manifest książki z R2; `ETag` = sha256, obsługa `If-None-Match` (304)                                                                                                                                                                                                                                                                          |
| `PUT /v1/books/:id/manifest`              | pipeline     | manifest (schemat `book-manifest`, walidowany w Workerze razem ze spójnością i kontrolą z wierszami rozdziałów w D1; 409 `chapter_mismatch` przy niezgodności). Nagłówek `X-Content-Sha256` (weryfikowany). Dla nowo `ready` rozdziałów dopisuje `import_chapter_ready`; gdy wszystkie `ready` – status `ready`, zadanie `done`, `import_done` |
| `GET /v1/books/:id/chapters/:n`           | user         | paczka rozdziału z R2; `ETag` = sha256, 304                                                                                                                                                                                                                                                                                                    |
| `PUT /v1/books/:id/chapters/:n`           | pipeline     | paczka rozdziału (`chapter-package`; API jej nie parsuje, limit CPU). Nagłówki `X-Content-Sha256` (weryfikowany), `X-Text-Hash` (409 `text_hash_mismatch`), `X-Schema-Version`. Limit `MAX_PACKAGE_BYTES` dotyczy jednego rozdziału. Stary `PUT/GET .../package` i `?partial=1` usunięte (404)                                                 |
| `POST /v1/books/:id/status`               | pipeline     | `{state: "started"\|"error", chapters_total?, message?, title?, author?, text_hash?, schema_version?, event_id?}`; `error` dopisuje zdarzenie `import_error`. Postęp rozdziałów wynika z `PUT .../manifest`                                                                                                                                    |
| `PUT /v1/audio/:sentence_id` (i `/meta`)  | audio-writer | plan awaryjny TTS: bajty audio, `Content-Type: audio/*`; opcjonalnie `X-Audio-Voice`, `X-Audio-Model`                                                                                                                                                                                                                                          |
| `GET /v1/audio/:sentence_id`              | user         | audio z R2 (ETag, 304)                                                                                                                                                                                                                                                                                                                         |

Klient nie może wysłać zdarzeń serwerowych: `POST /v1/events` odrzuca (400, cała partia) `device_id = "server"` (bez rozróżniania wielkości liter) i typy `import_*` (`SERVER_ONLY_EVENT_TYPES`, `RESERVED_DEVICE_IDS`, `clientEventViolation` z `@eg/contracts`).
Zdarzenia generowane przez serwer mają `device_id = "server"`: `import_started` (po udanym dispatchu), `import_chapter_ready`,
`import_error`, `import_done`. Zdarzenia `book_added` zapisują klienci sami (przez `POST /v1/events`).

Typy zdarzeń przyjmowane przez walidację: `word_saved`, `word_removed`, `removal_undone`, `rating`, `reading_position`, `book_added`,
`import_started`, `import_chapter_ready`, `import_done`, `import_error`, `hint_used`, `translation_revealed` (z BRIEF; stała `EVENT_TYPES`
w `src/validate.ts` - do podpięcia pod `@eg/contracts`). `event_id` musi być UUID v7.

Limity aplikacji (nasze decyzje, zmienne w `wrangler.toml`, nie limity Cloudflare): partia <= 100 zdarzeń i <= 512 KiB,
pojedynczy `payload` <= 16 KiB, paczka <= 32 MiB, audio <= 5 MiB, strona zdarzeń domyślnie 200 / maksymalnie 500.

## Model danych (migracje `migrations/0001_init.sql`, `0002_manifest_chapters.sql`)

- `events` - dziennik tylko do dopisywania: `seq INTEGER PRIMARY KEY AUTOINCREMENT` (kursor serwera), `event_id TEXT UNIQUE NOT NULL`
  (klucz idempotencji z klienta), `type`, `ts` (czas klienta), `device_id`, `book_id`, `payload` (JSON, `json_valid`), `received_at`.
  Odstępstwo od opisu zadania: SQLite pozwala na `AUTOINCREMENT` tylko w kolumnie `INTEGER PRIMARY KEY`, więc kluczem głównym jest `seq`,
  a `event_id` ma `UNIQUE NOT NULL` (ta sama gwarancja jednoznaczności).
- `books` - `book_id`, `title`, `author`, `status` (`queued`/`importing`/`ready`/`error`), `status_detail`, `chapters_ready`, `chapters_total`,
  `text_hash`, `schema_version`, `manifest_key` (klucz w R2), `manifest_sha256`, `manifest_size`, `manifest_uploaded_at`, `created_at`, `updated_at`.
- `book_chapters` - `(book_id, n)`, `r2_key` (`books/<id>/chapters/NN.json`), `sha256`, `size`, `schema_version`, `uploaded_at`, `announced_sha256` (rozdział jest `ready`, gdy manifest ogłosił ten sam sha256).
- `book_jobs` - historia prób importu (jeden wiersz na próbę): `job_id`, `book_id`, `status` (`dispatching`/`dispatched`/`running`/`done`/`error`/`dispatch_failed`), `dispatch_http_status`, `detail`, znaczniki czasu.
- `devices` - `device_id`, `label`, `first_seen_at`, `last_seen_at` (uzupełniane przy `POST /v1/events`).

### Dziennik tylko do dopisywania - jak to jest wymuszone

1. Kod: `src/store/events.ts` jest jedynym modułem, który dotyka tabeli `events`, i zawiera wyłącznie `INSERT ... ON CONFLICT(event_id) DO NOTHING`
   oraz `SELECT`. Test statyczny (`test/static.test.ts`) pilnuje, że w `src/` nie ma `UPDATE events`, `DELETE FROM events`, `REPLACE INTO events`, `INSERT OR REPLACE`
   ani odwołań do `events` poza tym modułem.
2. Baza: wyzwalacze `events_no_update` i `events_no_delete` (`RAISE(ABORT)`) przerywają każdą próbę zmiany lub usunięcia.
3. Furtka REPLACE: w SQLite `INSERT OR REPLACE` usuwa konfliktowy wiersz bez odpalania wyzwalacza DELETE (domyślnie `recursive_triggers` jest wyłączone) -
   wykryte testem. Zamyka ją wyzwalacz `events_no_replace` (`BEFORE INSERT ... WHEN` istnieje `event_id` lub `seq` -> `RAISE(IGNORE)`), który
   jednocześnie daje idempotencję: powtórzone wstawienie jest po cichu pomijane, wiersz oryginalny zostaje nietknięty.
4. To samo `event_id` z innym `payload` nie nadpisuje oryginału (test `events.test.ts`).

### Kursor bez dziur i duplikatów

Kursor to `seq` nadawany przez D1. Gwarancja opiera się na dwóch faktach: (a) partia jest jedną transakcją (`db.batch`), a D1 przetwarza zapytania
jednej bazy pojedynczo (dokumentacja: "Each individual D1 database is inherently single-threaded, and processes queries one at a time",
https://developers.cloudflare.com/d1/platform/limits/), więc kolejność zatwierdzania = kolejność `seq`; (b) czytelnik widzi tylko zatwierdzone wiersze.
Klient, który czyta `seq > kursor` rosnąco, nie pomija więc zdarzeń zatwierdzonych później o niższym `seq`. Numery `seq` mogą mieć luki (np. po odrzuconych wstawieniach) -
"bez dziur" oznacza brak pominiętych zdarzeń, nie ciągłość numeracji. Test `events.test.ts` ("30 równoległych POST + czytelnik w trakcie zapisów") sprawdza: brak duplikatów, `seq` ściśle rosnące, zbiór odczytanych = zbiór zapisanych.
Zastrzeżenie: test działa na lokalnym D1 (Miniflare/SQLite); zachowania na produkcyjnym D1 (w tym z replikami odczytu, jeśli kiedyś włączone) nie mierzyliśmy.

## Bramka dostępu

- Endpointy użytkownika: JWT z nagłówka `Cf-Access-Jwt-Assertion`. Sprawdzane: podpis RS256 kluczami z `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs` (dobór po `kid`),
  `iss` = `https://<ACCESS_TEAM_DOMAIN>`, `aud` zawiera `ACCESS_AUD`, `exp`/`nbf`, oraz obecność claimu `email` (token service-token go nie ma, więc nie otwiera endpointów użytkownika).
  Dodatkowo e-mail musi być na liście `ALLOWED_EMAILS` (po przecinku, bez rozróżniania wielkości liter) - obrona w głąb na wypadek błędnej polityki w panelu Access. Błędny e-mail -> 403.
  Procedura wg https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/ .
  Klucze są buforowane w pamięci izolatu (1 h; odświeżenie przy nieznanym `kid`, nie częściej niż co 30 s) - to nasze parametry inżynieryjne, nie liczby Cloudflare.
- Endpointy pipeline'u (`PUT .../manifest`, `PUT .../chapters/:n`, `POST .../status`): `Authorization: Bearer <PIPELINE_TOKEN>`, porównanie w stałym czasie.
- Bramka `audio-writer` (tylko `PUT /v1/audio/:sentence_id` i `PUT .../meta`, plan awaryjny TTS z komputera bez przeglądarki): użytkownik jak wyżej ALBO service token Access, którego `common_name` (Client ID) równa się `AUDIO_SERVICE_CLIENT_ID`. To musi być OSOBNY service token (nie ten z pipeline'u; ten dostaje 401), z polityką Service Auth; nie otwiera żadnej innej trasy, także `GET /v1/audio`. Brak `AUDIO_SERVICE_CLIENT_ID` = tylko użytkownicy. Zachowanie `common_name` w JWT oparte na dokumentacji Cloudflare, nie sprawdzone na koncie - nieustalone.
- Fail closed: brak `ACCESS_AUD`/`ACCESS_TEAM_DOMAIN` albo pusta `ALLOWED_EMAILS` -> 503 na endpointach użytkownika; brak `PIPELINE_TOKEN` -> 503 na endpointach pipeline'u. Nigdy "otwarte".
- Tryb dev: `DEV_BYPASS_AUTH=1` (tylko w lokalnym `.dev.vars`, nigdy w `wrangler.toml`) wyłącza bramkę użytkownika, ale tylko gdy host żądania to `localhost`/`127.0.0.1`/`[::1]`.
  Nie wyłącza tokenu pipeline'u.
- CORS: nagłówki tylko dla origin równego `APP_ORIGIN`; preflight z innego origin -> 403; brak `APP_ORIGIN` = brak CORS.
  Zalecane wdrożenie: PWA i API pod tym samym originem (wtedy CORS w ogóle nie jest potrzebny). Przy osobnych originach Access wymaga osobnej konfiguracji preflightów - nieustalone, do sprawdzenia przy wdrożeniu.

## Uruchomienie lokalne (bez konta Cloudflare)

Z katalogu głównego repozytorium (`npm install` instaluje wszystkie workspace'y):

```bash
cd services/api
cp .dev.vars.example .dev.vars        # wartości testowe, plik w .gitignore
npm run migrate:local                 # tworzy lokalną bazę D1 w .wrangler/state
npm run dev                           # wrangler dev --local; domyślnie http://localhost:8787
curl localhost:8787/v1/health
```

Przykłady (tryb dev, bez JWT; `event_id` musi być UUID v7):

```bash
curl -X POST localhost:8787/v1/events -H 'content-type: application/json' \
  -d '{"events":[{"event_id":"01a236d8-cfb5-7163-9ce6-619794e76491","type":"word_saved","ts":"2026-12-02T13:00:00Z","device_id":"curl-1","book_id":"gutenberg:45","payload":{}}]}'
curl 'localhost:8787/v1/events?since=0&limit=50'
curl -X POST localhost:8787/v1/books -H 'content-type: application/json' -d '{"book_id":"gutenberg:45","title":"Anne of Green Gables"}'
curl -X PUT localhost:8787/v1/books/gutenberg:45/chapters/1 -H 'authorization: Bearer dev-pipeline-token-not-a-real-secret' \
  -H 'content-type: application/json' --data-binary @chapters/01.json
```

Bez `GITHUB_DISPATCH_TOKEN` i `GITHUB_REPO` `POST /v1/books` zapisze książkę, ale zwróci 502 z `reason: dispatch_not_configured`
(książka dostanie status `error`; kolejny `POST` ponowi próbę). Prawdziwego dispatchu nie wykonujemy w tym etapie.

## Testy

```bash
npm test -w @eg/api         # z katalogu głównego; albo: cd services/api && npm test
npm run typecheck -w @eg/api
```

Vitest + `@cloudflare/vitest-plugin` (następca `@cloudflare/vitest-pool-workers`, który jest oznaczony jako przemianowany i nieutrzymywany) na lokalnym D1/R2 w workerd.
Pliki: `auth` (JWT, rotacja kluczy, fail closed, tryb dev, pipeline, CORS), `events` (idempotencja, walidacja, limity, stronicowanie, równoległość, dziennik tylko do dopisywania),
`books` (dispatch z poprawnym body - atrapa `fetch`, idempotencja, błędy GitHuba, upload i odczyt paczki, status), `audio`, `static` (zakaz UPDATE/DELETE na `events`).
Żadnych prawdziwych połączeń sieciowych ani kluczy: GitHub i serwer kluczy Access to atrapy wstrzykiwane przez `createHandler`.
W logu testów może pojawić się komunikat workerd `reader canceled` - pochodzi z testu odrzucenia zbyt dużego strumienia i jest nieszkodliwy.

## Limity darmowego planu istotne dla nas

Źródła pobrane 02.12.2026 z dokumentacji Cloudflare. Wszystko, czego nie potwierdziliśmy, oznaczone jako "nieustalone".

| obszar                                      | limit (plan Free)                                                                                  | źródło                                                                                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Workers: żądania                            | 100 000 na dobę (reset o północy UTC)                                                              | https://developers.cloudflare.com/workers/platform/limits/                                                                    |
| Workers: czas CPU                           | 10 ms na żądanie HTTP                                                                              | https://developers.cloudflare.com/workers/platform/limits/                                                                    |
| Workers: subrequesty                        | 50 na wywołanie (D1, R2 i `fetch` liczą się jako subrequesty)                                      | https://developers.cloudflare.com/workers/platform/limits/                                                                    |
| Workers: zmienne                            | 64 na Workera, 5 KB każda                                                                          | https://developers.cloudflare.com/workers/platform/limits/                                                                    |
| Workers: rozmiar body żądania               | zależy od planu domeny, nie Workera: 100 MB dla planu Free domeny                                  | https://developers.cloudflare.com/workers/platform/limits/                                                                    |
| D1: zapytania na wywołanie Workera          | 50 (Free) / 1000 (Paid); `db.batch()` liczy się jako jedno                                         | https://developers.cloudflare.com/d1/platform/limits/                                                                         |
| D1: odczyty / zapisy wierszy                | 5 mln odczytów na dobę / 100 000 zapisów na dobę (reset 00:00 UTC)                                 | https://developers.cloudflare.com/d1/platform/pricing/                                                                        |
| D1: pojemność                               | 500 MB na bazę, 5 GB na konto, 10 baz na konto                                                     | https://developers.cloudflare.com/d1/platform/limits/                                                                         |
| D1: parametry w zapytaniu / rozmiar wiersza | 100 / 2 MB                                                                                         | https://developers.cloudflare.com/d1/platform/limits/                                                                         |
| D1: indeksy                                 | każdy zindeksowany zapis dodaje wiersz do licznika zapisów                                         | https://developers.cloudflare.com/d1/platform/pricing/                                                                        |
| R2: darmowy miesięczny limit                | 10 GB-miesiąc, 1 mln operacji klasy A, 10 mln operacji klasy B; egress za darmo                    | https://developers.cloudflare.com/r2/pricing/                                                                                 |
| R2: rozmiar obiektu / upload                | 5 TiB / 5 GiB w jednym żądaniu; równoległe zapisy tego samego klucza: 1 na sekundę                 | https://developers.cloudflare.com/r2/platform/limits/                                                                         |
| Access (Zero Trust)                         | do 50 użytkowników w planie Free                                                                   | https://developers.cloudflare.com/changelog/post/2026-11-25-activate-pay-as-you-go-cli-mcp/                                   |
| Access: klucze JWT                          | rotacja domyślnie co 6 tygodni, poprzedni klucz ważny 7 dni                                        | https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/ |
| GitHub `repository_dispatch`                | sukces = 204; `event_type` <= 100 znaków; `client_payload` <= 10 pól najwyższego poziomu i < 64 KB | https://docs.github.com/rest/repos/repos#create-a-repository-dispatch-event (opis z OpenAPI GitHuba)                          |

Wnioski i rzeczy nieustalone:

- Pomiar lokalny (Miniflare, `meta.rows_written`): wstawienie jednego zdarzenia = 4 zapisane wiersze (rozbicie na składowe nieustalone; prawdopodobnie tabela, dwa indeksy i licznik AUTOINCREMENT). Przy limicie 100 000 zapisów na dobę
  daje to rząd 25 000 zdarzeń na dobę. To pomiar emulatora, nie rozliczenia Cloudflare - nieustalone, jak Cloudflare liczy to produkcyjnie. Indeks `idx_events_book` można usunąć, jeśli zapisy okażą się wąskim gardłem.
- Czas CPU 10 ms (plan Free): koszt CPU weryfikacji JWT RS256 na brzegu nie został zmierzony (lokalny workerd nie jest reprezentatywny) - nieustalone. Dlatego Worker nie parsuje JSON-a paczki
  (tylko liczy SHA-256 i zapisuje bajty do R2), a schemat paczki waliduje pipeline. Jeśli po wdrożeniu pojawi się błąd 1102 (przekroczony CPU), potrzebny będzie plan Workers Paid.
- Limit liczby aplikacji Access w planie Free oraz limity zapytań do endpointu kluczy Access: nieustalone.
- Czy R2 wymaga karty płatniczej przy aktywacji w panelu: nieustalone. Dokumentacja (changelog z 25.11.2026) mówi tylko, że aktywacja z CLI wymaga profilu rozliczeniowego z metodą płatności.
- Uprawnienia tokenu GitHub dla `repository_dispatch`: dla tokenów klasycznych scope `repo` (dokumentacja GitHub); dla tokenów fine-grained dokładne uprawnienie - nieustalone, sprawdź przy tworzeniu tokenu.

## Wdrożenie - kroki dla Marcina (agent niczego nie wdrażał)

1. Konto Cloudflare (https://dash.cloudflare.com/sign-up). Włącz Zero Trust i wybierz nazwę zespołu - da adres `<nazwa>.cloudflareaccess.com` (to będzie `ACCESS_TEAM_DOMAIN`). Aktywuj R2 (może wymagać metody płatności - patrz wyżej).
2. Domena: Worker z Access najwygodniej wystawić pod własną domeną/podomeną w koncie Cloudflare (np. `eg.twojadomena.pl`) - Access chroni hostname lub ścieżkę.
   Dokumentacja: https://developers.cloudflare.com/workers/configuration/cloudflare-access/ . Zalecane: PWA i API pod tym samym hostem (bez CORS).
3. `npm install` w katalogu głównym repozytorium, potem `cd services/api` i `npx wrangler login`.
4. Zasoby:
   ```bash
   npx wrangler d1 create eg-db            # wpisz zwrócone database_id w wrangler.toml
   npx wrangler r2 bucket create eg-bucket
   npx wrangler d1 migrations apply DB --remote
   ```
5. W `wrangler.toml` ustaw `APP_ORIGIN` (pełny origin aplikacji, np. `https://eg.twojadomena.pl`; przy tym samym originem można zostawić pusty) i dodaj trasę/domenę Workera.
6. Access: Zero Trust -> Access controls -> Applications -> Add -> Self-hosted: hostname Workera, polityka Allow z regułą "Emails" = Twój e-mail.
   Skopiuj "Application Audience (AUD) Tag" (to `ACCESS_AUD`).
   Dla pipeline'u (GitHub Actions nie przejdzie logowania): utwórz Service Token (Service credentials -> Service Tokens, Client Secret widać tylko raz) i dodaj do aplikacji drugą politykę z akcją "Service Auth".
   Pipeline wysyła wtedy nagłówki `CF-Access-Client-Id` i `CF-Access-Client-Secret` ORAZ `Authorization: Bearer <PIPELINE_TOKEN>`. Worker odrzuca tokeny service-token na endpointach użytkownika.
   Dokumentacja: https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/ . Czy ten układ działa dokładnie tak na Twoim koncie - nieustalone, zweryfikuj `curl`-em po wdrożeniu (sekcja niżej).
7. Sekrety (każdy polecenie poprosi o wartość; nic nie trafia do plików):
   ```bash
   npx wrangler secret put PIPELINE_TOKEN          # długi losowy ciąg, np. wynik: openssl rand -hex 32
   npx wrangler secret put GITHUB_DISPATCH_TOKEN   # token GitHub z prawem do repository_dispatch na repo projektu
   npx wrangler secret put GITHUB_REPO             # "wlasciciel/repo"
   npx wrangler secret put ACCESS_AUD              # z kroku 6
   npx wrangler secret put ACCESS_TEAM_DOMAIN      # np. nazwa.cloudflareaccess.com
   npx wrangler secret put ALLOWED_EMAILS          # e-maile po przecinku; bez tego API odmawia (503)
   npx wrangler secret put AUDIO_SERVICE_CLIENT_ID # opcjonalnie: Client ID osobnego service tokenu do PUT /v1/audio/*
   ```
   Te same wartości `PIPELINE_TOKEN` oraz Service Token (Client ID/Secret) wpisz jako sekrety repozytorium GitHub (Settings -> Secrets and variables -> Actions), żeby `pipeline/` i `book.yml` mogły je czytać.
8. `npx wrangler deploy`. `DEV_BYPASS_AUTH` NIE ustawiaj na produkcji (i tak działa tylko dla localhost).
9. Sprawdzenie po wdrożeniu: `curl https://eg.twojadomena.pl/v1/health` (przez Access zwróci stronę logowania - to dobrze); po zalogowaniu w przeglądarce `/v1/books` powinno zwrócić `{"books":[]}`.
   Sprawdź też, że `PUT /v1/books/x/manifest` bez nagłówków service-token jest blokowane przez Access, a z nimi bez tokenu Bearer przez Workera (401).
10. Obserwuj panel D1 (zapisy/odczyty na dobę) i Workers (błędy 1102) przez pierwsze dni.

## Zależności od innych modułów

- `@eg/contracts`: po powstaniu pakietu podmienić lokalne stałe z `src/validate.ts` (`EVENT_TYPES`, wzorce `BOOK_ID_RE` / `SENTENCE_ID_RE`) na importy oraz zwalidować kopertę zdarzenia schematem.
- `pipeline/`: kontrakt wywołań - `repository_dispatch` typu `import_book` z `client_payload {book_id, job_id}`; `POST /v1/books/:id/status`; `PUT /v1/books/:id/manifest` i `.../chapters/:n` (patrz tabela endpointów).
