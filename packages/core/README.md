# @eg/core — domena Education game

Jedna, wspólna implementacja składania dziennika zdarzeń w stan: kolekcja z epokami, harmonogram FSRS,
stany słówek i pozycja czytania. Czysty TypeScript (bez DOM, bez zegara — `now` zawsze podawany jawnie),
używany przez wszystkie ekrany i gry. Nie ma sekretów ani kroku wdrożenia.

```bash
npm test -w @eg/core
npm run typecheck -w @eg/core
```

```ts
import { projectJournal } from '@eg/core';
const state = projectJournal(await store.readLog(), new Date());
state.collection.active; // hasła (jedno na lemma_key)
state.schedule; // FSRS: due, stabilność, retrievability, stage (swieze|wraca|siedzi)
state.due; // zaległe w chwili now
state.readingPositions; // per book_id
state.diagnostics; // odrzucone/uszkodzone zdarzenia (nie przerywają składania)
```

## Determinizm (D5)

Stan jest funkcją **zbioru** zdarzeń. Wejście jest walidowane (`ts` w UTC z ms, `isEventTs` z
`@eg/contracts`), deduplikowane po `event_id` i sortowane `sortEvents` z kontraktów: `(ts, device_id,
event_id)`. `seq` serwera jest ignorowane. Całość liczona od zera przy każdym wywołaniu (jeden użytkownik).
Testy właściwości (`test/property.test.ts`, fast-check): dowolna permutacja i duplikaty → identyczna
kolekcja, harmonogram i pozycje czytania; do tego scenariusz dwóch urządzeń offline z recenzji (A1).

## Reguły konfliktów epok (dwa urządzenia) — decyzja rdzenia

Kontrakty ich nie rozstrzygają. Każda ma test w `test/collection.test.ts`.

1. **K1 Ten sam lemat zapisany offline na obu urządzeniach (ta sama epoka):** jeden wpis; dane (znaczenie,
   źródło) z zapisu pierwszego wg D5; zdania kontekstowe z obu zapisów łączone bez duplikatów.
2. **K2 Usunięcie jest zdarzeniem, nie kolejnością:** epoka jest usunięta, gdy istnieje `word_removed` jej
   `item_id`, którego `event_id` nie został cofnięty. Dwa równoległe usunięcia = dwa zdarzenia — cofnięcie
   jednego nie przywraca hasła. Zapis tej samej epoki „nieświadomy” usunięcia: **usunięcie wygrywa** niezależnie od `ts`.
3. **K3 Cofnięcie** (`removal_undone`) znosi tylko wskazane `removed_event_id`; gdy usunięcia jeszcze nie
   ma w dzienniku, jest bez skutku do czasu jego dotarcia.
4. **K4 Najwyżej jedna aktywna epoka na `lemma_key`:** wśród zapisanych i nieusuniętych wygrywa
   **najwyższa**; niższe mają status `superseded`. Przykład: A usuwa #1 i zapisuje #2, B offline cofa
   usunięcie #1 → aktywne tylko #2 (cofnięcie po późniejszym ponownym zapisie nie ma skutku).
5. **K5 Oceny należą do epoki z `item_id`.** Do harmonogramu liczą się tylko oceny epoki aktywnej; oceny
   epoki usuniętej/`superseded` zostają w jej rekordzie (cofnięcie usunięcia odtwarza historię), ale nie
   przechodzą na nową epokę.
6. **K6 Epoka bez `word_saved`** (zapis jeszcze nie dotarł) nie tworzy wpisu; jej zdarzenia czekają.
7. Następna epoka przy ponownym zapisie: `nextItemIdForSave(state, lemmaKey)` (najwyższa znana + 1; jeśli
   hasło jest aktywne — ta sama, zapis nie tworzy zdarzenia).

## Harmonogram FSRS (D6)

`ts-fsrs` **6.0.1**, licencja MIT (`npm view ts-fsrs license version`), przypięta dokładnie. Użyte klasyczne
synchroniczne API `fsrs()` (model FSRS-6, domyślne wagi biblioteki), **fuzz wyłączony** (wymóg determinizmu).
Uwaga: `README` biblioteki podaje `engines: node >=24`; na Node 22 działa (testy zielone), ale `retrievability()`
jest w v6 oznaczone jako przestarzałe — do rozważenia przy podniesieniu Node.
Parametry = domyślne biblioteki (`FSRS_PARAMS`, **do kalibracji**). Mapowanie: Again/Hard/Good → Again/Hard/Good
(brak Easy); `outcome: "dunno"` zawsze Again (D3).

Wejście harmonogramu (D2): tylko `rating` z `item_id` albo `item_ids` (Rozsypanka — każdemu ta sama ocena z jego
epoką). `item_id: null` bez `item_ids` jest pomijane. To samo `task_id` ocenia dane hasło raz.

## Stany słówka (B8) — progi DO KALIBRACJI

`status.ts`, stała `WORD_STAGE_THRESHOLDS` (`calibrated: false`): **świeże** — mniej niż 3 oceny;
**siedzi** — ≥ 4 oceny, stabilność ≥ 21 dni i 3 ostatnie oceny Good; **wraca** — reszta. `collectionStateOf`
mapuje na `new | review | mastered`. To propozycja bez pomiarów; stan jest wyliczany, więc zmiana progów
nie wymaga migracji.

## Pozycja czytania

Ostatnie `reading_position` wg D5 na książkę (nie maksimum indeksu).
