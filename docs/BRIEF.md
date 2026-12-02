# Education game — brief infrastruktury (wspólny dla wszystkich agentów)

**Stan: szkielet gotowy (02.12.2026)** — wszystkie moduły zbudowane, repo zielone (lint, typecheck, testy, build, Playwright, pytest, actionlint). Poniższy brief to zapis założeń wyjściowych; wiążący opis API to `packages/contracts` (`schemas/index.json`) i `services/api/README.md`.

Stan: 02.12.2026. Etap: **szkielet infrastruktury, BEZ kodowania aplikacji** (żadnych ekranów, gier, logiki czytania).

## Czym jest aplikacja

Prywatna aplikacja do nauki angielskiego (jeden dorosły użytkownik, B1–C1, interfejs po polsku). PWA instalowalna na Android+Chrome i desktop. Czyta książki z Project Gutenberg (pierwsza: #45 „Anne of Green Gables”), użytkownik zapisuje słówka do kolekcji, potem utrwala je w 6 grach (Luka, Rozsypanka, Definicja, Podstawienie, Krzyżówka, Pary). Wiążący wzorzec wyglądu i logiki: zamrożony mockup (kopie ekranów w `docs/mockup/`, NIE zmieniać).

## Architektura (decyzja 02.12.2026)

- **apps/web** — PWA (Vite + TypeScript). Lokalna kopia danych w IndexedDB, działa offline, synchronizuje się z API.
- **services/api** — Cloudflare Worker + D1 (SQLite) + R2 (pliki paczek książek i audio). Źródło prawdy dla synchronizacji telefon↔komputer. Bramka dostępu: Cloudflare Access (aplikacja prywatna) — Worker weryfikuje nagłówek/JWT Access; w trybie lokalnym (dev) bramka wyłączona flagą.
- **pipeline** — Python, uruchamiany w GitHub Actions (serwery GitHuba, nie komputer Marcina). Na żądanie (repository_dispatch z Workera) przygotowuje paczkę książki: pobranie tekstu → czyszczenie → zdania → tagowanie/lematy → wzbogacenie modelem językowym (Claude API) → paczka JSON → upload do R2 przez API Workera.
- **packages/tts** — synteza mowy **Kokoro-82M w przeglądarce** (biblioteka `kokoro-js`, Transformers.js, WebGPU/WASM). Generowanie leniwe: bieżący + następny rozdział + zdania słówek z kolekcji. Plan awaryjny (jeśli na telefonie za wolno): generuje komputer i wysyła przez API do R2.
- **packages/contracts** — wspólne typy TypeScript + JSON Schema (źródło prawdy formatów). Python waliduje paczki przeciw JSON Schema.

## Układ repozytorium (monorepo, npm workspaces) i WŁASNOŚĆ katalogów

| katalog                                                                                                                                | właściciel                 |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `/` (package.json, tsconfig.base.json, README.md, CONTRIBUTING.md, .gitignore, .editorconfig), `apps/web/`, `.github/workflows/ci.yml` | agent REPO                 |
| `packages/contracts/`                                                                                                                  | agent CONTRACTS            |
| `services/api/`                                                                                                                        | agent API                  |
| `pipeline/`, `.github/workflows/book.yml`                                                                                              | agent PIPELINE             |
| `packages/tts/`, `apps/tts-lab/`                                                                                                       | agent TTS                  |
| `docs/`                                                                                                                                | koordynator (tylko czytać) |

**Nie pisz poza swoimi katalogami.** Jeśli potrzebujesz czegoś od innego modułu — opisz to w swoim raporcie jako „potrzeba od X”.

## Kontrakty — ustalenia wstępne (CONTRACTS formalizuje, reszta koduje pod te nazwy)

Identyfikatory:

- `book_id = "gutenberg:45"`; `sentence_id = "g45:c04:s0072"` (lektura + rozdział + numer zdania, nigdy nie odtwarzane z ponownego pobrania); `text_hash` = sha256 oczyszczonego tekstu.
- Hasło (karta) — jednostka pamięci to **lemat**; `lemma_key = "en:<lemat>:<pos>"`, epoka w tożsamości: `item_id = "<lemma_key>#<epoka>"`. Frazy: `kind: "phrase"`, czasowniki frazowe: para (czasownik, cząstka).

Paczka książki (`book.json`, wersjonowana `schema_version`):

- `book`: {book_id, title, author, source, text_hash, chapters:[{n, title, sentence_count}]}
- `sentences[]`: {sentence_id, chapter, para, text, pl (tłumaczenie), tokens:[{t, sep, k (forma znormalizowana), lem, pos, upos, func (bool), pn (nazwa własna), dep, ph (indeks frazy|null), gl (znaczenie słownikowe PL), ctx (znaczenie w tym zdaniu PL)}]}
- `phrases[]`: {key, label, gl, ctx, occurrences:[{sentence_id, a, b}]}
- `lexicon{}`: lemat → {gl, pos, forms[]}
- `games{}`: materiały gier (definicje + dystraktory dla Definicji, podstawienia dla Podstawienia, opcje Luki) — z polem `validated` i nazwą walidatora.
- `provenance`: {pipeline_version, model (nazwa+wersja modelu językowego), prompt_version, generated_at}

Dziennik zdarzeń (tylko do dopisywania, synchronizowany): {event_id (uuid v7), type, ts (ISO), device_id, book_id?, payload{}}. Typy na start: `word_saved`, `word_removed` (haslo_usuniete), `removal_undone`, `rating` (Good/Hard/Again + gra), `reading_position`, `book_added`, `import_started`, `import_chapter_ready`, `import_done`, `import_error`, `hint_used`, `translation_revealed`. Harmonogram powtórek (FSRS) jest wyliczany z dziennika, nie przechowywany.

Synchronizacja (API Workera; wiążąca lista: `packages/contracts/schemas/index.json`): `POST /v1/events` (paczka zdarzeń, idempotentnie po event_id), `GET /v1/events?since=<cursor>` (kursor monotoniczny po stronie serwera), `GET /v1/books`, `POST /v1/books` (dodanie lektury → repository_dispatch do GitHub Actions), `GET /v1/books/:id` (książka, zadania importu, status rozdziałów), `POST /v1/books/:id/status` (postęp importu z pipeline’u), **paczka książki dzielona na manifest + rozdziały**: `PUT /v1/books/:id/manifest` i `PUT /v1/books/:id/chapters/:n` (upload przez pipeline, token pipeline), `GET /v1/books/:id/manifest` i `GET /v1/books/:id/chapters/:n` (odczyt przez aplikację; zastępują dawne `PUT/GET /v1/books/:id/package`), `PUT/GET /v1/audio/:sentence_id` oraz `PUT/GET /v1/audio/:sentence_id/meta` (opcjonalnie, plan awaryjny TTS).

## Fakty zmierzone wcześniej (używać, nie mierzyć ponownie)

- Tekst: `https://raw.githubusercontent.com/GITenberg/<repo>/master/<ID>.txt` — CORS `*`, działa. Mapa numer→repo: `https://raw.githubusercontent.com/gitenberg-dev/gitberg/master/gitenberg/data/GITenberg_repo_list.tsv`. Drabinka nazw pliku: `<ID>.txt` → `<ID>-0.txt` → `<ID>-8.txt`. GitHub zwraca sporadyczne 429 przy 8–12 równoległych żądaniach — jedno powtórzenie po 2 s.
- Parser czyszczenia — 8 wymagań: (1) regex `^\*\*\* ?(START|END) OF (THIS|THE) PROJECT GUTENBERG EBOOK` bez wymagania tytułu; (2) w GITenberg uciąć linię `End of Project Gutenberg's ...` przed znacznikiem; (3) CRLF→LF bez zakładania kodowania; (4) dwie konwencje nagłówka rozdziału: `CHAPTER I. Tytuł` oraz `CHAPTER I` z tytułem w osobnym akapicie; (5) odrzucić spis treści (wcięty 5 spacjami albo zwarty blok); (6) usunąć inicjał `|` z akapitów otwierających rozdział; (7) zdjąć emfazę `_słowo_` (zachować informację o kursywie); (8) normalizacja cudzysłowów/apostrofów typograficznych i ligatury `æ`.
- Liczby kanoniczne #45 (edycja GITenberg, stanza `tokenize` per akapit): **6 751 zdań · 1 787 akapitów · 38 rozdziałów**. Konwencja dialogowa: `"Marilla!" she cried.` = jedno zdanie.
- Podział na zdania: stanza `tokenize` per akapit (100% na złotym zbiorze 200 miejsc). Lematyzacja: `en_core_web_sm` + obowiązkowe tagowanie POS. Wyrazy funkcyjne: UPOS ∈ {DET, ADP, AUX, CCONJ, SCONJ, PART} lub PRON z PronType=Prs/Dem; wyjątek `dep=prt` (cząstka czasownika frazowego jest treściowa).
- Kokoro: pakiet `kokoro` z PyPI wymaga Pythona <3.13 (w sandboxie 3.13) — w Pythonie używać `kokoro-onnx`; w przeglądarce `kokoro-js`, model `onnx-community/Kokoro-82M-v1.0-ONNX` lub wariant `-timestamped` (znaczniki czasu słów).

## Zasady pracy (obowiązkowe)

- **Zakaz narzędzia WebFetch.** Strony i pliki pobierać wyłącznie przez Bash (curl / Python). Wyszukiwanie: WebSearch.
- **Żadnych liczb z pamięci** (cen, limitów, wydajności). Albo zmierzone komendą, albo z cytowanego źródła z adresem, albo oznaczone „nieustalone”.
- **Prawdziwe klucze nie istnieją w tym etapie.** Nie wymyślaj ich, nie proś o nie. Wszystko, co wymaga sekretu, czyta go ze zmiennej środowiskowej / sekretu (Cloudflare: `wrangler secret`, GitHub: `secrets.*`), a testy działają na atrapie (mock). Klucz nigdy nie trafia do kodu, logów ani plików.
- Środowisko: Node 22, Python 3.13, `pip install --break-system-packages`, npm działa; Playwright i `/usr/bin/google-chrome` są dostępne. Sieć sandboxa przez proxy z listą dozwolonych hostów (działają rejestry pakietów, GitHub raw, jsDelivr, archive.org; huggingface może być ograniczony — jeśli blokuje, zgłoś, nie obchodź).
- Każdy moduł ma działające testy uruchamiane jedną komendą i krótkie `README.md` (po polsku): co to jest, jak uruchomić lokalnie, jak przetestować, jakie sekrety są potrzebne przy wdrożeniu.
- Raport końcowy (po polsku, zwięźle): co zbudowano (drzewo plików), jak to przetestowano (komendy + wynik), co zmierzono (z metodą), czego nie dało się zrobić i dlaczego, „potrzeby od innych modułów”, „kroki wymagające Marcina” (konta, klucze, wdrożenie).
