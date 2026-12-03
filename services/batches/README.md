# @eg/batches — Worker uruchamiający kolejne batche książki

Mały Cloudflare Worker (`eg-batches`) dla aplikacji-artefaktu Education game. Aplikacja zgłasza, dokąd czytelnik doczytał,
a Worker sam uruchamia w GitHub Actions przetwarzanie brakujących batchy (reguła: okno `1…k+LOOKAHEAD`, produkcyjnie LOOKAHEAD=1 — po skończeniu batcha k rusza k+2).
Klucz GitHub jest tylko w sekrecie Workera, nigdy w aplikacji. Instrukcja wdrożenia dla właściciela: [WDROZENIE.md](WDROZENIE.md).

Stan: kod i testy gotowe (84 testy, atrapa GitHuba). Na konto Cloudflare nic nie jest wdrożone.

## Dlaczego MCP, a nie zwykłe `fetch`

Strona artefaktu na claude.ai działa pod polityką CSP: „fetch, XMLHttpRequest and WebSocket to other hosts are blocked”
(przewodnik serwera artefaktów, temat `pages`, 03.12.2026). Aplikacja **nie może** więc wywołać adresu Workera bezpośrednio, a CORS
nic tu nie zmienia. Artefakt może natomiast wołać **konektory claude.ai** użytkownika przez capability `mcp`
(`const mcp = await claude.use("mcp")`). Dlatego Worker jest też serwerem MCP: właściciel dodaje go raz jako
własny konektor (Settings → Connectors → Add custom connector) pod nazwą dokładnie **„Education game batches”**
(tak samo nazywa się serwer MCP w `serverInfo` i stała `MCP_SERVER` w aplikacji), a aplikacja woła jego narzędzia. Połączenie do Workera idzie
wtedy z serwerów Anthropic (stałe adresy wychodzące: `160.79.104.0/21`, `153.61.208.0/20`,
https://platform.claude.com/docs/en/api/ip-addresses), nie z przeglądarki.

Trasy REST z kontraktu (`/v1/books/...`) też są — do testów `curl`-em i dla przyszłej PWA (`apps/web`).

## Dlaczego osobny Worker, a nie rozbudowa `services/api`

`services/api` wymaga D1, R2 (aktywacja może wymagać karty), Cloudflare Access i własnej domeny w Cloudflare (Access „self-hosted”).
Strona artefaktu i tak nie ma JWT Access ani nie może wołać obcych hostów. `eg-batches` potrzebuje tylko darmowego konta i
`npx wrangler deploy` na adresie `*.workers.dev`. Stan (blokady, limity) trzyma jeden Durable Object z magazynem SQLite —
jedyny typ dostępny w planie Free, tworzony automatycznie przy wdrożeniu (bez `wrangler d1 create`).
`services/api` zostaje na później (synchronizacja PWA).

## Skąd dane: GitHub, nie R2

Manifest i batche czytamy z gałęzi `books` przez GitHub REST (`GET /repos/{o}/{r}/contents/...?ref=books`,
`Accept: application/vnd.github.raw+json` — wymagane dla plików 1–100 MB). Powody: pipeline już tam zapisuje wyniki;
R2 wymagałoby osobnego kroku wysyłki z workflow, aktywacji R2 i kolejnych sekretów. Pamięć podręczna: w pamięci izolatu
(manifest 15 s, batch 10 min) plus zapytania warunkowe z `If-None-Match` (odpowiedź 304 nie zużywa limitu GitHuba).
Cache API Cloudflare na `*.workers.dev` nie działa („Workers deployed to custom domains have access to functional cache operations”).

## Uruchamianie przetwarzania

`POST /repos/{o}/{r}/actions/workflows/book.yml/dispatches` z `{ref: "main", inputs: {book_id: "gutenberg:<num>", batches: "3-4", mock}}`.
Token potrzebuje tylko **Actions: write** i **Contents: read**. `repository_dispatch` (`process_batches`) celowo nie jest używany — wymaga
**Contents: write** (tabela uprawnień fine-grained tokenów GitHuba). Każdy ciągły zakres batchy = jedno uruchomienie.

Bezpiecznik kosztów: `DISPATCH_MOCK = "true"` w `wrangler.toml` (domyślnie) → workflow dostaje `mock=true` (atrapa modelu, 0 USD,
nic nie trafia na gałąź `books`). Prawdziwe, płatne przetwarzanie dopiero po zmianie na `"false"`.

## Narzędzia MCP (`POST /mcp/<MCP_PATH_SECRET>`)

| narzędzie           | wejście                                                                     | wynik (`result.payload` w artefakcie)                                                                                                                          |
| ------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `book_progress`     | `{book: "45", sentence_id: "g45:c03:s0120"}`                                | `{k, window, requested, in_progress, deferred, limited, runs, failed, usage}` — jak REST `progress`                                                            |
| `book_manifest`     | `{book}`                                                                    | `{book_id, etag, manifest}`                                                                                                                                    |
| `book_batch`        | `{book, n, offset?}`                                                        | `{book_id, batch, etag, offset, next_offset, total_chars, chunk}` — kawałki po 256 Ki znaków; skleić i `JSON.parse`                                            |
| `book_search`       | `{query}` (tytuł/autor, 2–120 znaków)                                       | `{query, source: "gutendex"\|"gitenberg", hits:[{num, title, author, language, downloads, available}]}`                                                        |
| `book_add`          | `{book}`                                                                    | walidacja (GITenberg, angielski, rozmiar) + batche startowe 1–2 (płatne); jak `book_progress` + `info`; idempotentne                                           |
| `book_status`       | `{book}`                                                                    | diagnostyka: wysłane batche (`dispatching`/`dispatched`, czas, run_id) i dzisiejsze zużycie limitów                                                            |
| `notes_list`        | `{status?: "nowa"\|"zrobione"\|"wszystkie", limit?}` (domyślnie `nowa`, 50) | `{status, count, totals, claimed, notes:[{number, id, created_at, received_at, screen, text, context, app_version, status, done_at, has_shot}]}` — bez zrzutów |
| `notes_get`         | `{number: "U-P001"}` albo `{id}`                                            | pełny rekord; zrzut ekranu jako druga pozycja `content` typu `image` (base64 + `mimeType`)                                                                     |
| `notes_set_status`  | `{number\|id, status: "nowa"\|"zrobione"}`                                  | `{ok, note}`; „zrobione” ustawia `done_at` (usunięcie po 90 dniach)                                                                                            |
| `notes_reset_owner` | `{}`                                                                        | `{ok, was_claimed}` — następne urządzenie wysyłające uwagę zostaje właścicielem                                                                                |

Transport: Streamable HTTP bez sesji, odpowiedź JSON (wersje 2025-11-25, 2025-06-18, 2025-03-26). Błąd narzędzia = `isError: true`
(w artefakcie odrzucenie `tool_error`, szczegóły w `error.result.structuredContent`).

## REST

| metoda i ścieżka                  | opis                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `GET /v1/health`                  | bez autoryzacji                                                               |
| `POST /v1/books/<num>/progress`   | `{sentence_id}` (null = przed startem) → `202 {requested:[n…], …}` jak wyżej  |
| `GET /v1/books/<num>/manifest`    | treść `manifest.json`, `ETag`, `304`                                          |
| `GET /v1/books/<num>/batches/<n>` | treść `batches/NNN.json`, `ETag`, `304`; `404` gdy batch jeszcze nie istnieje |

Autoryzacja REST: `Authorization: Bearer <REST_TOKEN>` (brak sekretu = `503`). CORS tylko dla `ALLOWED_ORIGINS` (domyślnie pusto).

## Publiczne API aplikacji `/p/v1` (wersja Google Play / PWA)

Kontrakt: [docs/PLAY.md](../../docs/PLAY.md). Ten sam Worker serwuje też PWA (`apps/play/dist`) jako Workers Static Assets —
ten sam origin, więc bez CORS. Bez tokenu; ochrona to limity. Kod: `src/public.ts`; liczniki: Durable Object `Coordinator`
(tabele `titles` i `catalog`, tworzone przy starcie obiektu `CREATE TABLE IF NOT EXISTS` — **nie trzeba nowej migracji DO**,
tag `v1` zostaje).

| metoda i ścieżka                                                | wynik                                                                                                                                                       | `Cache-Control`                                   |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `GET /p/v1/health`                                              | `{ok, service, time}`                                                                                                                                       | `no-store`                                        |
| `GET /p/v1/catalog`                                             | `{books:[{num,title,author,batches_ready,batches_total,progress_pct,lang:"en"}], generated_at}` — tylko książki z >= 1 gotowym batchem, sortowane po tytule | `public, max-age=300`                             |
| `GET /p/v1/books/<num>/manifest`                                | treść manifestu + `ETag`, `304`                                                                                                                             | `public, max-age=15` (= `MANIFEST_CACHE_SECONDS`) |
| `GET /p/v1/books/<num>/batches/<n>`                             | treść batcha, tylko gdy `status: ready` w manifeście (inaczej `404 batch_not_found`, `no-store`) + `ETag`, `304`                                            | `public, max-age=31536000, immutable`             |
| `POST /p/v1/books/<num>/progress` `{sentence_id: string\|null}` | `202`, jak `/v1/.../progress`; wymaga `X-EG-Device`                                                                                                         | `no-store`                                        |
| `GET /p/v1/search?q=`                                           | jak narzędzie `book_search` (Gutendex, zapas GITenberg); `q` min. 2 znaki                                                                                   | `public, max-age=3600`                            |
| `GET /p/v1/limits`                                              | `{device:{new_titles_today,new_titles_max}, global:{usd_today,usd_max,new_titles_today,new_titles_max}, ip:{...}}`                                          | `no-store`                                        |

| `POST /p/v1/notes` (uwagi głosowe właściciela, patrz niżej) | `201 {ok, id, number: "U-P001"}`; powtórzony `id` -> `200` z tym samym numerem; obce urządzenie -> `403 not_owner`; > `NOTES_PER_HOUR` -> `429 notes_rate_limited` | `no-store` |
| `GET /p/v1/notes/owner` | `{owner, claimed}` (brak/zły `X-EG-Device` = `owner: false`) | `no-store` |

Błędy: `{error, message, details?}` jak w `/v1`, zawsze `no-store`.

**Uwagi głosowe (03.12.2026).** Body `POST /p/v1/notes`: `{id: uuid, text ≤ 4000, screen: {id, name}, context: obiekt ≤ 4 KB,
app_version, created_at (ISO), shot?: "data:image/jpeg;base64,..." ≤ 400 KB}` (całe body ≤ 432 KB). Autoryzacja TOFU: pierwsze
urządzenie, które wyśle poprawną uwagę, zostaje właścicielem (w DO tylko skrót SHA-256 `X-EG-Device`, jak w limitach). Magazyn:
tabele `notes` i `notes_meta` w tym samym Durable Object (bez nowej migracji). Uwagi nie podlegają retencji 2 dób z `titles`;
uwaga „zrobione” jest usuwana 90 dni po zmianie statusu (przy zapisie/odczycie i alarmem DO). Odczyt tylko przez narzędzia MCP.

**Urządzenie.** Nagłówek `X-EG-Device: <uuid v4>` (losowany raz w telefonie). Wymagany dla POST (`400 device_required`), opcjonalny
dla GET; zły format = `400 bad_device`. Wielkie litery są normalizowane. To nie jest uwierzytelnienie (każdy może wylosować nowy
uuid), tylko jeden z trzech niezależnych limitów — dlatego są też limity na IP i globalne.

**Limity nowych tytułów** (doba UTC; `0` w zmiennej = zablokowane, nie „bez limitu”):

| zmienna                                | domyślnie      | kod błędu (`429`)                                                       |
| -------------------------------------- | -------------- | ----------------------------------------------------------------------- |
| `PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY` | 1              | `limit_device_new_titles`                                               |
| `PUBLIC_NEW_TITLES_PER_IP_PER_DAY`     | 3              | `limit_ip_new_titles`                                                   |
| `PUBLIC_MAX_NEW_TITLES_PER_DAY`        | 10 (globalnie) | `limit_global_new_titles`                                               |
| `PUBLIC_RATE_PER_IP_PER_MIN`           | 60             | `rate_limited` (+ `Retry-After`); dotyczy wszystkich tras poza `health` |

Odpowiedzi limitowe niosą `Retry-After` (sekundy do północy UTC) i `details.device`. Model liczników: tabela `titles(day, book, device, ip)`;
limity liczą **różne tytuły**, nie żądania. Tytuł jest „nowy”, gdy książka nie ma manifestu **i** nikt nie zlecił jej batchy
(brak wierszy w `requests`). Kontynuacja (książka z manifestem albo już zlecona przez kogokolwiek) limitu nie zużywa — koszt
jest wspólny. Powtórzenie tego samego (urządzenie, tytuł) jest darmowe; tytuł już zamówiony dziś przez ten sam IP / przez kogoś innego
nie podbija odpowiednio licznika IP / globalnego. Kolejność: walidacja książki (bez kosztu: lista, GITenberg, angielski, rozmiar) →
limity → zlecenie. Gdy zlecenie się nie powiedzie (błąd GitHuba) albo nic nie ruszyło (dzienny limit kosztu), limit wraca. Istniejące limity
dzienne (`MAX_USD_PER_DAY`, `MAX_BATCHES_PER_DAY`, `MAX_DISPATCHES_PER_DAY`) obowiązują łącznie dla wszystkich dróg (`limited` w odpowiedzi `202`).

**Źródło katalogu.** Kandydaci = suma: `ALLOWED_BOOKS`, książki, które Worker kiedykolwiek zlecał (Durable Object, tabela `requests`)
i podkatalogi `books/<num>` gałęzi wyników (`GET contents/books`). Przy `OPEN_BOOKS="false"` tylko `ALLOWED_BOOKS`. Tytuł, autor i liczniki
batchy pochodzą z `manifest.json` (`book.title`, `book.author`, `batches_ready/total`, `progress_pct`). Wpisy są trzymane w DO i odświeżane
leniwie: najwyżej 20 manifestów na wywołanie, nie częściej niż co 5 min na książkę (limit 50 podzapytań na żądanie w planie Free);
katalog ma do 200 książek, więc pełne odświeżenie dużego zbioru zajmuje kilka wywołań. Awaria listingu GitHuba katalogu nie psuje.

**PWA jako Static Assets.** `wrangler.toml`: `[assets] directory = "../../apps/play/dist"`, `binding = "ASSETS"`,
`run_worker_first = ["/p/*", "/v1/*", "/mcp", "/mcp/*"]` (składnia z https://developers.cloudflare.com/workers/static-assets/binding/).
Reszta ścieżek = plik statyczny; gdy pliku brak, żądanie trafia do Workera (JSON `404`). **`wrangler deploy` (i `build:dry`) wymaga
zbudowanego `apps/play/dist`** — bez niego kończy się błędem „assets.directory does not exist”.

## Zabezpieczenia i limity

- MCP: sekret w ścieżce (min. 24 znaki, porównanie w stałym czasie, zły = 404), filtr adresów IP (`MCP_ALLOWED_CIDRS`, domyślnie
  zakresy Anthropic), odrzucenie obcego nagłówka `Origin` (wymóg specyfikacji MCP), opcjonalnie `MCP_BEARER` (gdy claude.ai
  pokaże sekcję „Request headers” — funkcja w becie).
- `ALLOWED_BOOKS` = książki bez walidacji; przy `OPEN_BOOKS="true"` inne po walidacji (lustro GITenberg, `language: en`,
  tekst `MIN_BOOK_BYTES`…`MAX_BOOK_BYTES`), sprawdzanej przy pierwszym zleceniu (book_add / book_progress bez manifestu). Numer zdania musi należeć do batcha z manifestu tej książki.
- Uruchamiane są wyłącznie batche `pending` z okna `1…k+LOOKAHEAD`, najwcześniejsze najpierw, najwyżej `MAX_BATCHES_PER_CALL` (3) naraz.
  Nie da się podać własnego zakresu, modelu, gałęzi ani trybu.
- Blokada przed podwójnym uruchomieniem: Durable Object (wywołania przetwarzane po kolei) — batch wysłany nie jest wysyłany
  ponownie przez `LOCK_TTL_SECONDS` (300 s), nawet przy równoległych zgłoszeniach. Nieudany dispatch zwalnia blokadę i zwraca limit.
- Stan runu (od 03.12.2026): dispatch z `return_run_details` daje `run_id`; przy `book_progress`/`book_manifest` Worker pyta
  GitHub o run (najwyżej co `RUN_CHECK_SECONDS`). Run trwa → blokada przedłużona; run zakończony, a batch niegotowy →
  natychmiastowe zwolnienie i jedno auto-ponowienie (`MAX_ATTEMPTS`=2), potem `failed` (wstrzymany `FAILED_HOLD_SECONDS`, 6 h;
  widoczny jako `failed_batches` / `worker.failed`).
- Dzienne limity (doba UTC): `MAX_BATCHES_PER_DAY` (20), `MAX_DISPATCHES_PER_DAY` (20), `MAX_USD_PER_DAY` (10) przy
  `EST_USD_PER_BATCH` (0,52 = zmierzony batch 250 zdań, tryb lite + Sonnet sync, 03.12.2026).
- Limit zapytań na minutę: na IP (`RATE_PER_IP_PER_MIN`, REST) i globalny (`RATE_GLOBAL_PER_MIN`, REST + MCP).

## Lokalnie

```bash
npm install                      # w katalogu głównym repo
cd services/batches
npm test                         # vitest w workerd, atrapa GitHuba, żadnych prawdziwych wywołań
npm run typecheck
npm run build:dry                # sprawdzenie konfiguracji wrangler bez wdrażania
cp .dev.vars.example .dev.vars && npm run dev   # http://localhost:8787
```
