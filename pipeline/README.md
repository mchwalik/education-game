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
cd pipeline && python -m pytest                 # ok. 130 testów (stanza i spaCy ładowane raz na sesję)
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
| `EG_LLM_THINKING` | `off` = najniższe myślenie, jakie model przyjmuje (Sonnet 5.5: `thinking: {type: between_tools}`; Haiku 5.5 / starsze: `{type: disabled}`; Opus 5.5 nie pozwala wyłączyć — pole pomijane); `default` = bez pola `thinking` (adaptacyjne myślenie). Wchodzi do klucza cache. Źródło: platform.claude.com/docs/en/build-with-claude/thinking | off |
| `EG_LLM_EFFORT` | `output_config.effort`: low/medium/high/xhigh/max; puste = domyślny poziom modelu. Przy `off` tylko ≤ high. Wchodzi do klucza cache | (puste) |
| `EG_GAMES_PER_CHAPTER` | zdań-kandydatów do gier na rozdział | 8 |
| `EG_DAILY` | tryb batchy: `0` wyłącza zadanie „daily” (zdania z codziennego języka, `games.daily`; jedno dodatkowe żądanie modelu na batch, liczba zdań = max(12, kandydaci gier batcha), do 40) | włączone |
| `EG_TOKEN_BUDGET` | twardy limit tokenów (wejście+wyjście) na przebieg; **WYMAGANY w prawdziwym przebiegu** (bez niego odmowa startu, jak przy `EG_LLM_MODEL`); w `--mock` niepotrzebny | brak (wartość wybiera Marcin) |
| `EG_CHAPTERS_PER_WAVE` | ile rozdziałów w jednym wywołaniu modelu (fala); tryb batch: jedna partia na falę | batch: wszystkie wybrane; sync: 1 |
| `EG_RUN_DEADLINE_SECONDS` | limit czasu przebiegu; po nim anulowanie partii i wyjście „do wznowienia” (kod 3); 0 = bez limitu; musi być mniejszy niż `timeout-minutes` w `book.yml` | 13200 |
| `EG_FIT_MODEL` | model językowy oceny dopasowania podstawienia (gra 4, `validators.py`); `off` = bez modelu (podstawienia pokrewne odrzucane) | `distilbert/distilgpt2` |
| `EG_PRICE_INPUT_PER_MTOK`, `EG_PRICE_OUTPUT_PER_MTOK` | ceny za milion tokenów do raportu kosztu (wejście / wyjście) | brak → `estimated_cost: null`, raport pokazuje same tokeny |
| `EG_PRICE_CACHE_READ_PER_MTOK`, `EG_PRICE_CACHE_WRITE_PER_MTOK` | ceny za milion tokenów promptu czytanych z / zapisywanych do cache promptów API; wymagane tylko, gdy przebieg miał takie tokeny | brak (przy niezerowych tokenach cache) → `estimated_cost: null` |
| `EG_BATCH_DISCOUNT` | zniżka Batch API w szacunku kosztu | 0.5 (z dokumentacji, patrz niżej) |
| `EG_BATCH_POLL_SECONDS`, `EG_BATCH_TIMEOUT_SECONDS` | odpytywanie partii | 30 s, 7200 s |
| `EG_ENRICH_MODE` | `lite` („wariant A”, prompt `enrich-lite-v4`: model zwraca tylko pl + pary + frazy; `ctx` liczy `align.py`, `gl` etap „lexicon” raz na lemat+UPOS) albo `full` (prompt `enrich-v3.4`: pl + `gl`/`ctx` każdego słowa + frazy); reguły tłumaczenia i fraz wspólne dla obu (stałe w `prompts.py`); w workflow także pole formularza `enrich_mode`. Produkcja (decyzja Marcina 03.12.2026): lite + Sonnet 5.5, myślenie `off`, `EG_LLM_MAX_TOKENS=16000` | `lite` |
| `EG_ALIGN_MODEL`, `EG_ALIGN_LAYER`, `EG_ALIGN_METHOD`, `EG_ALIGN_THRESHOLD`, `EG_ALIGN_FALLBACK`, `EG_ALIGN_THREADS` | tryb lite: model i ustawienia dopasowania EN-PL (`align.py`); `EG_ALIGN_THREADS` = `torch.set_num_threads` (0 = bez zmian); model w cache `~/.cache/huggingface` workflow | `aneuraz/awesome-align-with-co`, 8, `softmax`, `1e-6`, wyłączony, 1 |
| `EG_TEXT_WINDOW` | tryb batchy z `--from-sid` (przeskok czytelnika): zdań szybkiego okna tekstu od miejsca czytelnika → `batches/NNN.partial.json` zaraz po odpowiedzi modelu dla okna (patrz „Szybkie okno tekstu”) | 12 |
| `EG_ALIGN_WORKERS` | tryb lite: wątki align liczące `ctx` w tle zaraz po każdej odpowiedzi porcji zdań (w czasie oczekiwania na resztę); 0 = align po wszystkich odpowiedziach (jak przed 04.12.2026) | 2 |
| `EG_LEXICON_PER_REQUEST` | tryb lite: lematów na jedno zapytanie etapu „lexicon” | 120 |
| `EG_LEXICON_PATH` | tryb lite: plik słownika glos (`lemat\|UPOS` → `gl`), wspólny dla rozdziałów; workflow pobiera go z gałęzi docelowej (`books/<num>/meta/lexicon.json`) i po rozdziale dopisuje nowe wpisy | `<out>/lexicon.json` |
| `ANTHROPIC_API_KEY` | klucz API — czyta go pakiet `anthropic`; nigdy w kodzie ani logach | — |
| `API_BASE_URL`, `PIPELINE_TOKEN` | adres Workera i token pipeline'u (upload) | — |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | service token Cloudflare Access (nagłówki `CF-Access-Client-Id` / `CF-Access-Client-Secret`); wymagane, gdy Worker stoi za Access; oba albo żaden; nie trafiają do logów ani `repr()` | — |

Ceny nie są wpisane w kod (zasada: żadnych liczb z pamięci) — raport kosztu pokazuje tokeny (`input_tokens`, `output_tokens`,
`cache_read_tokens`, `cache_write_tokens`, `total_tokens`), a kwotę (`estimated_cost`) dopiero po ustawieniu cen z aktualnego cennika
Anthropic w zmiennych `EG_PRICE_*`. Każda kategoria tokenów, która w przebiegu wystąpiła, musi mieć swoją cenę; gdy którejś brakuje,
`estimated_cost` = `null`, a `cost_note` wymienia brakujące zmienne (wcześniej tokeny cache liczono po cenie wejścia — to było założenie o
stawkach, więc zostało usunięte).

## Szybkie okno tekstu (from_sid, od 04.12.2026, gałąź text-speedup)

Przeskok czytelnika do batcha bez tekstu: `run --batches N --from-sid g45:c06:s0103` (workflow: wejście `from_sid` /
`client_payload.from_sid`, to samo co dla szybkiego startu audio). Porcja `EG_TEXT_WINDOW` (12) zdań od `from_sid` (w obrębie
batcha) i glosy ich nowych lematów idą **osobnym, małym wywołaniem w wątku obok** reszty batcha (wysłanym jako pierwsze). Zaraz
po odpowiedzi: `ctx` (align) dla zdań okna, paczki fragmentów i zapis `books/<num>/batches/NNN.partial.json`:

```
{schema_version, book_id, text_hash, batch, partial: {from_sid, last_sid, sentences}, chapters: [paczki fragmentów jak w NNN.json]}
```

Bez pola `partial` to zwykły plik batcha z podzbiorem zdań (walidacja `validate_batch_partial` w `eg_contracts.py`: koperta,
paczki, zgodność z manifestem: rozdziały i zakres zdań batcha). Gry w pliku częściowym są puste, `n` tokenów i
`sentence_count` liczone w obrębie okna, a glosy odrzucone przez `clean_gloss` (zwykle 0–4 lematy na batch) są puste —
naprawa glos idzie dopiero po zapisie okna. **Pełny `NNN.json`, manifest i ich kontrakt — bez zmian**; po zapisaniu pełnego
batcha (status `ready`) plik częściowy jest usuwany. Pełny batch składa się z odpowiedzi obu wywołań (okno nie jest wysyłane
drugi raz; zmienia się tylko podział zdań na porcje przy krawędziach okna) — te same prompty i model. Błąd okna nie psuje
batcha (raport: `window`). Czytelnicy (Worker, aplikacja, szybki start audio) mogą czytać `NNN.partial.json`, gdy `NNN.json`
jeszcze nie ma (404) — do zrobienia po ich stronie.

### Szybki start audio z samego angielskiego (od 04.12.2026, gałąź audio-from-en)

Przed wywołaniami modelu językowego (zaraz po segmentacji i anotacji) ten sam plik `NNN.partial.json` jest zapisywany w wersji
**tylko po angielsku**: `partial.en_only = true`, `pl = ""`, bez fraz, glos i gier, co najmniej 8 zdań od `from_sid` (okno
audio), w tle (raport: `window_en`). `sentence_id`, `text` i tokeny (`t`, `upos`, `lem`, `sep`) są te same co w pełnym `NNN.json`
(enrich nie zmienia tokenów, tylko dopisuje `gl`/`ctx`/`ph`), więc czasy wyrazów audio `words[[ti,…]]` pasują do pełnego batcha;
klucz cache zdania audio (`sentence_key`) też jest ten sam. Kolejność na gałęzi: EN → okno z tłumaczeniem → pełny batch →
usunięcie pliku częściowego. Kontrakt: `validate_batch_partial` przyjmuje `en_only: true` (wtedy wszystkie `pl` puste).

`book.yml` z `from_sid` uruchamia job `audio_quick` (audio.yml z `quick_only` + `wait_text`) **równolegle z `build`**, zależny
tylko od `params`: środowisko audio i model Kokoro ładują się od razu, potem `eg_pipeline.audio_text` czeka (Contents API, co
1 s; najwyżej `EG_AUDIO_TEXT_WAIT` = 300 s) na plik częściowy (EN albo z tłumaczeniem) lub pełny batch. Etap 1 syntetyzuje
i publikuje `EG_AUDIO_QUICK_FIRST` (2) zdania (meta `partial: true`), etap 2 dokłada resztę okna `EG_AUDIO_QUICK_SENTENCES`
(8; zdania etapu 1 z cache). Job `audio` po tekście nie dostaje już `from_sid`. Worker: `book_batch {partial: true}` oddaje
`NNN.partial.json`.

**Tekst okna liczony w jobie audio (tor K, 04.12.2026).** Job `quick` nie musi czekać na job tekstu (przywracanie środowiska
z torchem ok. 23 s): `eg_pipeline.quick_text local` liczy okno `EG_AUDIO_QUICK_SENTENCES` zdań od `from_sid` sam, w tle, w lekkim
środowisku `requirements-audio-quick.txt` (audio + spaCy, bez torcha i stanzy): źródło i segmentacja z cache segmentacji joba
tekstu (`out/book/.cache`, ten sam klucz actions/cache `segcache-<num>-…`; nazwa pliku z text_hash, wersją stanzy z
`requirements.txt` i hashem kodu), `clean_book` (text_hash musi być równy manifestowi), granice batcha z manifestu
(`quick-target --save-manifest`), anotacja spaCy zdań okna, dokument jak plik częściowy EN (`quick_text.en_window_doc` — ten
sam kod co w jobie tekstu). Etap 1 (`build --text-local`) bierze pierwszy gotowy tekst: plik lokalny (sprawdzany co 0,2 s)
albo plik z gałęzi (zapas, co 1 s); błąd lokalny (`<plik>.failed`: brak cache, inny text_hash) = tylko gałąź jak wcześniej.
Zgodność: `sentence_id`, rozdział, akapit, `text` i pola anotacji tokenów (`t sep k lem upos func pn dep pos blk prt`)
identyczne z pełnym batchem (test `tests/test_quick_text.py`; w CI ostatni krok joba `quick` porównuje z plikiem joba tekstu
i wpisuje wynik do podsumowania). Pole `n` tokenu liczone w oknie (jak w pliku częściowym EN), audio go nie używa.
Próbna gałąź (`target_branch` ≠ `books`) publikuje audio do osobnego release `audio-g<num>-<gałąź>` (`audio_build.release_tag`).

Pozostałe przyspieszenia z tej samej gałęzi: `ctx` (align) liczony w tle po każdej odpowiedzi (`EG_ALIGN_WORKERS`), czas
każdego zapytania w logu (`[llm] <custom_id> <etap>: X s`) i raporcie (`llm.timings`, `llm.request_seconds`), model align
pobierany w workflow curl-em w tle od startu joba (`EG_ALIGN_LOCAL_DIR`, znacznik `.complete`), status `processing` w tle.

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
- **Fala** (`EG_CHAPTERS_PER_WAVE`) = kilka rozdziałów w jednym wywołaniu: żądania zdań i gier wszystkich rozdziałów fali idą razem
  (żądanie gier nie zależy od odpowiedzi zdań). W trybie batch domyślnie cała książka to jedna partia (dawniej ≥ 2 KOLEJNE partie na rozdział,
  ≥ 76 dla 38 rozdziałów — nie mieściło się w limicie zadania); w sync fala = 1 rozdział (pierwszy rozdział gotowy od razu). Po odpowiedzi fali
  każdy rozdział jest pakowany, walidowany i wysyłany osobno.
- **Ucięta odpowiedź** (`stop_reason = max_tokens`): żądanie nie jest ponawiane identycznie, tylko dzielone — porcja zdań na dwie
  połówki (rekurencyjnie, aż do jednego zdania), pojedyncze zdanie lub żądanie gier raz z dwa razy większym `max_tokens`
  (identyfikatory z przyrostkami `-a`/`-b`/`-x2`). Pozostałe żądania i ich klucze w cache się nie zmieniają.
  Fakt ucięcia jest zapisywany w cache (`<klucz>.truncated.json`) zaraz po odebraniu odpowiedzi, przed podziałem — wznowiony przebieg
  (po budżecie / limicie czasu w trakcie podziału) dzieli takie żądanie od razu, zamiast wysyłać je drugi raz w całości (`cache.truncated_hits` w raporcie).
- **Limit czasu**: partia po przekroczeniu `EG_BATCH_TIMEOUT_SECONDS` albo `EG_RUN_DEADLINE_SECONDS` jest **anulowana** (`batches.cancel`),
  odbierane są wyniki, które zdążyły się policzyć (zapis do cache), a przebieg kończy się kodem 3 („do wznowienia”) i zgłoszeniem `error` do API
  (`PRZERWANO DO WZNOWIENIA …`). Partia w toku jest zapamiętana (`llm-cache/batches/`): ponowny przebieg DOŁĄCZA do niej zamiast tworzyć drugą.

## Budżet tokenów (twardy bezpiecznik)

- `EG_TOKEN_BUDGET` jest wymagany w prawdziwym przebiegu. Przed KAŻDYM wywołaniem (sync: żądaniem; batch: całą partią) sprawdzamy
  `zużycie + szacunek wywołania <= budżet`; szacunek to górna granica: bajty `system+user` (token ma ≥ 1 bajt, więc to nie jest zgadywanie
  współczynnika) + `max_tokens` wyjścia. Przekroczenie = twarde zatrzymanie **przed wysłaniem**: `BudgetExceeded`, raport w `report.json`
  (`budget_stop`: limit, zużycie, szacunek wywołania, podpowiedź), status `error` w API, kod wyjścia 1. Szacunek jest pesymistyczny — po pierwszym
  przebiegu porównaj z rzeczywistym `llm.input_tokens/output_tokens` w raporcie i dobierz budżet.
- Budżet jest **per przebieg** (nie per książka/miesiąc); ponowienia błędnych odpowiedzi sumują się. Odpowiedzi z cache nie kosztują i nie liczą się.
  Nadal obowiązuje limit wydatków w konsoli Anthropic jako ostateczny bezpiecznik.

## Wznawianie

- **Cache odpowiedzi modelu**: `<out>/llm-cache/<sha256>.json` (jedna odpowiedź = jeden plik, klucz = model + wersja promptu + treść żądania).
  Zapisywane są tylko odpowiedzi poprawnie sparsowane; zapis atomowy. Ponowny przebieg (po błędzie uploadu, budżecie, limicie czasu) nie płaci za to,
  co już ma. W Actions katalog trzeba zachować między przebiegami (`actions/cache` albo artefakt — patrz „Zmiany w book.yml”).
- **Rozdziały gotowe**: przy `started` pipeline prosi API o listę rozdziałów `ready` (`include_ready_chapters`), pomija je i zachowuje w manifeście
  (API odrzuca manifest, który je cofa — 409 `chapter_regression`). Bez API: wznowienie z `manifest.json` i `chapters/` w katalogu wyjściowym.
- `--from-chapter N` — tylko rozdziały N..koniec; `--reimport` — regeneruj także rozdziały już gotowe (stare wersje zostają w manifeście, dopóki nowa
  nie zostanie wysłana i zatwierdzona). Kody wyjścia: 0 ok, 1 błąd (także budżet), 3 przerwano do wznowienia.

## Liczby kanoniczne w przebiegu (A6)

Dla książek z `canonical.json` (teraz #45) `run` sprawdza rozdziały, akapity i zdania PRZED wydatkiem i uploadem (segmentuje całą książkę, ok. minuty CPU)
i przerywa przy rozbieżności (`CanonicalMismatch`); gotowy rozdział z API o innej liczbie zdań też przerywa. `--ignore-canonical` tylko dla świadomej nowej
edycji (z `new_edition` w API). Dla książek bez liczb kanonicznych: ostrzeżenie w raporcie.

## Kontrakt z API Workera (`services/api`)

1. `POST /v1/books/gutenberg%3A45/status` `{"state":"started","chapters_total":38,"title":…,"author":…,"text_hash":…,"schema_version":"2.0","include_ready_chapters":true}`
   → odpowiedź `{book, ready_chapters:[{n, sha256, size, sentence_count}]}`. Inny `text_hash` przy książce z gotowymi rozdziałami = 409 `text_hash_changed`.
2. `PUT /v1/books/gutenberg%3A45/manifest` — początkowy manifest (rozdziały gotowe zachowane, reszta `pending`).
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
| variable (opcjonalnie) | `EG_LLM_MODE`, `EG_TOKEN_BUDGET`, `EG_PRICE_INPUT_PER_MTOK`, `EG_PRICE_OUTPUT_PER_MTOK`, `EG_PRICE_CACHE_READ_PER_MTOK`, `EG_PRICE_CACHE_WRITE_PER_MTOK` | — |

Po stronie Workera dispatch wymaga `GITHUB_DISPATCH_TOKEN` i `GITHUB_REPO` (patrz `services/api`).

## `.github/workflows/book.yml` — wdrożone (02.12.2026)

1. `env`: `EG_CHAPTERS_PER_WAVE`, `EG_RUN_DEADLINE_SECONDS`, `EG_FIT_MODEL` (domyślnie `distilbert/distilgpt2`), `EG_TOKEN_BUDGET`
   i `EG_LLM_MODEL` z `vars.*` (test `test_workflow` wymaga już wszystkich zmiennych z tabeli konfiguracji).
2. Cache odpowiedzi modelu: `actions/cache/restore` przed krokiem „Pipeline” i `actions/cache/save` z `if: always()` po nim,
   ścieżka `pipeline/out/book/llm-cache`, klucz `llm-cache-<numer>-${{ github.run_id }}-${{ github.run_attempt }}`, `restore-keys: llm-cache-<numer>-`.
3. Cache `~/.cache/huggingface` (model gry 4) obok cache `~/.cache/stanza`.
4. `timeout-minutes: 240` bez zmian; `EG_RUN_DEADLINE_SECONDS` (domyślnie 13200) musi być od niego mniejszy.
5. Kod wyjścia 3 = „do wznowienia”: krok „Pipeline” kończy się sukcesem z ostrzeżeniem i wpisem w podsumowaniu, więc krok
   „Zgłoś błąd do API” się nie uruchamia; ponowne uruchomienie workflow jest ręczne (albo z Workera).
6. Job `params` normalizuje numer książki (`gutenberg:45` → `45`) i waliduje `job_id` (UUID); job `build` ma grupę współbieżności
   `book-<numer>`, a `job_id` dostaje krok „Pipeline” w zmiennej `EG_JOB_ID`; pipeline dołącza go do zgłoszeń
   `POST /status` (pole `job_id`) i do `report.json`. API na dziś samo wybiera aktywne zadanie i tego pola nie czyta.

## Do decyzji Marcina (świadomie nierozstrzygnięte)

1. **Domyślny model Claude** (`EG_LLM_MODEL`) — w kodzie jest tylko placeholder; bez ustawienia prawdziwy przebieg się nie uruchomi.
   Dokumentacja Anthropic opisuje rodzinę modeli i ceny; wybór (jakość tłumaczeń i glos kontekstowych vs. koszt) wymaga próby na kilku rozdziałach.
2. **Wartość budżetu tokenów** (`EG_TOKEN_BUDGET`, wymagana) i tryb `sync` vs `batch` (batch tańszy wg dokumentacji, ale asynchroniczny — pierwszy rozdział
   pojawia się po zakończeniu pierwszej partii, nie po sekundach).
3. **Walidatory gier 3 i 4** są (`definition-leak@1`, `substitution-check@2` — od 03.12.2026 podstawienie musi czynić zdanie wyraźnie niedorzecznym (U007), patrz docstring `validators.py`; części mowy i lematy spaCy poprawia `posfix.py`, formę glos słownika — `lexicon.clean_gloss` + żądanie naprawcze); progi gry 4 są „DO KALIBRACJI”
   na kilkudziesięciu ocenionych ręcznie przykładach po pierwszym prawdziwym przebiegu. Gra 4 używa modelu językowego (distilgpt2, `transformers`,
   wagi ok. 337 MB z Hugging Face): w Actions trzeba cache'ować `~/.cache/huggingface`; bez modelu podstawienia pokrewne są odrzucane.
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
