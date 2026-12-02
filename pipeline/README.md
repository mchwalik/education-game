# pipeline — przygotowanie paczki książki

Python, uruchamiany w GitHub Actions (serwery GitHuba, nie komputer Marcina). Na żądanie (`repository_dispatch` z Workera)
pobiera książkę z Project Gutenberg, czyści tekst, dzieli na zdania, taguje, wzbogaca modelem językowym i wysyła paczkę
**manifest książki** i **paczkę na rozdział** do API Workera (R2). Przetwarza **rozdział po rozdziale** — po każdym rozdziale
wysyła TYLKO ten rozdział i mały manifest (ruch rośnie liniowo, nie kwadratowo), więc czytanie może ruszyć od pierwszego
gotowego rozdziału.

Format i identyfikatory: `packages/contracts` (źródło prawdy; schematy `book-manifest` i `chapter-package` w `packages/contracts/schemas/`).
Pipeline nie definiuje własnych formatów.

## Etapy (moduły w `eg_pipeline/`)

| etap | moduł | co robi |
|---|---|---|
| 1 | `fetch.py` | numer → repo GITenberg (TSV z gitberg), drabinka nazw pliku `<ID>.txt` → `<ID>-0.txt` → `<ID>-8.txt`, 429 (i 5xx) z powtórzeniem po 2 s |
| 2 | `clean.py` | 8 wymagań parsera: znaczniki START/END bez wymogu tytułu; ucięcie `End of Project Gutenberg's…`; CRLF→LF bez zakładania kodowania; dwie konwencje nagłówka rozdziału; odrzucenie spisu treści; usunięcie inicjału `\|`; zdjęcie `_emfazy_` z zachowaniem zakresów kursywy; normalizacja cudzysłowów/apostrofów i ligatur `æ`/`œ` (dodatkowo: pauza `—` → `--`, bo kontrakt zna tylko separator `--`) |
| 3 | `segment.py` | stanza `tokenize` osobno dla każdego akapitu (konwencja: `"Marilla!" she cried.` = jedno zdanie) |
| 4 | `annotate.py`, `labels.py` | spaCy `en_core_web_sm`: UPOS, lemat, zależności; flagi `func` (reguła z BRIEF, wyjątek `dep=prt`), `pn`; czasowniki frazowe (`prt`); fragmenty = słowa z przylegającą interpunkcją, separator `--` |
| 5 | `enrich.py`, `llm.py`, `prompts.py`, `mock_data.py`, `validators.py` | adapter Claude API: tłumaczenia zdań wsadowo (paczki po `EG_SENTENCES_PER_REQUEST` zdań), `gl`/`ctx` słów, frazy, materiały gier; wersja promptu w `provenance`; tryb `--mock` |
| 6 | `package.py`, `validate.py` | paczka rozdziału `chapters/NN.json` (zdania, frazy, leksykon, gry, `provenance` — wszystko lokalne dla rozdziału) i `manifest.json`; walidacja PER ROZDZIAŁ: `eg_contracts.validate_chapter_package` / `validate_book_manifest` (schemat + spójność) + kontrola krzyżowa rozdział ↔ manifest |
| 7 | `upload.py` | `PUT /v1/books/:id/chapters/:n` (rozdział), potem `PUT /v1/books/:id/manifest`; `POST /v1/books/:id/status` (`started`, `error`); Bearer `PIPELINE_TOKEN` + opcjonalnie nagłówki service tokenu Cloudflare Access |

Orkiestracja: `pipeline.py`. Pomiar czasu etapów: `timing.py` (w `report.json`). Weryfikacja metody: `verify.py` + `canonical.json`.

## Uruchomienie lokalnie

```bash
cd pipeline
python3 -m venv .venv && . .venv/bin/activate
pip install torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu   # stanza wymaga torch; wariant CPU
pip install -r requirements-dev.txt
python -m eg_pipeline models            # jednorazowo: model tokenizera stanza (~/.cache/stanza)

# pełny przebieg w trybie mock (bez API, bez kosztów), 2 rozdziały, z pobraniem tekstu #45:
python -m eg_pipeline run --book 45 --mock --chapters 1-2 --out out/book
# offline, z lokalnego pliku:
python -m eg_pipeline run --book 45 --mock --source-file /ścieżka/45.txt --out out/book
# weryfikacja liczb kanonicznych (zdania/akapity/rozdziały) dla całej książki:
python -m eg_pipeline verify --book 45
```

Wynik: `out/book/manifest.json`, `out/book/chapters/NN.json` (po jednym na rozdział), `out/book/report.json` (liczby, rozmiary paczek rozdziałów min/mediana/max/suma, czas etapów, tokeny, koszt, walidacja, ostrzeżenia).
Postęp idzie na stderr, raport JSON na stdout.

## Tryb mock

`--mock` podstawia `MockLLM` (`llm.py` + `mock_data.py`): deterministyczne odpowiedzi w **tym samym formacie JSON** co prawdziwy
model, więc parsowanie, walidacja i scalanie przechodzą identyczną ścieżkę. Żadnej sieci do Anthropic, zero tokenów, nazwa modelu w
`provenance` to `mock-llm`. Przebieg bez `--mock` i bez `EG_LLM_MODEL` kończy się czytelnym błędem (patrz „Do decyzji”).

## Testy

```bash
cd pipeline && python -m pytest                 # 83 testy (stanza i spaCy ładowane raz na sesję)
EG_REAL_TESTS=1 python -m pytest tests/test_real45.py   # prawdziwy tekst #45 z sieci (kilka minut CPU)
```

Testy etapów: `test_fetch` (atrapa HTTP: drabinka, 429, 404), `test_clean` (każde z 8 wymagań osobno), `test_segment`,
`test_annotate`, `test_enrich` (atrapa modelu, powtórzenia, odrzucanie błędnych odpowiedzi), `test_llm` (fałszywy klient
`anthropic` dla sync i batch, budżet, koszt), `test_upload_pipeline` (lokalny serwer HTTP jako atrapa API: kolejność PUT/POST,
nagłówki, ponowienia, zgłoszenie błędu; CLI).

## Konfiguracja (zmienne środowiskowe, jedno miejsce: `config.py`)

| zmienna | znaczenie | domyślnie |
|---|---|---|
| `EG_LLM_MODEL` | nazwa modelu Claude | **placeholder `DO-USTALENIA-PRZEZ-MARCINA`** (prawdziwy przebieg odmawia startu) |
| `EG_LLM_MODE` | `sync` (Messages API) albo `batch` (Message Batches API) | `sync` lokalnie, `batch` w workflow |
| `EG_SENTENCES_PER_REQUEST` | zdań na żądanie | 12 |
| `EG_LLM_MAX_TOKENS` | limit odpowiedzi na żądanie | 8000 |
| `EG_GAMES_PER_CHAPTER` | zdań-kandydatów do gier na rozdział | 8 |
| `EG_TOKEN_BUDGET` | twardy limit tokenów (wejście+wyjście) na przebieg; 0 = brak | brak (**do decyzji**) |
| `EG_PRICE_INPUT_PER_MTOK`, `EG_PRICE_OUTPUT_PER_MTOK` | ceny za milion tokenów do raportu kosztu | brak → koszt „nieustalony” |
| `EG_BATCH_DISCOUNT` | zniżka Batch API w szacunku kosztu | 0.5 (z dokumentacji, patrz niżej) |
| `EG_BATCH_POLL_SECONDS`, `EG_BATCH_TIMEOUT_SECONDS` | odpytywanie partii | 30 s, 7200 s |
| `ANTHROPIC_API_KEY` | klucz API — czyta go pakiet `anthropic`; nigdy w kodzie ani logach | — |
| `API_BASE_URL`, `PIPELINE_TOKEN` | adres Workera i token pipeline'u (upload) | — |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | service token Cloudflare Access (nagłówki `CF-Access-Client-Id` / `CF-Access-Client-Secret`); wymagane, gdy Worker stoi za Access; oba albo żaden; nie trafiają do logów ani `repr()` | — |

Ceny nie są wpisane w kod (zasada: żadnych liczb z pamięci) — raport kosztu pokazuje tokeny, a kwotę dopiero po ustawieniu cen z
aktualnego cennika Anthropic.

## Claude API: sposób wywołania (źródła pobrane 02.12.2026)

- Messages API: <https://platform.claude.com/docs/en/api/messages> — `client.messages.create(model=…, max_tokens=…, system=[…], messages=[…])`;
  zużycie w `message.usage.input_tokens` / `output_tokens` (+ pola cache).
- Batch API: <https://platform.claude.com/docs/en/build-with-claude/batch-processing> —
  `client.messages.batches.create(requests=[{custom_id, params}])`, odpytywanie `client.messages.batches.retrieve(id).processing_status == "ended"`,
  wyniki `client.messages.batches.results(id)` (`result.type`: `succeeded` / `errored` / `canceled` / `expired`). Według dokumentacji: `custom_id`
  1–64 znaków `^[a-zA-Z0-9_-]{1,64}$`, partia do 100 000 żądań albo 256 MB, większość partii kończy się w ciągu godziny,
  wyniki dostępne 29 dni, zniżka 50% względem cen standardowych.
- Adapter (`llm.py`): `AnthropicSyncClient` i `AnthropicBatchClient` mają ten sam interfejs `complete(requests) -> responses`,
  sumują tokeny w `Usage` (raport kosztu per etap), sprawdzają budżet przed każdym wywołaniem/partią, a błędne odpowiedzi
  (zły JSON, ucięcie `max_tokens`, `errored`/`expired`) wracają jako błąd pojedynczego żądania; `enrich.run_json` powtarza je raz.
  Blok systemowy ma `cache_control: ephemeral` (jak w przykładzie z dokumentacji Batch API).
- Rozdział = jedna partia (żądania zdań + żądanie gier), po jej zakończeniu rozdział jest pakowany i wysyłany.

## Kontrakt z API Workera (`services/api`)

1. `POST /v1/books/gutenberg%3A45/status` `{"state":"started","chapters_total":38,"title":…,"author":…,"text_hash":…,"schema_version":"2.0"}`
2. `PUT /v1/books/gutenberg%3A45/manifest` — początkowy manifest (wszystkie rozdziały `pending`).
3. Po każdym rozdziale: `PUT …/chapters/N` (tylko ten rozdział; nagłówki `X-Content-Sha256`, `X-Text-Hash`, `X-Schema-Version`),
   potem `PUT …/manifest` z rozdziałem `ready` (sha256 + rozmiar). Gdy wszystkie rozdziały są `ready` → `import_done`.
4. Błąd: `POST …/status` `{"state":"error","message":…}`; krok „Zgłoś błąd do API” w workflow robi to samo, gdy pipeline padł przed zgłoszeniem.
5. Opcjonalnie nagłówki Cloudflare Access (`CF-Access-Client-Id` / `CF-Access-Client-Secret`) z env `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`
   (oba albo żaden; wartości nigdy w logach). Schematy walidatora: env `EG_SCHEMA_DIR`.

Walidacja jest per rozdział (schemat + spójność + kontrola krzyżowa z manifestem) — koszt liniowy, bez O(n²).

## Workflow `.github/workflows/book.yml`

- Wyzwalacze: `repository_dispatch` typu `import_book` (`client_payload.book_id`, np. `gutenberg:45`) oraz `workflow_dispatch`
  (ręcznie: `book_id`, `chapters`, `mock`, `upload`). Uwaga: GitHub uruchamia `repository_dispatch` tylko dla workflow z gałęzi domyślnej.
- Python 3.13 (jak `ci.yml`), cache pip (`actions/setup-python`), cache modelu stanza (`~/.cache/stanza`), torch w wersji CPU.
- `repository_dispatch` = zawsze prawdziwy przebieg z uploadem; ręczne uruchomienie domyślnie `mock=true`, `upload=false`.
- `timeout-minutes: 240`, współbieżność per książka (bez anulowania trwającego przebiegu).
- Artefakt (7 dni): `manifest.json` + `chapters/*.json` + `report.json`; podsumowanie (czas etapów, tokeny, koszt) w zakładce przebiegu.

### Sekrety i zmienne do ustawienia przez Marcina (GitHub → Settings → Secrets and variables → Actions)

| rodzaj | nazwa | skąd |
|---|---|---|
| secret | `ANTHROPIC_API_KEY` | konsola Anthropic (klucz API) |
| secret | `PIPELINE_TOKEN` | ta sama wartość co sekret `PIPELINE_TOKEN` Workera (`wrangler secret put PIPELINE_TOKEN`) |
| secret | `API_BASE_URL` | adres wdrożonego Workera, bez końcowego `/` |
| variable | `EG_LLM_MODEL` | **decyzja Marcina** (patrz niżej) |
| variable (opcjonalnie) | `EG_LLM_MODE`, `EG_TOKEN_BUDGET`, `EG_PRICE_INPUT_PER_MTOK`, `EG_PRICE_OUTPUT_PER_MTOK` | — |

Po stronie Workera dispatch wymaga `GITHUB_DISPATCH_TOKEN` i `GITHUB_REPO` (patrz `services/api`).

## Do decyzji Marcina (świadomie nierozstrzygnięte)

1. **Domyślny model Claude** (`EG_LLM_MODEL`) — w kodzie jest tylko placeholder; bez ustawienia prawdziwy przebieg się nie uruchomi.
   Dokumentacja Anthropic opisuje rodzinę modeli i ceny; wybór (jakość tłumaczeń i glos kontekstowych vs. koszt) wymaga próby na kilku rozdziałach.
2. **Budżet tokenów** (`EG_TOKEN_BUDGET`) i tryb `sync` vs `batch` (batch tańszy wg dokumentacji, ale asynchroniczny — pierwszy rozdział
   pojawia się po zakończeniu pierwszej partii, nie po sekundach).
3. **Walidatory gier 3 (Definicja) i 4 (Podstawienie)** — jest tylko interfejs (`validators.py`: `GameValidator`, `ValidationResult`, rejestr
   `REGISTRY`) i atrapy `definition-leak@0` / `substitution-check@0`, które NIE zatwierdzają żadnego zadania (`validated=false`).
   Gry 1 i 2 mają tylko walidację strukturalną (`gap-structure@1`, `scramble-structure@1`). Dopóki walidatory 3 i 4 nie powstaną, aplikacja nie ma z czego losować zadań Definicji i Podstawienia.
4. Jakość i prompty `enrich-v1` (`prompts.py`) — napisane pod format, nie dostrojone na prawdziwym modelu (brak klucza). Każda zmiana promptu = nowy `PROMPT_VERSION`.

## Znane ograniczenia

- Rozmiar paczki: jedna paczka = jeden rozdział (`chapters/NN.json`); `MAX_PACKAGE_BYTES` w Workerze dotyczy teraz pojedynczego rozdziału. Leksykon jest per rozdział, więc suma paczek jest większa niż dawny monolit (18 299 621 B vs 17 378 666 B, +5,3%).
- Pierwsze zdanie rozdziału zaczynającego się od `MRS.` (kapitaliki + skrót) jest dzielone po `MRS.` przez stanza — to ta sama metoda, z której pochodzą liczby kanoniczne (6 751), więc nie jest zmieniane.
- Frazy (`phrases`) i `po`/`phrase_only` zależą od odpowiedzi modelu; atrapa generuje frazy regułą (co siódme zdanie), tylko do testów.

## Pomiary (02.12.2026, sandbox 2 rdzenie CPU współdzielone z innymi procesami — czasy zawyżone i zmienne)

Metoda: `StageTimer` (`time.perf_counter`) w `report.json`; liczby z przebiegów opisanych w raporcie końcowym.

- `verify --book 45`: **6 751 zdań · 1 787 akapitów · 38 rozdziałów** = liczby kanoniczne z BRIEF (zgodność pełna, 0 ostrzeżeń).
- Pełny przebieg `--mock` dla #45 (`python -m eg_pipeline run --book 45 --mock`, 38 rozdziałów, walidacja schemat + spójność `ok`): paczki rozdziałów min 224 888 B / mediana 451 195 B / max 922 493 B, suma 18 299 621 B, manifest 8 494 B; czas ścienny 63,4 s (segmentacja 41,8 s, adnotacja 9,0 s, walidacja 7,6 s w 77 wywołaniach, ok. 0,1–0,35 s na rozdział).
- Najwolniejszy etap to segmentacja stanza (CPU); walidacja jest per rozdział (liniowa).
