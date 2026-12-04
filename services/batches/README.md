# @eg/batches — Worker uruchamiający kolejne batche książki

Mały Cloudflare Worker (`eg-batches`) dla aplikacji-artefaktu Education game. Aplikacja zgłasza, dokąd czytelnik doczytał,
a Worker sam uruchamia w GitHub Actions przetwarzanie brakujących batchy (reguła: okno `1…k+LOOKAHEAD`, produkcyjnie LOOKAHEAD=1 — po skończeniu batcha k rusza k+2).
Klucz GitHub jest tylko w sekrecie Workera, nigdy w aplikacji. Instrukcja wdrożenia dla właściciela: [WDROZENIE.md](WDROZENIE.md).

Stan: kod i testy gotowe (44 testy, atrapa GitHuba). Na konto Cloudflare nic nie jest wdrożone.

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

| narzędzie           | wejście                                      | wynik (`result.payload` w artefakcie)                                                                                                                                                                      |
| ------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `book_progress`     | `{book: "45", sentence_id: "g45:c03:s0120"}` | `{k, window, requested, in_progress, deferred, limited, runs, failed, usage, jump?, audio?}` — jak REST `progress`                                                                                         |
| `book_manifest`     | `{book}`                                     | `{book_id, etag, manifest}`                                                                                                                                                                                |
| `book_batch`        | `{book, n, offset?}`                         | `{book_id, batch, etag, offset, next_offset, total_chars, chunk}` — kawałki po 256 Ki znaków; skleić i `JSON.parse`                                                                                        |
| `book_search`       | `{query}` (tytuł/autor, 2–120 znaków)        | `{query, source: "gutendex"\|"gitenberg", hits:[{num, title, author, language, downloads, available}]}`                                                                                                    |
| `book_add`          | `{book}`                                     | walidacja (GITenberg, angielski, rozmiar) + batche startowe 1–2 (płatne); jak `book_progress` + `info`; idempotentne                                                                                       |
| `book_status`       | `{book}`                                     | diagnostyka: wysłane batche (`dispatching`/`dispatched`, czas, run_id) i dzisiejsze zużycie limitów                                                                                                        |
| `book_audio_meta`   | `{book, n}`                                  | treść `books/<num>/audio/NNN.json` (`v, book, n, voice, format, bitrate, sample_rate, bytes, asset, release, sentences[{sid,b0,b1,dur,words}], created`); brak → błąd `audio_not_ready` z `details.status` |
| `book_audio`        | `{book, n, from?, to?}`                      | `{book, n, from, to, total, data_b64, etag}` — bajty `[from,to)` MP3 z GitHub Release `audio-g<num>/bNNN.mp3`, maks. 196 608 B (base64 ≤ 262 144 znaków); `to` przycinane; `etag` stały dla wersji assetu  |
| `book_audio_status` | `{book}`                                     | audio wszystkich batchy (`pending/processing/ready/failed`, `audio_bytes`), audio zlecone przez Workera, dzienny limit audio                                                                               |

Audio (od 04.12.2026): `book_progress` zleca `book.yml` z wejściem `audio` (`true`, gdy jest miejsce w `MAX_AUDIO_BATCHES_PER_DAY`;
422 „Unexpected inputs” od starego `book.yml` → ponowienie bez `audio`) i uzupełnia przez `audio.yml` (`book`, `batches`) batche gotowe
tekstowo bez audio w oknie `k…k+LOOKAHEAD`. Limit audio jest osobny (minuty GitHub Actions), niezależny od `MAX_USD_PER_DAY`.
Bajty: API `releases/assets/{id}` (`Accept: application/octet-stream`, token `Contents: read`) → 302 na podpisany adres CDN
(bez `Authorization`) z nagłówkiem `Range`; gdy CDN odda cały plik (200), Worker trzyma go w pamięci izolatu (`AUDIO_MEM_CACHE_MB`).
Cache API (`caches.default`) nie działa na `*.workers.dev`, dlatego pamięć izolatu.

Tryb „cała książka” (offline, 04.12.2026, `AUDIO_WHOLE_BOOK="true"`): po oknie czytelnika (zawsze pierwsze, bez limitu
równoległości) Worker zleca audio pozostałych batchy z gotowym tekstem — od miejsca czytelnika w przód, potem wstecz — najwyżej
`MAX_AUDIO_IN_FLIGHT` batchy naraz (wszystkie książki; limit 20 równoległych jobów konta GitHub) i `MAX_AUDIO_BATCHES_PER_CALL`
na wywołanie; dzienny limit `MAX_AUDIO_BATCHES_PER_DAY` (60) z rezerwą `LOOKAHEAD+1` dla okna. Odpowiedź: `audio.whole_book =
{queued, limited}`. Cron Workera (`*/5 * * * *`) dokańcza audio książek czytanych w ostatnich `AUDIO_WHOLE_BOOK_HOURS` (24 h)
także przy zamkniętej aplikacji; tekstu (koszt modelu) cron nie zleca.

Przeskok (04.12.2026): czytelnik w batchu `k` za frontem gotowych batchy → zlecany jest tekst batcha `k` (osobny run `book.yml`
z `audio=true` i `from_sid` = zdanie czytelnika, szybki start audio zaraz po tekście) oraz `k+1…k+LOOKAHEAD`; nigdy dziury
`1…k-1` (bezpiecznik J8 bez kaskady). Odpowiedź: `k` = batch czytelnika, `jump: {front}`. `book.yml` bez wejścia `from_sid`
(422) → ponowienie z `audio`, bez `from_sid`.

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
