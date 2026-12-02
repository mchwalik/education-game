# @eg/sync — klient synchronizacji

Kolejka niewysłanych zdarzeń w IndexedDB, wysyłka partiami do `POST /v1/events` (idempotentnie po
`event_id`), pobieranie `GET /v1/events?since=` z kursorem, ponawianie i obsługa wygaśnięcia sesji
Cloudflare Access. Niczego nie gubi: z kolejki znika tylko to, co serwer potwierdził (zapis lub duplikat)
albo co jawnie odłożono jako nieprawidłowe. Brak sekretów; ciasteczko Access dodaje przeglądarka.

```bash
npm test -w @eg/sync
npm run typecheck -w @eg/sync
```

```ts
const store = await IdbStore.open(); // albo new MemoryStore() w testach
const sync = new SyncClient({ store, baseUrl: '' }); // ten sam origin co PWA
await sync.start({ intervalMs: 60_000 }); // storage.persist() + sync co interwał/online/widoczność
await sync.record(event); // log + kolejka; ts musi być UTC z ms (D5)
const state = projectJournal(await store.readLog(), new Date()); // @eg/core
```

## Magazyn lokalny (kontrakt, wersja 1)

Baza `eg-journal`: `log` (klucz `event_id`, wszystkie znane zdarzenia), `outbox` (kolejność dopisania,
unikalny indeks `event_id`), `parked` (odrzucone przez serwer), `meta` (kursor). Zapisy to pojedyncze
transakcje: zdarzenie nie trafia do `log` bez `outbox`, a kursor — bez pobranych zdarzeń. Zmiana schematu =
podniesienie `DB_VERSION` + migracja. Implementacja w pamięci (`MemoryStore`) spełnia ten sam kontrakt
(te same testy uruchamiane na obu).

## Zachowanie

- **Partie** po `batchSize` (domyślnie 100 = limit API); 413 → partia o połowę mniejsza (i zapamiętana).
- **400 `validation_failed`** z `details` → odkłada (`parked`) tylko wskazane zdarzenia, reszta idzie dalej;
  bez `details` → bisekcja izoluje winnego. Inne 400 (np. `invalid_json`) to błąd klienta — nic nie jest odkładane.
  `requeueParked()` zwraca odłożone do kolejki.
- **Ponawianie** (`syncWithRetry`): błąd sieci, 5xx, 429, 408 → odczekanie wykładnicze z rozrzutem i `Retry-After`.
  Wartości (`DEFAULT_RETRY`: 1 s · ×2 · maks. 60 s · 6 prób) są startowe, do kalibracji.
- **Wygaśnięcie sesji Access (B7):** `fetch` z `redirect: 'manual'`; przekierowanie (`opaqueredirect`/3xx),
  401/403 lub HTML zamiast JSON → status `reauth_required`, **kolejka nietknięta**, brak pętli ponawiania.
  Aplikacja pokazuje „zaloguj ponownie”, a po zalogowaniu woła `resume()`.
- **`navigator.storage.persist()`** przy `start()` (wynik w `sync.persistence`); odmowa nie jest błędem.
- Pobieranie: strony aż do `has_more = false`, kursor zapisywany atomowo ze zdarzeniami; brak postępu kursora → błąd.

## Uwaga dla `apps/web` (service worker)

SW musi pomijać `/v1/` (B6) — inaczej zwróci HTML zamiast JSON. Klient i tak potraktuje to jako
`reauth_required`, więc błędny SW wyglądałby jak wygasła sesja.
