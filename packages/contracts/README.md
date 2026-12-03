# @eg/contracts — wspólne kontrakty Education game

Źródło prawdy formatów wymienianych między modułami: **typy TypeScript + JSON Schema (draft 2020-12)**
dla paczki książki, dziennika zdarzeń, wpisu kolekcji, API synchronizacji, statusu importu, TTS i gier.
Aplikacja (`apps/web`), API (`services/api`) i TTS importują typy i walidatory z `@eg/contracts`;
pipeline w Pythonie wczytuje te same schematy z `schemas/*.schema.json`.

Pakiet nie zawiera żadnych sekretów i niczego nie wymaga do wdrożenia.

## Szybki start

```bash
npm install                       # z korzenia repozytorium (workspaces)
npm test -w @eg/contracts         # Vitest: fixtures, walidatory, pokrycie mockupu, test krzyżowy z Pythonem
npm run typecheck -w @eg/contracts
npm run generate -w @eg/contracts # po zmianie czegokolwiek w src/: schematy JSON, fixtures, tabele README
npm run check -w @eg/contracts    # to samo bez zapisu — kończy się błędem, gdy pliki generowane są nieaktualne
python3 -I packages/contracts/python/eg_contracts.py check-fixtures   # sam test Pythona (pip install jsonschema)
```

Użycie w TypeScript (importy z `src/index.ts`, bez kroku budowania — Vite, Vitest i wrangler/esbuild
czytają TS wprost):

```ts
import {
  validate,
  validateBookManifest,
  validateChapterPackage,
  parseLenient,
  makeSentenceId,
  itemId,
  lemmaKey,
  uuidv7,
} from '@eg/contracts';

const r = validate('event', body); // { ok: true, value } albo { ok: false, issues: [{ path, message }] }
```

Użycie w Pythonie (pipeline):

```python
import sys; sys.path.insert(0, "packages/contracts/python")
import eg_contracts as c
errors, problems = c.validate_chapter_package(chapter)   # oba puste = można wysłać na PUT /v1/books/:id/chapters/:n
errors, problems = c.validate_book_manifest(manifest)      # oba puste = można wysłać na PUT /v1/books/:id/manifest
```

## Dlaczego jedno źródło (TypeBox) i skąd pewność, że schematy zgadzają się z typami

**Wybór:** schematy piszemy raz, w TypeScript, biblioteką [TypeBox](https://github.com/sinclairzx81/typebox)
(`@sinclair/typebox`). Obiekt TypeBox **jest** schematem JSON (to zwykły obiekt JSON), a typ TS jest z niego
wyprowadzany (`Static<typeof X>`). Nie ma więc ani drugiej, ręcznie utrzymywanej wersji, ani tłumaczenia
„typy → schemat” (które zawsze gubi część reguł). Odrzucone alternatywy:

- _typy TS → generator schematów_ (`ts-json-schema-generator`): reguły takie jak `pattern`, `minimum`
  trzeba dopisywać w komentarzach JSDoc, a generator bywa zawodny przy unii/generykach;
- _Zod_: dobry do TS, ale schemat JSON jest tłumaczeniem, nie samym źródłem, a to właśnie JSON jest
  kontraktem dla Pythona;
- _ręcznie pisane schematy JSON + typy generowane z nich_ (`json-schema-to-ts`, `quicktype`): schematy
  w czystym JSON są długie i trudne w przeglądzie, a dla każdego kontraktu trzeba jeszcze utrzymać
  kod pomocniczy w TS.

**Walidator w aplikacji nie używa `eval`.** TypeBox `Value.Check` interpretuje schemat. Ajv generuje kod
funkcją `new Function`, co w Cloudflare Workerze jest zabronione
([wątek społeczności Cloudflare: „Code generation from strings disallowed for this context”](https://community.cloudflare.com/t/evalerror-code-generation-from-strings-disallowed-for-this-context/356430)),
a w PWA z ostrym CSP również byłoby kłopotem. Dlatego Ajv jest tylko w testach — jako **drugi,
niezależny walidator**, a trzecim jest Python `jsonschema`.

**Zgodność schemat ↔ typ ↔ Python pilnują testy:**

1. `schemas/*.schema.json` są **generowane** (`scripts/generate-schemas.ts`), a test
   `schemas-sync.test.ts` kończy się błędem, gdy plik na dysku różni się od wygenerowanego;
2. każdy schemat kompiluje się w Ajv w trybie `strict` (czyli jest poprawnym schematem 2020-12);
3. na **każdym** fixture (poprawnym i zepsutym) walidatory TypeBox, Ajv i Python dają ten sam werdykt;
4. testy typów (`expectTypeOf`) i `tsc --strict` sprawdzają, że `Static<>` ma oczekiwany kształt;
5. test pokrycia czyta zamrożony mockup i wymaga, by każde pole jego danych miało wiersz w tabeli
   mapowania (poniżej), a tabela jest generowana z `src/mockup-map.ts`.

Zasady wspólne dla wszystkich schematów: każdy obiekt ma `additionalProperties: false`; żadnych słów
kluczowych `format` (daty i UUID wyrażone wzorcami, bo `jsonschema` w Pythonie domyślnie nie sprawdza
formatów); żadnych krotek (w mockupie `prt` było tablicą `[a, b, key, gl]` — w kontrakcie jest
obiektem); wyliczenia to `enum`.

## Układ pakietu

```text
packages/contracts/
  src/            źródło prawdy (TypeBox) + funkcje pomocnicze
    common.ts       wzorce identyfikatorów, klocki schematów
    ids.ts          book_id / sentence_id / lemma_key / item_id, UUID v7
    text.ts         sentText / plainSentence / speechText / wordSpeech z mockupu
    book.ts game-materials.ts   paczka książki i materiały gier 1–4
    events.ts       koperta i payloady zdarzeń
    collection.ts import-job.ts api.ts tts.ts game.ts
    crossword.ts    pula zapasowa Krzyżówki (D4); dane: data/crossword-fallback.json
    integrity.ts    reguły spójności międzypolowej
    validate.ts     walidatory (bez eval), tryb ścisły i łagodny
    mockup-map.ts   mapowanie pól mockupu
  schemas/        GENEROWANE: 37 plików *.schema.json + index.json
  data/           GENEROWANE: crossword-fallback.json (z mockupu)
  fixtures/       valid/*.json + manifest.json (zepsute przypadki jako JSON Patch)
  python/         eg_contracts.py — walidacja i spójność dla pipeline'u
  scripts/        generatory (schematy, fixtures, tabele README) i pomiar (bench.ts)
  tests/          Vitest
```

## Kontrakty

### Identyfikatory

| Co             | Format                                                          | Przykład                                         | Uwagi                                                                                                           |
| -------------- | --------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `book_id`      | `gutenberg:<numer>`                                             | `gutenberg:45`                                   | na tym etapie tylko Project Gutenberg                                                                           |
| `sentence_id`  | `g<numer>:c<rozdział ≥2 cyfry>:s<zdanie ≥4 cyfry>`              | `g45:c04:s0072`                                  | numer zdania **w rozdziale**, od 1; nadawany raz, nigdy nie odtwarzany                                          |
| `lemma_key`    | `en:<lemat>` · `en:phrase:<klucz>` · `en:<czasownik>+<cząstka>` | `en:brook`, `en:phrase:by dint of`, `en:grow+up` | D1: tożsamość = sam lemat, BEZ części mowy (jak w mockupie); fraza → prefiks `phrase:`; czasownik frazowy → `+` |
| `item_id`      | `<lemma_key>#<epoka>`                                           | `en:brook#1`                                     | epoka ≥ 1                                                                                                       |
| `event_id`     | UUID v7                                                         |                                                  | `uuidv7()` w `ids.ts` (czas wstrzykiwalny, więc testowalne)                                                     |
| `device_id`    | `[A-Za-z0-9._-]{1,64}`                                          | `dev-phone-01`                                   | zarezerwowane: `server` (`RESERVED_DEVICE_IDS`) — klient go nie używa                                           |
| `ts` zdarzenia | `YYYY-MM-DDThh:mm:ss.sssZ`                                      | `2026-12-02T08:00:01.000Z`                       | D5: zawsze UTC z `Z` i dokładnie 3 cyframi ms (`eventTs()`); inne strefy odrzuca schemat                        |
| kursor         | tekst `[A-Za-z0-9_.-]{1,64}`                                    | `1042`                                           | nieprzezroczysty dla klienta; początek logu to `0`                                                              |

Lemat w kluczu jest normalizowany (`normalizeLemma`: NFC, małe litery, `’` → `'`, zwinięte spacje). Konstruktor:
`lemmaKey('word' | 'phrase' | 'pair', lemat)`; `parseItemId` zwraca `{ lemmaKey, lemma, epoch, kind }`. Część mowy
(`pos`) jest atrybutem leksykonu, materiałów gier i wpisu kolekcji — nie wchodzi do klucza, więc to samo słowo
zapisane z czytania i z gry daje ten sam wpis.
**Epoka** (BRIEF nie określał, kiedy rośnie — to jest doprecyzowanie kontraktu): pierwszy zapis lematu ma
epokę 1; ponowny zapis po `word_removed` (bez `removal_undone`) otwiera epokę następną. Zdarzenia
`rating` poprzedniej epoki nie wpływają na harmonogram nowej karty. Zapisanie już istniejącego,
niewycofanego hasła nie tworzy zdarzenia.

### Manifest książki i paczki rozdziałów (schematy `book-manifest`, `chapter-package`)

Zamiast jednej paczki całej książki: **manifest** `{ schema_version, book, chapters[], provenance }` (`book` bez
rozdziałów; `chapters[{n, title, status: pending|ready, sentence_count|null, package: {sha256, size, schema_version}|null}]`)
oraz **jedna paczka na rozdział** `{ schema_version, book_id, text_hash, chapter{n, title, sentence_count}, sentences[], phrases[], lexicon{}, games{}, provenance }`.
Wszystko w paczce rozdziału jest lokalne dla rozdziału (indeksy `ph`/`prt`, `phrases[]`, `lexicon{}` per rozdział).

**Tryb batchy** (batche na żądanie, 03.12.2026): manifest ma wtedy dodatkowo pola opcjonalne
`batching{target_sentences, first_sentences}`, `batches[{n, first_sid, last_sid, sentences, chapters[], status: pending|processing|ready}]`,
`batches_total`, `batches_ready`, `progress_pct` (0–100). Schemat sprawdza ich kształt; reguły spójności (numeracja 1..N,
rozłączne zakresy zdań, liczniki, `progress_pct`) — `check_batch_manifest` / `validate_batch_manifest` w Pythonie.

- `sentences[]`: `sentence_id, chapter, para (od 0, w obrębie rozdziału), text, pl, tokens[]`. `text` ma
  markery kursywy `_słowo_` i **musi** być równe złożonym tokenom (reguła `text_mismatch`).
- `tokens[]`: `t, sep (' ' | '--'), k, lem, upos, func` oraz opcjonalne `pn, dep, ph, pl, gl, ctx, pos, blk, cls, n, prt, po`
  (znaczenie każdego pola: tabela mapowania niżej i opisy w schemacie).
  `ph` = indeks w `phrases[]`; `prt` = `{a, b, key, gl}` (indeksy czasownika i cząstki, hasło, znaczenie),
  oba tokeny pary niosą identyczne `prt`, a cząstka ma `dep: 'prt'`.
- `phrases[]`: `key, label, gl, ctx, occurrences[{sentence_id, a, b, label?, ctx?}]` — jedno hasło
  na `key`, wiele wystąpień; etykieta i znaczenie w zdaniu mogą różnić się per wystąpienie.
- `lexicon{}`: lemat → `{gl, pos, forms[], phrase_only?}`.
- `games{}`: materiały gier 1–4 (Luka `gap`, Rozsypanka `scramble`, Definicja `definition`,
  Podstawienie `substitution`); **każde zadanie ma `validated` i `validator` (`nazwa@wersja`)**, a do puli
  losowania trafia tylko `validated: true`. Definicja niesie `leak` (wynik kontroli wycieku słowa do
  definicji), Podstawienie — `bad` (zdanie po podstawieniu jest nadal poprawne → brak dobrej odpowiedzi).
  Krzyżówka i Pary powstają w czasie działania z kolekcji (typy w `game.ts`).
- `provenance`: `pipeline_version, model{name, version}, prompt_version, generated_at`.

**Spójność, której nie wyrazi JSON Schema** (`checkChapterIntegrity` / `check_chapter_integrity`, `checkManifestIntegrity`, `checkChapterAgainstManifest`, te same kody
w TS i Pythonie, każdy ma test): `book_id_source, chapter_numbering, sentence_id_duplicate,
sentence_id_mismatch, chapter_mismatch, chapter_manifest_mismatch, manifest_chapter_state, sentence_order, para_order, text_mismatch,
phrase_index, phrase_occurrence, prt_invalid, lexicon_key, game_sentence_unknown, game_token_mismatch,
gap_options, definition_flag, definition_dist, substitution_flag`. Pipeline **musi** je uruchomić przed
uploadem (per rozdział); API waliduje manifest (`validateBookManifest`).

### Dziennik zdarzeń (schematy `event` i `event-payload.<typ>`)

Koperta: `{ event_id, type, ts, device_id, book_id?, payload }`. Dziennik jest tylko do dopisywania;
harmonogram FSRS jest wyliczany z dziennika. Każdy typ ma własny schemat payloadu
(`schemas/event-payload.<typ>.schema.json`), a `event.schema.json` to unia po stałej `type`.

<!-- EVENTS:BEGIN -->

| Typ                    | `book_id` w kopercie (ścisły schemat `Event`) | Pola payloadu (`?` = opcjonalne)                                                                                                   |
| ---------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `word_saved`           | opcjonalne                                    | `item_id`, `kind`, `word`, `lemma`, `gloss`, `gloss_ctx`?, `sentence_id`?, `sentence`?, `source`, `phrase_only`?                   |
| `word_removed`         | opcjonalne                                    | `item_id`                                                                                                                          |
| `removal_undone`       | opcjonalne                                    | `item_id`, `removed_event_id`                                                                                                      |
| `rating`               | opcjonalne                                    | `game`, `item_id`, `target_lemma`, `outcome`, `grade`, `task_id`, `hint_used`, `translation_revealed`, `sentence_id`?, `item_ids`? |
| `reading_position`     | wymagane                                      | `sentence_id`, `chapter`, `index`?                                                                                                 |
| `book_added`           | wymagane                                      | `title`, `author`?                                                                                                                 |
| `import_started`       | wymagane                                      | `job_id`, `trigger`?                                                                                                               |
| `import_chapter_ready` | wymagane                                      | `job_id`, `chapter`, `chapters_total`, `sentence_count`?                                                                           |
| `import_done`          | wymagane                                      | `job_id`, `package_sha256`, `size`, `text_hash`?, `sentence_count`?, `chapter_count`?, `schema_version`?                           |
| `import_error`         | wymagane                                      | `job_id`, `message`, `stage`?, `code`?, `retryable`?                                                                               |
| `hint_used`            | opcjonalne                                    | `game`, `item_id`?, `hint`                                                                                                         |
| `translation_revealed` | opcjonalne                                    | `context`, `sentence_id`?, `item_id`?, `game`?, `before_verdict`?                                                                  |

<!-- EVENTS:END -->

Lista typów jest **identyczna** w kontraktach (`EVENT_TYPES`) i w API (`services/api/src/validate.ts`
re-eksportuje `EVENT_TYPES`, `BOOK_ID_PATTERN` i `SENTENCE_ID_PATTERN` z tego pakietu). Typów
`answer_accepted` / `answer_removed` nie ma: w zamrożonym mockupie uznawanie odpowiedzi usunięto
(uwagi #36, #39, #40), więc mockup wygrywa. Pole `accepted_answers` we wpisie kolekcji zostaje tylko
dlatego, że kolekcja.html nadal je wyświetla („Twoje uznane odpowiedzi” + „Usuń” + wyszukiwarka) — nic go nie zasila, zawsze `[]`.

**Dwa poziomy walidacji.** Worker waliduje wyłącznie **kopertę** (`event-envelope`: `event_id` UUID v7, `type`
z listy, `ts`, `device_id` `[A-Za-z0-9._-]{1,64}`, `book_id` pominięty/`null`/`gutenberg:N`, `payload` dowolny
obiekt albo brak) — dzięki temu nowszy klient z dodatkowymi polami w payloadzie nie jest odrzucany, a
zdarzenia serwerowe i klienckie przechodzą jedną bramką. Ścisłe schematy payloadów (`event`,
`event-payload.<typ>`) służą klientom do budowania zdarzeń i testom. Zdarzenia serwerowe mają
`device_id: "server"` (`SERVER_DEVICE_ID`): `import_started`, `import_chapter_ready`, `import_error`, `import_done`.

**Kolejność zdarzeń (D5).** Składając stan, sortuj `compareEvents(a, b)` / `sortEvents(events)` — po
`(ts, device_id, event_id)` (porównanie kodami znaków), NIGDY po `seq` serwera (to kolejność przyjęcia).
Dzięki temu telefon i komputer dostają ten sam wynik niezależnie od kolejności synchronizacji.

**Zdarzenia tylko od serwera.** `SERVER_ONLY_EVENT_TYPES` (`import_*`) i `device_id: "server"` są zarezerwowane;
`clientEventViolation(koperta)` zwraca powód odrzucenia (egzekwuje je API, kontrakt tylko je wskazuje).

**`rating` (D2/D3).** Podmiot oceny = słówko z kolekcji, którego dotyczy zadanie (`item_id` z epoką). Gry 1–4
losują stałą pulę — gdy słowa nie ma w kolekcji: `item_id: null` + `target_lemma`; zdarzenie jest śladem i NIE wpływa
na harmonogram FSRS. Rozsypanka (gra 2): `item_id: null`, `target_lemma: null`, `sentence_id` + `item_ids`
(słówka z kolekcji w zdaniu, każde dostaje tę samą ocenę; brak `item_ids` = bez wpływu na harmonogram).
`outcome`: `correct | wrong | dunno` („Nie wiem”, zawsze z `grade: Again`); `solved` usunięto. `hint_used` i
`translation_revealed` są wymagane. Spójność pól: `checkRatingPayload`. Zadania wielohasłowe (Krzyżówka, Pary)
generują po jednym `rating` na hasło, ze wspólnym `task_id` i tą samą oceną.

**Krzyżówka — pula zapasowa (D4).** Gdy kolekcja ma < 5 słów 3–7 liter, gra losuje zadanie z
`data/crossword-fallback.json` (schemat `crossword-fallback`, dosłownie `DATA.cw` z utrwalanie.html;
generuje je `npm run generate`; geometrię sprawdza `checkCrosswordTask`).

### Wpis kolekcji (schemat `collection-entry`)

Model do odczytu, wyliczany z dziennika i trzymany w IndexedDB: `item_id, lemma_key, epoch, kind
(word|phrase|pair), pos?, word, lemma, gloss, gloss_ctx?, no_gloss?, phrase_only?, source (reading|game-1…6),
added_at, state (new|review|mastered), contexts[], accepted_answers[]`. Tożsamość = `item_id` z epoką.

### API synchronizacji (schematy `api.*`, rejestr `ENDPOINTS` w `src/api.ts`)

<!-- ENDPOINTS:BEGIN -->

| Metoda i ścieżka                               | Bramka     | Żądanie                                                                                                                                                                                                                                                                                                                                                       | Odpowiedzi                                                                                                                                                                   | Uwagi                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`                               | `none`     | —                                                                                                                                                                                                                                                                                                                                                             | 200: `api.health.response`                                                                                                                                                   | Sprawdza, że Worker i D1 odpowiadają.                                                                                                                                                                                                                                                                                                                         |
| `POST /v1/events`                              | `access`   | body: `api.post-events.request`                                                                                                                                                                                                                                                                                                                               | 200: `api.post-events.response`<br>400: `api.error`<br>401: `api.error`<br>413: `api.error`                                                                                  | Partia zdarzeń, idempotentnie po `event_id`; cała partia albo nic (400 + `details`). Koperta walidowana, payload dowolnym obiektem.                                                                                                                                                                                                                           |
| `GET /v1/events`                               | `access`   | query: `api.get-events.query`                                                                                                                                                                                                                                                                                                                                 | 200: `api.get-events.response`<br>400: `api.error`<br>401: `api.error`                                                                                                       | Zdarzenia o `seq > since`, rosnąco; kolejne zapytanie: `since=next_cursor`.                                                                                                                                                                                                                                                                                   |
| `GET /v1/books`                                | `access`   | —                                                                                                                                                                                                                                                                                                                                                             | 200: `api.get-books.response`<br>401: `api.error`                                                                                                                            | Lista lektur ze statusem importu i informacją o paczce.                                                                                                                                                                                                                                                                                                       |
| `POST /v1/books`                               | `access`   | body: `api.post-books.request`                                                                                                                                                                                                                                                                                                                                | 200: `api.post-books.response`<br>202: `api.post-books.response`<br>400: `api.error`<br>401: `api.error`<br>502: `api.dispatch-failed`                                       | Zapis książki + zadanie importu + `repository_dispatch`. Jeden kształt `{ book, job, dispatched }`: 202 po wysłaniu (`dispatched: true`); 200, gdy książka już gotowa/w toku (`dispatched: false`, `job: null`, `note`); 502, gdy dispatch się nie udał.                                                                                                      |
| `GET /v1/books/:id`                            | `access`   | —                                                                                                                                                                                                                                                                                                                                                             | 200: `api.get-book.response`<br>400: `api.error`<br>401: `api.error`<br>404: `api.error`                                                                                     | Książka, historia zadań importu i status każdego rozdziału.                                                                                                                                                                                                                                                                                                   |
| `POST /v1/books/:id/status`                    | `pipeline` | body: `api.post-book-status.request`                                                                                                                                                                                                                                                                                                                          | 200: `api.post-book-status.response`<br>400: `api.error`<br>401: `api.error`<br>404: `api.error`<br>413: `api.error`                                                         | Postęp importu z pipeline’u (`started` / `error`); `error` dopisuje zdarzenie serwerowe do dziennika. Gotowość rozdziałów wynika z manifestu.                                                                                                                                                                                                                 |
| `PUT /v1/books/:id/chapters/:n`                | `pipeline` | nagłówek `Content-Type`: `application/json`<br>nagłówek `X-Content-Sha256`?: sha256 (hex) ciała; serwer weryfikuje (422 `checksum_mismatch`).<br>nagłówek `X-Text-Hash`?: `text_hash` książki; różny od znanego serwerowi → 409 `text_hash_mismatch`.<br>nagłówek `X-Schema-Version`?: Wersja formatu paczki rozdziału, np. `2.0`.<br>body: `chapter-package` | 201: `api.put-chapter.response`<br>400: `api.error`<br>401: `api.error`<br>404: `api.error`<br>409: `api.error`<br>413: `api.error`<br>415: `api.error`<br>422: `api.error`  | Upload paczki jednego rozdziału (`chapter-package`) do R2; idempotentny (ten sam `n` nadpisuje). API NIE parsuje JSON-a (limit CPU Workera) — schemat i spójność sprawdza pipeline przed wysyłką. Rozdział staje się `ready` dopiero, gdy manifest go wymieni.                                                                                                |
| `GET /v1/books/:id/chapters/:n`                | `access`   | nagłówek `If-None-Match`?: ETag z poprzedniego pobrania.                                                                                                                                                                                                                                                                                                      | 200: `chapter-package`<br>304: (brak treści)<br>400: `api.error`<br>401: `api.error`<br>404: `api.error`                                                                     | Pobranie paczki rozdziału z R2; `ETag` = `"<sha256>"`, obsługa `If-None-Match` (304). ETag różny od `sha256` z manifestu = manifest jest nieaktualny — pobierz go ponownie.                                                                                                                                                                                   |
| `PUT /v1/books/:id/manifest`                   | `pipeline` | nagłówek `Content-Type`: `application/json`<br>nagłówek `X-Content-Sha256`?: sha256 (hex) ciała; serwer weryfikuje (422 `checksum_mismatch`).<br>body: `book-manifest`                                                                                                                                                                                        | 201: `api.put-manifest.response`<br>400: `api.error`<br>401: `api.error`<br>404: `api.error`<br>409: `api.error`<br>413: `api.error`<br>415: `api.error`<br>422: `api.error` | Zapis manifestu (`book-manifest`). API PARSUJE i waliduje manifest (schemat + spójność) i sprawdza, że każdy rozdział `ready` ma w R2 paczkę o tym samym `sha256` i rozmiarze (409 `chapter_mismatch`). Nowo `ready` rozdziały dopisują zdarzenie `import_chapter_ready`; manifest bez rozdziałów `pending` kończy import (`ready`, zdarzenie `import_done`). |
| `GET /v1/books/:id/manifest`                   | `access`   | nagłówek `If-None-Match`?: ETag z poprzedniego pobrania.                                                                                                                                                                                                                                                                                                      | 200: `book-manifest`<br>304: (brak treści)<br>400: `api.error`<br>401: `api.error`<br>404: `api.error`                                                                       | Pobranie manifestu z R2; `ETag` = `"<sha256>"`, obsługa `If-None-Match` (304).                                                                                                                                                                                                                                                                                |
| `PUT /v1/audio/:sentence_id` (opcjonalny)      | `access`   | nagłówek `Content-Type`: `audio/*`<br>nagłówek `X-Audio-Voice`?: Nazwa głosu (do metadanych R2).<br>nagłówek `X-Audio-Model`?: Nazwa modelu (do metadanych R2).<br>body: bajty `audio/*`                                                                                                                                                                      | 201: `api.put-audio.response`<br>400: `api.error`<br>401: `api.error`<br>413: `api.error`<br>415: `api.error`                                                                | Opcjonalne (plan awaryjny TTS): bajty audio zdania wygenerowane na komputerze.                                                                                                                                                                                                                                                                                |
| `GET /v1/audio/:sentence_id` (opcjonalny)      | `access`   | —                                                                                                                                                                                                                                                                                                                                                             | 200: (bajty audio)<br>304: (brak treści)<br>400: `api.error`<br>401: `api.error`<br>404: `api.error`                                                                         | Opcjonalne (plan awaryjny TTS): bajty audio zdania; ETag / `If-None-Match` (304).                                                                                                                                                                                                                                                                             |
| `PUT /v1/audio/:sentence_id/meta` (opcjonalny) | `access`   | nagłówek `Content-Type`: `application/json`<br>body: `audio-meta`                                                                                                                                                                                                                                                                                             | 201: `api.put-audio.response`<br>400: `api.error`<br>401: `api.error`<br>413: `api.error`<br>415: `api.error`                                                                | Opcjonalne (plan awaryjny TTS): metadane audio zdania (znaczniki słów w sekundach); `sentence_id` w treści musi równać się ścieżce. Walidacja schematem `audio-meta` + kontrola znaczników.                                                                                                                                                                   |
| `GET /v1/audio/:sentence_id/meta` (opcjonalny) | `access`   | —                                                                                                                                                                                                                                                                                                                                                             | 200: `audio-meta`<br>304: (brak treści)<br>400: `api.error`<br>401: `api.error`<br>404: `api.error`                                                                          | Opcjonalne (plan awaryjny TTS): metadane audio zdania; ETag / `If-None-Match` (304).                                                                                                                                                                                                                                                                          |

<!-- ENDPOINTS:END -->

Kształty HTTP opisują **to, co faktycznie zwraca `services/api`** (decyzja 02.12.2026: kod API jest wzorcem).

- `POST /v1/events`: `{ events: [koperta…] }` → `{ accepted, duplicates, server_cursor, results: [{ event_id, seq, duplicate }] }`.
  Idempotentne po `event_id` (`duplicate: true` to nie błąd). **Cała partia albo nic**: jedno złe zdarzenie
  = 400 `validation_failed` z `details: [{ index, field, message }]` i żadne nie jest zapisane.
  `MAX_EVENTS_PER_REQUEST = 100` to domyślny limit API (`MAX_EVENTS_PER_BATCH`, zmienny w `wrangler.toml`) —
  **decyzja projektowa**, nie pomiar.
- `GET /v1/events?since=<seq>&limit=<n>` → `{ events: [{ seq, event_id, type, ts, device_id, book_id|null, payload }],
next_cursor, has_more }`; `since` i `limit` to teksty z cyfr, kursor jest liczbą (`seq`, mogą być luki).
- Błędy są **płaskie**: `{ "error": "<kod snake_case>", "message", "details"? }` (`api.error`; znane kody w
  `API_ERROR_CODES`). 502 `dispatch_failed` ma dodatkowo `reason`, `book`, `job_id` (`api.dispatch-failed`).
- `PUT /v1/books/:id/chapters/:n` i `PUT /v1/books/:id/manifest` (token pipeline): ciało JSON, nagłówek `X-Content-Sha256`
  (weryfikowany), dla rozdziału też `X-Text-Hash`, `X-Schema-Version`; odpowiedzi `api.put-chapter.response` / `api.put-manifest.response`.
  API **nie parsuje** paczki rozdziału (limit CPU Workera) — `validateChapterPackage` uruchamia pipeline przed wysyłką; manifest jest walidowany w API.
- `POST /v1/books` (`book_id`, `title?`, `author?`, `reimport?`): 202 `{ book, job, dispatched: true }`;
  200 `{ book, job: null, dispatched: false, note }` gdy książka już gotowa/w toku; 502 przy błędzie dispatchu.
- `POST /v1/books/:id/status` (token pipeline): `{ state: started|chapter_ready|error, … }` → `{ book }`;
  dopisuje zdarzenia serwerowe do dziennika.
- Bramki: `access` (JWT Cloudflare Access), `pipeline` (Bearer), `none` (`GET /v1/health`). Pipeline **nie**
  wysyła zdarzeń przez `POST /v1/events` — raportuje przez `POST /v1/books/:id/status`.

### Status importu (`import-job`) — schemat zachowany, API go dziś nie zwraca

API zwraca w `GET /v1/books/:id` historię prób (`jobs[]`, schemat `BookJob`: `job_id`, `status`
`dispatching|dispatched|running|done|error|dispatch_failed`, …), a postęp importu urządzenia składają ze
zdarzeń serwerowych `import_*`. Schemat `import-job` (`queued|running|done|error`, `stage`, …) nie ma dziś
odpowiednika w odpowiedziach API — do decyzji, czy go usunąć, czy czytać z niego widok w aplikacji.

### TTS (`src/tts.ts`, schemat `audio-meta`)

**Kształty po stronie przeglądarki są wzorcem z `packages/tts`** (decyzja 02.12.2026); `@eg/tts` importuje je
stąd (`packages/tts/src/types.ts` tylko je re-eksportuje). Typy TS, camelCase, czasy w **sekundach**:
`TtsPhase` (`idle|loading-model|ready|generating|playing|error`), `TtsState`, `SentenceInput`
(`id, text, tokens?, phonemes?, overrides?` — `phonemes` istnieje tylko tutaj, nie w paczce książki),
`WordTiming` (`tokenIndex, text, start, end, confidence, alignment: exact|isolated|manual, phonemeCount`),
`SentenceAudio` (PCM Int16 mono + `words` + `stats`), `WordAvailability`, `PrefetchOptions`
(`priority: chapter|next|vocab`) i interfejs `TtsEngine`: `state`, `subscribe`, `speakSentence(id, text, opts?)`,
`speakWord(sentenceId, tokenIndex)`, `wordAvailability`, `prefetch(sentences[], {priority})`, `isReady`,
`cancelPrefetch`, `stop`, `unlock`.

**Sieć / R2 (`audio-meta`)**: JSON w snake_case (konwencja całego API — zdarzenia, paczka i odpowiedzi też
są snake_case), czasy **też w sekundach**, więc konwerter zmienia tylko nazwy pól
(`wordTimingToWire` / `wordTimingFromWire`, `audioToMeta` / `metaToAudioInfo`), a nie jednostki:
`{ schema_version, sentence_id, text_hash (sha256:<hex>), engine_key, voice, format{mime, sample_rate, channels},
duration_sec, words[{token_index, text, start, end, confidence 0..1, alignment, phoneme_count?}], phonemes?, generated_at }`.
Puste `words` = silnik nie umie podać znaczników. Spójność (`timing_order`): rosnące, nienakładające się
i w granicach `duration_sec`, z tolerancją `TIMING_EPSILON_SEC` (5 ms) na zaokrąglenia.
Audio, które faktycznie produkuje TTS, to **PCM 16-bit mono** (24 kHz w Kokoro), więc plik do
`PUT /v1/audio/:sentence_id` to `audio/wav`; metadane idą osobno przez `PUT /v1/audio/:sentence_id/meta`.

### Interfejs gier (`src/game.ts`)

Wzorowany na `GAMES[n]` z mockupu: `title`, `lead`, `make?()`, `init(it, S)`, `render(S, it)`,
`act(S, a, d, it, host)`, `verdictText?(S)`, `renderEmpty?(it)`, `stale?(S)`. Różnice (tylko dwie):
`host: GameHost` zamiast globalnych `finish/ev/render/newTask` oraz `subjects(it)` — które hasła ocenia zadanie
(potrzebne do zdarzenia `rating`). `GAME_META` ma tytuły, leady (identyczne z mockupem — pilnuje tego test)
i możliwe oceny każdej gry. `render` zwraca HTML jako tekst, tak jak w mockupie.

## Wersjonowanie i zmiany wstecznie zgodne

`schema_version` ma postać `MAJOR.MINOR` (manifest i paczka rozdziału: teraz `2.0`, wzorzec przyjmuje tylko MAJOR = 2; `audio-meta`: `1.0`, MAJOR = 1).
Przejście z monolitycznego `book.json` (`1.x`) na manifest + rozdziały to zmiana łamiąca (MAJOR 1 → 2): paczki `1.x` są odrzucane, książki trzeba zaimportować ponownie (`reimport`).

**Zmiana wstecznie zgodna (MINOR+1):** dodanie pola **opcjonalnego**, dodanie nowego typu zdarzenia,
dodanie opcjonalnego endpointu, poluzowanie ograniczenia (np. większy `maxItems`).
**Zmiana łamiąca (MAJOR+1, nowy plik schematu `…:v2`):** usunięcie lub zmiana typu/znaczenia pola,
dodanie pola wymaganego, zawężenie wyliczenia lub wzorca, zmiana formatu identyfikatora.
Zdarzenia: payload zmienia się wyłącznie przez dodanie pól opcjonalnych; zmiana łamiąca = **nowa nazwa typu**
(np. `rating_v2`), bo stare zdarzenia zostają w dzienniku na zawsze.

Jak czytelnik radzi sobie z nowszym MINOR: schematy są ścisłe (`additionalProperties: false`), więc czytelnik
w wersji 1.0 odrzuciłby paczkę 1.1 z nowym polem. Dlatego są dwa tryby:

- `validate(name, data)` — ścisły; używa go **piszący** (pipeline, API przy uploadzie, testy);
- `parseLenient(name, data)` — dla **odczytu**: na kopii usuwa nieznane pola, resztę waliduje ścisłe.
  Obcy MAJOR i błędy typów nadal są odrzucane. `checkSchemaVersion(v, {major, minor})` zwraca
  `ok | newer-minor | unsupported-major | invalid`.

Pełna walidacja całej paczki jest kosztowna (zmierzone niżej), więc **klient waliduje tylko nagłówek**
(`schema_version`), a pełną walidację (schemat + spójność, `validate_chapter_package` / `validate_book_manifest`) robi pipeline przed uploadem — API nie parsuje JSON-a rozdziałów (limit CPU Workera), sprawdza tylko sumę kontrolną i nagłówki.

## Pomiary (sandbox deweloperski, `node scripts/bench.ts`, mediana kolejnych przebiegów)

Paczka syntetyczna o liczbach kanonicznych lektury #45 z BRIEF (6 751 zdań, 38 rozdziałów), zdania sklonowane
z 3. zdania fixture'a: **243 036 tokenów, 41,1 MB JSON**; sam schemat (bez reguł spójności):

| Walidator                                          | Czas      |
| -------------------------------------------------- | --------- |
| TypeBox `Value.Check` (ten w aplikacji i Workerze) | 1392 ms   |
| Ajv, schemat wcześniej skompilowany (tylko testy)  | 144 ms    |
| Python `jsonschema` (pipeline)                     | 26 882 ms |

Wnioski: (1) pipeline waliduje całość raz przed uploadem — ~27 s w CI to akceptowalny koszt; (2) rozmiar
paczki jest dużym kosztem formatu odziedziczonym z mockupu (tłumaczenie `pl` i `gl`/`ctx` w **każdym**
tokenie, ok. 170 B/token) — jeśli pobieranie paczki na telefon okaże się za ciężkie, w wersji 1.1 można
przenieść `gl`/`ctx` do `lexicon` bez łamania zgodności (to pola opcjonalne). Liczba jest z danych
syntetycznych, nie z prawdziwej paczki #45; zmierz ponownie na paczce z pipeline'u.

## Fixtures i testy

`fixtures/valid/` — jeden poprawny przykład **dla każdego schematu** (w tym po jednym zdarzeniu każdego typu i
payload osobno) oraz mała paczka książki zbudowana skryptem z **3 pierwszych zdań mockupu czytania**
(`scripts/fixtures-data.ts` konwertuje tokeny z mockupu, w tym frazy i czasowniki frazowe; `text_hash` i
materiały gier są autorskie i oznaczone walidatorem `fixture-manual@1`, `provenance.model = none`).
`fixtures/manifest.json` zawiera przypadki **celowo zepsute** jako JSON Patch na poprawnym pliku — widać, co dokładnie
jest zepsute (np. `upos: "treściowy"` z mockupu, `prt` jako tablica, `source: "czytanie"`, `grade: "Easy"`,
`state: "swieze"`), oraz oczekiwane kody reguł spójności dla przypadków, które przechodzą schemat, ale
łamią spójność. Wszystko to czytają jednakowo Vitest i Python.

## Tabela mapowania: pole mockupu → pole kontraktu

Rodzaje: _bez zmian_ — ta sama nazwa i znaczenie; _zmiana nazwy_; _zmiana kształtu_ — to samo pole,
inny format; _wyliczane_ — nie jest przechowywane, wynika z innych pól; _tylko w czasie działania_ —
typ w `game.ts`; _nie przenoszone_ — z uzasadnieniem.

<!-- MAPPING:BEGIN -->

| Obszar mockupu                  | Pole mockupu                                                  | Pole kontraktu                                                     | Rodzaj                   | Uwagi                                                                                                                                                                                                     |
| ------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `czytanie.DATA`                 | `book`                                                        | book-manifest › book.title                                         | zmiana nazwy             | tytuł lektury; w magazynie jako `book`                                                                                                                                                                    |
| `czytanie.DATA`                 | `sents`                                                       | chapter-package › sentences                                        | zmiana nazwy             | jedna paczka = jeden rozdział                                                                                                                                                                             |
| `czytanie.DATA`                 | `phrases`                                                     | chapter-package › phrases                                          | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.sents[]`         | `id`                                                          | chapter-package › sentences[].sentence_id                          | zmiana kształtu          | `c1s01` → `g45:c01:s0001` (numer zdania w rozdziale, 1-based)                                                                                                                                             |
| `czytanie.DATA.sents[]`         | `w`                                                           | —                                                                  | wyliczane                | liczba tokenów = `tokens.length` (zweryfikowane na danych mockupu)                                                                                                                                        |
| `czytanie.DATA.sents[]`         | `p`                                                           | chapter-package › sentences[].para                                 | zmiana nazwy             | akapit od 0, numeracja w obrębie rozdziału                                                                                                                                                                |
| `czytanie.DATA.sents[]`         | `toks`                                                        | chapter-package › sentences[].tokens                               | zmiana nazwy             |                                                                                                                                                                                                           |
| `czytanie.DATA.sents[]`         | `pl`                                                          | chapter-package › sentences[].pl                                   | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.sents[]`         | `raw`                                                         | chapter-package › sentences[].text                                 | zmiana nazwy             | z markerami kursywy `_x_`; `text` = złożone tokeny (reguła `text_mismatch`)                                                                                                                               |
| `czytanie.DATA.sents[].toks[]`  | `t`                                                           | chapter-package › tokens[].t                                       | bez zmian                | forma z interpunkcją i markerami kursywy                                                                                                                                                                  |
| `czytanie.DATA.sents[].toks[]`  | `sep`                                                         | chapter-package › tokens[].sep                                     | bez zmian                | separator PRZED tokenem: spacja albo `--`                                                                                                                                                                 |
| `czytanie.DATA.sents[].toks[]`  | `k`                                                           | chapter-package › tokens[].k                                       | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.sents[].toks[]`  | `lem`                                                         | chapter-package › tokens[].lem                                     | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.sents[].toks[]`  | `pl`                                                          | chapter-package › tokens[].pl                                      | bez zmian                | opcjonalne; w mockupie może być puste                                                                                                                                                                     |
| `czytanie.DATA.sents[].toks[]`  | `upos`                                                        | chapter-package › tokens[].upos                                    | zmiana kształtu          | mockup: „treściowy” / „PRON Prs” / „NUM-DET” / UPOS; kontrakt: tylko prawdziwy UPOS (enum)                                                                                                                |
| `czytanie.DATA.sents[].toks[]`  | `f`                                                           | chapter-package › tokens[].func                                    | zmiana nazwy             | niezależne od `upos` (mockup oznacza tak też „as”, „at”, „one”)                                                                                                                                           |
| `czytanie.DATA.sents[].toks[]`  | `blk`                                                         | chapter-package › tokens[].blk                                     | bez zmian                | polska klasa wyrazu funkcyjnego (powód odmowy zapisu)                                                                                                                                                     |
| `czytanie.DATA.sents[].toks[]`  | `cls`                                                         | chapter-package › tokens[].cls                                     | bez zmian                | PRZESTARZAŁE, tylko zgodność: UI używa `blk \|\| cls`                                                                                                                                                     |
| `czytanie.DATA.sents[].toks[]`  | `pos`                                                         | chapter-package › tokens[].pos                                     | bez zmian                | polska etykieta do dymka; NIE jest częścią `lemma_key` (D1: tożsamość = sam lemat); część mowy hasła jest w `lexicon[].pos`                                                                               |
| `czytanie.DATA.sents[].toks[]`  | `n`                                                           | chapter-package › tokens[].n                                       | zmiana kształtu          | liczba wystąpień formy w TYM ROZDZIALE (paczka rozdziału nie zna reszty lektury); lektura = suma po rozdziałach                                                                                           |
| `czytanie.DATA.sents[].toks[]`  | `prt`                                                         | chapter-package › tokens[].prt                                     | zmiana kształtu          | tablica `[a, b, key, gl]` → obiekt `{a, b, key, gl}`                                                                                                                                                      |
| `czytanie.DATA.sents[].toks[]`  | `pn`                                                          | chapter-package › tokens[].pn                                      | bez zmian                | brak pola = false                                                                                                                                                                                         |
| `czytanie.DATA.sents[].toks[]`  | `ph`                                                          | chapter-package › tokens[].ph                                      | zmiana kształtu          | indeks w `phrases[]` paczki (frazy scalone po `key`); BRIEF dopuszcza null                                                                                                                                |
| `czytanie.DATA.sents[].toks[]`  | `gl`                                                          | chapter-package › tokens[].gl                                      | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.sents[].toks[]`  | `ctx`                                                         | chapter-package › tokens[].ctx                                     | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.sents[].toks[]`  | `po`                                                          | chapter-package › tokens[].po                                      | zmiana kształtu          | liczone w obrębie rozdziału; dodatkowo na poziomie lematu: `lexicon[].phrase_only`                                                                                                                        |
| `czytanie.DATA.phrases[]`       | `si`                                                          | chapter-package › phrases[].occurrences[].sentence_id              | zmiana kształtu          | indeks zdania → `sentence_id`                                                                                                                                                                             |
| `czytanie.DATA.phrases[]`       | `a`                                                           | chapter-package › phrases[].occurrences[].a                        | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.phrases[]`       | `b`                                                           | chapter-package › phrases[].occurrences[].b                        | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.phrases[]`       | `key`                                                         | chapter-package › phrases[].key                                    | bez zmian                | mockup ma wpis na KAŻDE wystąpienie; paczka scala wystąpienia o tym samym `key`                                                                                                                           |
| `czytanie.DATA.phrases[]`       | `label`                                                       | chapter-package › phrases[].label / occurrences[].label            | zmiana kształtu          | etykieta bywa inna w każdym miejscu („keeping a sharp eye on”, „To be sure”)                                                                                                                              |
| `czytanie.DATA.phrases[]`       | `gl`                                                          | chapter-package › phrases[].gl                                     | bez zmian                |                                                                                                                                                                                                           |
| `czytanie.DATA.phrases[]`       | `ctx`                                                         | chapter-package › phrases[].ctx / occurrences[].ctx                | zmiana kształtu          |                                                                                                                                                                                                           |
| `eg_saved_v1`                   | `key`                                                         | event word_saved › item_id                                         | zmiana kształtu          | `brook` → `en:brook#1` (D1: sam lemat + epoka; fraza `en:phrase:<klucz>#N`, para `en:grow+up#N`)                                                                                                          |
| `eg_saved_v1`                   | `word`                                                        | event word_saved › word; collection-entry › word                   | bez zmian                |                                                                                                                                                                                                           |
| `eg_saved_v1`                   | `lemma`                                                       | event word_saved › lemma; collection-entry › lemma                 | bez zmian                |                                                                                                                                                                                                           |
| `eg_saved_v1`                   | `kind`                                                        | event word_saved › kind; collection-entry › kind                   | bez zmian                | word \| phrase \| pair                                                                                                                                                                                    |
| `eg_saved_v1`                   | `gloss`                                                       | event word_saved › gloss; collection-entry › gloss                 | bez zmian                |                                                                                                                                                                                                           |
| `eg_saved_v1`                   | `glossCtx`                                                    | event word_saved › gloss_ctx; collection-entry › gloss_ctx         | zmiana nazwy             |                                                                                                                                                                                                           |
| `eg_saved_v1`                   | `sentence`                                                    | event word_saved › sentence (+ sentence_id)                        | zmiana kształtu          | tekst bez kursywy; dodatkowo `sentence_id`                                                                                                                                                                |
| `eg_saved_v1`                   | `book`                                                        | event envelope › book_id; collection-entry › contexts[].book_title | zmiana kształtu          | tytuł → `book_id` (tytuł z paczki)                                                                                                                                                                        |
| `eg_saved_v1`                   | `source`                                                      | event word_saved › source                                          | zmiana kształtu          | `czytanie` → `reading`, `gra-N` → `game-N`                                                                                                                                                                |
| `eg_saved_v1`                   | `ts`                                                          | event envelope › ts; collection-entry › added_at                   | zmiana kształtu          | milisekundy → ISO 8601                                                                                                                                                                                    |
| `eg_saved_v1`                   | `noGloss`                                                     | collection-entry › no_gloss                                        | zmiana nazwy             |                                                                                                                                                                                                           |
| `eg_saved_v1`                   | `phraseOnly`                                                  | collection-entry › phrase_only                                     | zmiana nazwy             |                                                                                                                                                                                                           |
| `eg_read_pos_45`                | `indeks zdania`                                               | event reading_position › sentence_id, index                        | zmiana kształtu          | klucz localStorage → zdarzenie dziennika                                                                                                                                                                  |
| `eg_read_page_45`               | `numer strony (stary)`                                        | —                                                                  | nie przenoszone          | mockup sam go migruje i usuwa                                                                                                                                                                             |
| `utrwalanie.MAT.g5[]`           | `ch`                                                          | chapter-package › sentences[].chapter (przez sentence_id)          | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[]`           | `en`                                                          | chapter-package › sentences[].text (przez sentence_id)             | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[]`           | `pl`                                                          | chapter-package › sentences[].pl (przez sentence_id)               | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[]`           | `answer`                                                      | chapter-package › games.gap[].answer                               | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[]`           | `gloss`                                                       | chapter-package › games.gap[].gloss                                | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[]`           | `pre`                                                         | chapter-package › games.gap[].pre                                  | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[]`           | `post`                                                        | chapter-package › games.gap[].post                                 | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[]`           | `opts`                                                        | chapter-package › games.gap[].opts                                 | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[].opts[]`    | `w`                                                           | chapter-package › games.gap[].opts[].w                             | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g5[].opts[]`    | `s`                                                           | chapter-package › games.gap[].opts[].src                           | zmiana kształtu          | `cur`/`prev`/`ngsl` → `current_chapter`/`previous_chapters`/`general_list`                                                                                                                                |
| `utrwalanie.MAT.g6[]`           | `ch`                                                          | chapter-package › sentences[].chapter (przez sentence_id)          | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g6[]`           | `en`                                                          | chapter-package › games.scramble[].sentence_id → sentences[].text  | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g6[]`           | `pl`                                                          | chapter-package › sentences[].pl (przez sentence_id)               | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.MAT.g6[]`           | `toks`                                                        | chapter-package › sentences[].tokens[].t + func                    | wyliczane                | pary `[słowo, czyFunkcyjne]`                                                                                                                                                                              |
| `utrwalanie.MAT.g6[]`           | `mov`                                                         | —                                                                  | nie przenoszone          | nieużywane w kodzie mockupu                                                                                                                                                                               |
| `utrwalanie.G3[]`               | `lemma`                                                       | chapter-package › games.definition[].lemma                         | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G3[]`               | `pos`                                                         | chapter-package › games.definition[].pos                           | bez zmian                | wartości jak w mockupie: noun/verb/adj/adv…                                                                                                                                                               |
| `utrwalanie.G3[]`               | `def`                                                         | chapter-package › games.definition[].def                           | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G3[]`               | `leak`                                                        | chapter-package › games.definition[].leak                          | zmiana kształtu          | `null` albo obiekt; niepuste ⇒ `validated:false`                                                                                                                                                          |
| `utrwalanie.G3[]`               | `dist`                                                        | chapter-package › games.definition[].dist                          | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G3[]`               | `ctx`                                                         | chapter-package › sentences[].text (przez sentence_id)             | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.G3[]`               | `ch`                                                          | chapter-package › sentences[].chapter (przez sentence_id)          | wyliczane                | „rozdz. II” to etykieta UI z numeru rozdziału                                                                                                                                                             |
| `utrwalanie.G3[]`               | `pl`                                                          | chapter-package › sentences[].pl (przez sentence_id)               | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.G3[]`               | `gloss`                                                       | chapter-package › games.definition[].gloss                         | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G3[].dist[]`        | `w`                                                           | chapter-package › games.definition[].dist[].w                      | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G3[].dist[]`        | `src`                                                         | chapter-package › games.definition[].dist[].src                    | zmiana kształtu          | „bieżący rozdział” → `current_chapter`                                                                                                                                                                    |
| `utrwalanie.G3[].leak`          | `type`                                                        | chapter-package › games.definition[].leak.type                     | zmiana kształtu          | „forma dokładna/fleksyjna/derywacyjna” → `exact`/`inflectional`/`derivational`                                                                                                                            |
| `utrwalanie.G3[].leak`          | `word`                                                        | chapter-package › games.definition[].leak.word                     | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G3[].leak`          | `by`                                                          | chapter-package › games.definition[].leak.by                       | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `ch`                                                          | chapter-package › sentences[].chapter (przez sentence_id)          | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `lemma`                                                       | chapter-package › games.substitution[].lemma                       | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `pos`                                                         | chapter-package › games.substitution[].pos                         | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `orig`                                                        | chapter-package › games.substitution[].orig                        | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `sub`                                                         | chapter-package › games.substitution[].sub                         | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `bad`                                                         | chapter-package › games.substitution[].bad                         | bez zmian                | `true` ⇒ `validated:false`                                                                                                                                                                                |
| `utrwalanie.G4[]`               | `entry`                                                       | game.ts › stan karty (z dziennika)                                 | tylko w czasie działania | warunek wejścia zależy od ocen — wyliczany z zdarzeń `rating`, NIE jest w paczce                                                                                                                          |
| `utrwalanie.G4[]`               | `en`                                                          | chapter-package › sentences[].text (przez sentence_id)             | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `pl`                                                          | chapter-package › sentences[].pl (przez sentence_id)               | wyliczane                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `field`                                                       | chapter-package › games.substitution[].field                       | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G4[]`               | `why`                                                         | chapter-package › games.substitution[].why                         | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.G4[].entry`         | `met`                                                         | game.ts › stan karty (z dziennika)                                 | tylko w czasie działania |                                                                                                                                                                                                           |
| `utrwalanie.G4[].entry`         | `via`                                                         | game.ts › stan karty (z dziennika)                                 | tylko w czasie działania |                                                                                                                                                                                                           |
| `utrwalanie.G4PL`               | `orig`                                                        | chapter-package › games.substitution[].gloss.orig                  | zmiana nazwy             | `{lemma, gl}`                                                                                                                                                                                             |
| `utrwalanie.G4PL`               | `sub`                                                         | chapter-package › games.substitution[].gloss.sub                   | zmiana nazwy             | `{lemma, gl}`                                                                                                                                                                                             |
| `utrwalanie.G4PL`               | `t`                                                           | chapter-package › games.substitution[].token_gloss                 | zmiana nazwy             | forma małymi literami → polskie znaczenie                                                                                                                                                                 |
| `utrwalanie.DATA.cw[]`          | `rows`                                                        | crossword-fallback › tasks[].rows                                  | bez zmian                | D4: pula zapasowa w `data/crossword-fallback.json`                                                                                                                                                        |
| `utrwalanie.DATA.cw[]`          | `cols`                                                        | crossword-fallback › tasks[].cols                                  | bez zmian                | D4: pula zapasowa w `data/crossword-fallback.json`                                                                                                                                                        |
| `utrwalanie.DATA.cw[]`          | `e`                                                           | crossword-fallback › tasks[].e                                     | bez zmian                | D4: pula zapasowa w `data/crossword-fallback.json`                                                                                                                                                        |
| `utrwalanie.DATA.cw[]`          | `dis`                                                         | crossword-fallback › tasks[].dis                                   | bez zmian                | D4: pula zapasowa w `data/crossword-fallback.json`                                                                                                                                                        |
| `utrwalanie.DATA.cw[]`          | `x`                                                           | crossword-fallback › tasks[].x                                     | bez zmian                | przeniesione dosłownie; mockup go nie odczytuje                                                                                                                                                           |
| `utrwalanie.DATA.cw[].e[]`      | `n`                                                           | crossword-fallback › tasks[].e[].n                                 | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.DATA.cw[].e[]`      | `d`                                                           | crossword-fallback › tasks[].e[].d                                 | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.DATA.cw[].e[]`      | `r`                                                           | crossword-fallback › tasks[].e[].r                                 | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.DATA.cw[].e[]`      | `c`                                                           | crossword-fallback › tasks[].e[].c                                 | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.DATA.cw[].e[]`      | `en`                                                          | crossword-fallback › tasks[].e[].en                                | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.DATA.cw[].e[]`      | `pl`                                                          | crossword-fallback › tasks[].e[].pl                                | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.DATA.cw[].e[]`      | `ctx`                                                         | crossword-fallback › tasks[].e[].ctx                               | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.DATA.cw[].e[]`      | `ch`                                                          | crossword-fallback › tasks[].e[].ch                                | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.DATA.pr[]`          | `t`                                                           | —                                                                  | nie przenoszone          | mockup: „DATA.pr nie jest używane w grze”; Pary tylko z kolekcji (`PairsTask`)                                                                                                                            |
| `utrwalanie.DATA.pr[]`          | `p`                                                           | —                                                                  | nie przenoszone          | jw.: lista par en/pl/ctx/ch nie wchodzi do kontraktu                                                                                                                                                      |
| `utrwalanie.GAMES[n]`           | `title`                                                       | game.ts › GameDefinition.title / GAME_META[].title                 | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.GAMES[n]`           | `lead`                                                        | game.ts › GameDefinition.lead / GAME_META[].lead                   | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.GAMES[n]`           | `make`                                                        | game.ts › GameDefinition.make                                      | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.GAMES[n]`           | `init`                                                        | game.ts › GameDefinition.init                                      | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.GAMES[n]`           | `render`                                                      | game.ts › GameDefinition.render                                    | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.GAMES[n]`           | `act`                                                         | game.ts › GameDefinition.act                                       | zmiana kształtu          | dodatkowy argument `host` (zamiast globalnych funkcji)                                                                                                                                                    |
| `utrwalanie.GAMES[n]`           | `verdictText`                                                 | game.ts › GameDefinition.verdictText                               | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.GAMES[n]`           | `renderEmpty`                                                 | game.ts › GameDefinition.renderEmpty                               | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.GAMES[n]`           | `stale`                                                       | game.ts › GameDefinition.stale                                     | bez zmian                | wołane w mockupie, ale żadna gra go nie definiuje                                                                                                                                                         |
| `utrwalanie.finish`             | `finish(S, grade, solved)`                                    | game.ts › GameHost.finish; event rating › grade, outcome           | zmiana kształtu          | `solved` → `outcome` (D3): correct / wrong / dunno („Nie wiem” = dunno + Again); ocena dotyczy `item_id` z kolekcji albo `target_lemma` (D2)                                                              |
| `utrwalanie.finish`             | `Good / Hard / Again`                                         | common › Grade                                                     | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.S`                  | `g, idx, it, phase, grade, base, solved, cdleft, msg, events` | game.ts › TaskStateBase                                            | bez zmian                |                                                                                                                                                                                                           |
| `utrwalanie.addSaved`           | `w {key, word, lemma, kind, gl, glCtx, sent, src}`            | event word_saved                                                   | zmiana kształtu          | zapis do magazynu → zdarzenie `word_saved`                                                                                                                                                                |
| `kolekcja.DATA.entries[]`       | `id`                                                          | collection-entry › item_id                                         | zmiana kształtu          |                                                                                                                                                                                                           |
| `kolekcja.DATA.entries[]`       | `haslo`                                                       | collection-entry › lemma                                           | zmiana nazwy             |                                                                                                                                                                                                           |
| `kolekcja.DATA.entries[]`       | `typ`                                                         | collection-entry › kind                                            | zmiana kształtu          | wyraz/para/fraza → word/pair/phrase                                                                                                                                                                       |
| `kolekcja.DATA.entries[]`       | `pl`                                                          | collection-entry › gloss                                           | zmiana nazwy             |                                                                                                                                                                                                           |
| `kolekcja.DATA.entries[]`       | `stan`                                                        | collection-entry › state                                           | zmiana kształtu          | swieze/wraca/siedzi → new/review/mastered (wyliczane z FSRS)                                                                                                                                              |
| `kolekcja.DATA.entries[]`       | `added`                                                       | collection-entry › added_at                                        | zmiana kształtu          | data `RRRR-MM-DD` → ISO 8601                                                                                                                                                                              |
| `kolekcja.DATA.entries[]`       | `ctx`                                                         | collection-entry › contexts                                        | zmiana nazwy             |                                                                                                                                                                                                           |
| `kolekcja.DATA.entries[]`       | `acc`                                                         | collection-entry › accepted_answers                                | zmiana nazwy             | kolekcja.html WYŚWIETLA `acc` („Twoje uznane odpowiedzi” + „Usuń” + wyszukiwarka), więc pole zostaje; uznawanie odpowiedzi usunięte z gier (uwagi #36, #39, #40) — brak zdarzeń, w kontrakcie zawsze `[]` |
| `kolekcja.DATA.entries[].ctx[]` | `book`                                                        | collection-entry › contexts[].book_id / book_title                 | zmiana kształtu          | skrót `AGG` → `book_id`                                                                                                                                                                                   |
| `kolekcja.DATA.entries[].ctx[]` | `ch`                                                          | collection-entry › contexts[].chapter                              | zmiana kształtu          | rzymskie „IV” → liczba                                                                                                                                                                                    |
| `kolekcja.DATA.entries[].ctx[]` | `text`                                                        | collection-entry › contexts[].text                                 | bez zmian                |                                                                                                                                                                                                           |
| `kolekcja.GLOSS_FIX`            | `klucz → glosa`                                               | chapter-package › lexicon[].gl                                     | wyliczane                | redakcja glos należy do pipeline’u                                                                                                                                                                        |
| `kolekcja.PHRASE_ONLY`          | `zbiór lematów`                                               | chapter-package › lexicon[].phrase_only                            | wyliczane                | per rozdział; aplikacja sumuje po pobranych rozdziałach                                                                                                                                                   |

<!-- MAPPING:END -->

## Rozbieżności między BRIEF a mockupem (i jak rozstrzygnięto)

Mockup jest wzorcem wyglądu i logiki, BRIEF — architektury. Tam, gdzie się różnią, kontrakt trzyma się
BRIEF dla identyfikatorów i zdarzeń, a mockupu dla zachowania.

1. **Klucz hasła.** BRIEF: `en:<lemat>:<pos>#<epoka>`. Mockup: `key` = sam lemat małymi literami (bez `pos`
   i epoki; dla pary/frazy całe wyrażenie). Homografy (np. _run_ jako rzeczownik i czasownik) w mockupie
   zlewają się w jedno hasło. → kontrakt: BRIEF. Migracja `eg_saved_v1` musi dobrać `pos` z leksykonu paczki.
2. **`sentence_id`.** BRIEF: `g45:c04:s0072`. Mockup: `c1s01`. BRIEF nie mówi, czy numer zdania jest globalny
   czy w rozdziale. → w rozdziale (jak w mockupie); wzorzec dopuszcza też numerację globalną, byle rosnącą.
3. **Znaczenie `pos` i `upos` w tokenie.** BRIEF: `pos`, `upos` bez opisu. Mockup: `pos` = polska etykieta do
   dymka („rzeczownik”), a `upos` = mieszanka `treściowy` / `PRON Prs` / `NUM-DET` / UPOS. → `upos` to wyłącznie
   UPOS, `pos` zostaje polską etykietą, a „część mowy do klucza” leży w `lexicon[].pos`.
4. **`func` nie jest funkcją `upos`.** BRIEF: wyraz funkcyjny = UPOS ∈ {DET, ADP, AUX, CCONJ, SCONJ, PART} lub
   PRON Prs/Dem. Mockup oznacza `f: true` także „as”, „at” (ADV), „are” (VERB), „one” (NUM). → `func` jest
   osobnym polem; reguła z BRIEF to wytyczna dla pipeline'u, nie niezmiennik schematu.
5. **`ph` i frazy.** Mockup ma wpis frazy na każde wystąpienie i `ph` = indeks wystąpienia; ten sam `key`
   występuje dwa razy („keep a sharp eye on”, „to be sure”). BRIEF: `phrases[].occurrences[]`. → paczka scala po
   `key`; `label` i `ctx` bywają inne per wystąpienie, więc są też w `occurrences[]`.
6. **Pola tokenu spoza BRIEF:** `pl, blk, cls, n, prt, po` (mockup używa ich do dymka i odmów zapisu), a BRIEF ma
   `dep`, którego mockup nie ma. → wszystkie są w kontrakcie jako opcjonalne; `cls` oznaczone jako przestarzałe.
7. **Ocena a hasło.** BRIEF: `rating` = Good/Hard/Again + gra. Mockup ocenia **zadanie**, a zadania 5 i 6 dotyczą
   wielu haseł; poza tym w mockupie ocena nie jest nigdzie zapisywana, a zadania 1–4 pochodzą ze stałej puli,
   niepowiązanej z kartami kolekcji. → `rating` ma `item_id` i `task_id`. **Pytanie otwarte:** zadanie o słowie
   spoza kolekcji nie ma `item_id`, więc nie wygeneruje zdarzenia — czy tak ma być?
8. **Rozsypanka nigdy nie daje `Good`** (poprawne ułożenie = `Hard`, poddanie = `Again`) — tak jest w mockupie
   (`finish(S, 'Hard', ok)`); zachowano w `GAME_META`.
9. **Brak zdarzeń dla „uznanych odpowiedzi”** (`acc` w Kolekcji) — **nie dodajemy** (uwagi #36, #39, #40: w mockupie uznawanie usunięto); `acc` w mockupie to dane przykładowe.
10. **Status importu i znaczniki czasu słów.** Status: `POST /v1/books/:id/status` (pipeline) + zdarzenia serwerowe
    `import_*`. Znaczniki słów: propozycja `PUT/GET /v1/audio/:sentence_id/meta` **usunięta z rejestru**, bo API jej
    nie ma (schemat `audio-meta` zostaje dla TTS).
11. **Warunek wejścia Podstawienia (`entry.met`, `entry.via`)** to w mockupie stała w danych, a w rzeczywistości
    stan karty wyliczany z ocen → nie ma go w paczce (`runtime`).
12. **Trzy zapisy numeru rozdziału** w mockupie (liczba `2`, „rozdz. II”, „IV”) i **dwa zapisy źródła dystraktora**
    (`cur/prev/ngsl` i „bieżący rozdział”). → numer rozdziału liczbowy (z `sentence_id`), źródło dystraktora to
    enum `current_chapter | previous_chapters | general_list`.
13. **Martwe pola mockupu:** `MAT.g6[].mov`, `DATA.cw[].x`, `DATA.pr` (jawnie „nieużywane”) oraz wywołanie
    `GAMES[g].stale`, którego żadna gra nie definiuje — `stale` jest opcjonalne w interfejsie.
14. **Czas:** mockup trzyma `ts` w milisekundach, a datę dodania jako `RRRR-MM-DD`; kontrakt używa ISO 8601 ze strefą.
15. **Autor i tytuł rozdziału** nie występują w mockupie; fixture bierze autora („Lucy Maud Montgomery”)
    i tytuł rozdziału 1 („Mrs. Rachel Lynde Is Surprised”) z pliku GITenberg `45.txt` (zmierzone `curl`em).

## Decyzje kontraktowe do potwierdzenia (nie wynikają z BRIEF ani z mockupu)

- numeracja zdań **w rozdziale** i akapitów od 0 **w rozdziale**;
- zasada epoki (wyżej) i nazwa `word_removed` dla „haslo_usuniete”;
- obiekt `{a, b, key, gl}` zamiast tablicy dla `prt`;
- `MAX_EVENTS_PER_REQUEST = 100` (jak API); kursor serwera jako liczba (`seq`);
- ścisłość schematów + tryb łagodny przy odczycie;
- formaty `ts` (ISO 8601 ze strefą) i `device_id`.
