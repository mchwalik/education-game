# Education game — wersja na Google Play (kontrakt prac; zaktualizowano 08.12.2026)

> Stan 08.12.2026: kod PWA jest w `apps/play/`, Worker w `services/batches/`, TWA w `apps/android/` — wszystko na `main`
> (od `5ee641a`). Produkcja: Worker `eg-batches` (wersja 72d9e769), `GITHUB_WORKFLOW_REF=main`. Poniżej kontrakt z uzupełnieniami
> z 07–08.12 (ahead, diag, zdania codzienne, audio równolegle z tekstem, tempo, aktualizacja SW, limity produkcyjne).

Decyzje Marcina (03.12.2026, 14:50): aplikacja **publiczna i darmowa**; **katalog gotowych lektur dla wszystkich + limit
nowych tytułów** na użytkownika i dzienny budżet globalny; **bez kont** — dane użytkownika tylko w telefonie; wrapper na
Play, reszta jako strona; **maksimum funkcji offline (tryb samolotowy)**.

## Architektura

```
Google Play: TWA (Trusted Web Activity, Bubblewrap)  apps/android/
      │ otwiera https://<host>/  (pełny ekran, bez paska adresu; weryfikacja .well-known/assetlinks.json)
      ▼
Worker eg-batches (ten sam origin, bez CORS)         services/batches/
  ├─ Workers Static Assets: PWA z apps/play/dist     (/, /screens/*, /sw.js, /manifest.webmanifest, /.well-known/*)
  ├─ /p/v1/*   publiczne API aplikacji (NOWE)
  ├─ /v1/*     dotychczasowe REST (Bearer) — bez zmian
  └─ /mcp/*    konektor claude.ai — bez zmian (artefakt działa dalej)
```

Artefakt claude.ai (7YviJtXwcv8nYVNqjqNePG) zostaje wersją roboczą Marcina; wersja Play to osobny build w `apps/play/`
oparty na tych samych ekranach (port, nie przepisywanie od zera).

## Publiczne API `/p/v1` (właściciel: agent API)

Wszystkie odpowiedzi JSON (`application/json; charset=utf-8`), błędy w formacie `errorBody(code, message, details)`
jak w `/v1`. Brak tokenu; ochrona = limity. Nagłówek `X-EG-Device: <uuid v4>` (losowany raz w telefonie, trzymany
lokalnie) — wymagany dla POST, opcjonalny dla GET.

| metoda i ścieżka                                                                   | opis                                                                                                                                                                                                                                                                                                                                                                                                                                                    | cache                                                  |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `GET /p/v1/health`                                                                 | `{ok, service, time}`                                                                                                                                                                                                                                                                                                                                                                                                                                   | no-store                                               |
| `GET /p/v1/catalog`                                                                | lektury mające ≥1 gotowy batch: `{books:[{num,title,author,batches_ready,batches_total,progress_pct,lang:"en"}], generated_at}`                                                                                                                                                                                                                                                                                                                         | `public, max-age=300`                                  |
| `GET /p/v1/books/{num}/manifest`                                                   | jak `/v1/books/{num}/manifest` (treść manifestu)                                                                                                                                                                                                                                                                                                                                                                                                        | `public, max-age=15` + ETag                            |
| `GET /p/v1/books/{num}/batches/{n}`                                                | jak `/v1/.../batches/{n}`; tylko batch `ready`                                                                                                                                                                                                                                                                                                                                                                                                          | `public, max-age=31536000, immutable` gdy ready + ETag |
| `POST /p/v1/books/{num}/progress` body `{sentence_id: string\|null, ahead?: 1–50}` | jak `svc.progress` (LOOKAHEAD, budżety); dla książki BEZ manifestu = zlecenie NOWEGO tytułu → limit na urządzenie; `ahead` („Przygotuj dalej”, 07.12) dodaje pierwsze `ahead` niegotowych batchy niezależnie od pozycji czytelnika (przycięte do `MAX_BATCHES_PER_CALL`; odpowiedź ma pole `ahead:{asked,targets,max}`); osobny limit `PUBLIC_AHEAD_PER_DEVICE_PER_MIN` (domyślnie 6/min na urządzenie, 3× na IP); zły `ahead` → błąd `bad_ahead` (400) | no-store                                               |
| `POST /p/v1/diag` body `{code,status,route,book,n,online,at,msg}`                  | raport błędu klienta: pola przycinane (`sanitizeReport`), wpis w logach Workera (`ev:client_err`, urządzenie tylko jako skrót); odpowiedź 204; limit 30/min na urządzenie                                                                                                                                                                                                                                                                               | no-store                                               |
| `GET /p/v1/books/{num}/audio/{n}/meta`                                             | metadane audio batcha n (kształt jak narzędzie `book_audio_meta`: `{v, book, n, voice, format:"mp3", bitrate, sample_rate, bytes, asset, release, gap_s, encoder_delay, sentences:[{sid,b0,b1,dur,words:[[ti,start,end]]}]}`); brak nagrania: błąd `audio_not_ready`                                                                                                                                                                                    | wg Workera (ETag)                                      |
| `GET /p/v1/books/{num}/audio/{n}?from=&to=`                                        | bajty MP3 (surowe, bez base64) z zakresu `[from,to)`, nagłówki `Content-Range`, `ETag`; kawałek ≤ `MCP_AUDIO_CHUNK_BYTES` (196608 B); dane publiczne, `X-EG-Device` opcjonalny dla GET                                                                                                                                                                                                                                                                  | `no-store` po stronie aplikacji                        |
| `GET /p/v1/search?q=`                                                              | jak `svc.search` (Gutendex/katalog)                                                                                                                                                                                                                                                                                                                                                                                                                     | `public, max-age=3600`                                 |
| `GET /p/v1/limits`                                                                 | `{device:{new_titles_today, new_titles_max}, global:{usd_today, usd_max}}` dla `X-EG-Device`                                                                                                                                                                                                                                                                                                                                                            | no-store                                               |

Limity (vars w wrangler.toml; wartości produkcyjne z 08.12.2026): `PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY=3`,
`PUBLIC_NEW_TITLES_PER_IP_PER_DAY=3`, `PUBLIC_MAX_NEW_TITLES_PER_DAY=10` (globalnie), `PUBLIC_RATE_PER_IP_PER_MIN=300`,
`PUBLIC_RATE_PER_DEVICE_PER_MIN=120` (audio GET), `PUBLIC_AHEAD_PER_DEVICE_PER_MIN=6` (domyślnie w kodzie); istniejące
`MAX_USD_PER_DAY=15`, `MAX_BATCHES_PER_DAY=40`, `MAX_DISPATCHES_PER_DAY=40`, `LOOKAHEAD=3`, `MAX_BATCHES_PER_CALL=3` obowiązują łącznie
dla wszystkich. Kontynuacja już rozpoczętej książki (LOOKAHEAD) nie zużywa
limitu nowych tytułów (koszt wspólny — każda część powstaje raz dla wszystkich). Liczniki w Durable Object `Coordinator`.
Kody błędów limitów: `limit_device_new_titles`, `limit_ip_new_titles`, `limit_global_new_titles`, istniejące `daily_*`.

Dziennik żądań (od 07.12): każde żądanie `/p/*` zapisuje w logach Workera `{ev:"req", m, p, s, ms, d, ra}` (bez treści; `d` = skrót
urządzenia).

Audio (kontrakt dla aplikacji, 06.12.2026): aplikacja nie zleca generowania nagrań przez `/p/v1` — pobiera tylko gotowe; nagrania
są gotowe, gdy w manifeście `batches[i].audio == "ready"`. Od 07.12 audio rusza RÓWNOLEGLE z tekstem: `book.yml` woła `audio.yml`
bez czekania na całą macierz tekstu (`wait_ready` w `audio-batch.yml` — każdy batch czeka na własny tekst `ready`), a przy starcie
nowej książki Worker od razu włącza tryb „cała książka” (`wantWholeBook`). Domyślny silnik: Phonon 31m.

Zdania z codziennego języka (07–08.12, pole `games.daily` w batchu): jedno dodatkowe żądanie modelu na batch (`EG_DAILY=0` wyłącza;
prompt `daily-v2`), elementy `{id:"d<książka>-b<NNN>-NN", toks, gls, target, gap, sub}`; `gls` = polska glosa każdego słowa. Audio: te
zdania są doklejane do audio batcha jako zdania syntetyczne (sid = id, czasy słów jak dla zdań z lektur). Gry 1, 2 i 4 używają `daily`;
bez `daily` wracają do zdań z książki; gra 3 (Definicja) zostaje na zdaniach z książki. Lista książek w aplikacji = zawsze `GET /p/v1/catalog` (bez listy
wbudowanej; offline — tylko książki pobrane).

## PWA `apps/play/` (właściciele: agent WEB — ekrany i dane; agent OFFLINE — powłoka offline i strony informacyjne)

- Źródło ekranów: pliki artefaktu (`screens/biblioteka.html`, `czytanie.html`, `utrwalanie.html`, `kolekcja.html`,
  `eg-core.js`, `index.html`) — źródła w `apps/play/src/` (od 08.12 zsynchronizowane z wdrożonymi plikami; artefakt claude.ai to osobna,
  starsza kopia).
- Build: statyczny (bez frameworka): `node scripts/build.mjs` w `apps/play` → `apps/play/dist` (pobiera katalog z sieci; `EG_SKIP_CATALOG=1`
  pomija). `node scripts/sw-manifest.mjs <dist>` wpisuje wersję `sw.js` (hash plików rdzenia). Wdrożenie 07–08.12 szło z gotowego dist przez
  `wrangler deploy` z katalogu roboczego; wdrożenie prosto z repo (build + `wrangler deploy` w `services/batches`) nie było jeszcze ćwiczone.
- Usuwane zależności od claude.ai: `window.claude` (db, user, mcp, tts, dictation, assets), `uwagi.js`, `h2c.js`.
- **Transport** (agent WEB, w `eg-core.js`): zamiast MCP → `fetch('/p/v1/...')` z `X-EG-Device`.
- **Dane użytkownika** (agent WEB): tylko lokalnie — `EG.storage` na localStorage (jak dziś) + **eksport/import kopii
  zapasowej** (plik JSON) na ekranie Kolekcja/Ustawienia. Brak synchronizacji.
- **Treść książek offline** (agent WEB): IndexedDB `eg-books` (v1), magazyny `manifests` (klucz `num`) i `batches`
  (klucz `"<num>:<n>"`, wartość = tekst JSON batcha). Pobrane części zostają na stałe; przycisk „Pobierz całą książkę
  (gotowe części) do czytania offline” + automatycznie zapisywane części, które użytkownik czyta, i LOOKAHEAD.
  API dla innych ekranów: `EG.offline.{status(num), downloadBook(num, onProgress), removeBook(num), usage()}` (od 06.12.2026 obejmują też nagrania).
- **Tempo czytania (08.12)**: ekran Czytanie ma „Tempo − / +” co 10% (50–200%), `EG.audio.setRate/getRate`, zapis `eg__audio_rate`,
  `preservesPitch`. Przycisk „Czytaj całość” (pod stroną) czyta wszystkie zdania bieżącej strony i jest wyłączony, gdy nie ma strony.
- **Reset danych v2 (07.12)**: jednorazowo (flagi `eg_reset_daily_v2` / `eg__reset_daily_v2`) czyści lektury, pobrane teksty/audio,
  pozycje, kolekcję słów (`eg_saved_v1`), powtórki (`eg_review_v1`) i `eg_ids_hash_*`; zostają ustawienia.
- **Odsłuch (decyzja Marcina 06.12.2026)**: TEN SAM model audio co w artefakcie (`EG.audio` z `eg-core.js`): gotowe MP3
  (Phonon 31m, głos Easton, CBR 32 kb/s mono 24 kHz), pauzy `gap_s` między zdaniami kwestii, znaczniki wyrazów (`words`).
  **Brak systemowego TTS** (`speechSynthesis` usunięty, brak wyboru głosu). Transport: `GET /p/v1/books/{num}/audio/{n}/meta`
  i `GET /p/v1/books/{num}/audio/{n}?from=&to=` (patrz „Publiczne API” niżej). Nagrania są odtwarzane **tylko z książek
  pobranych do telefonu**; gdy nagrania nie ma w telefonie, ekran pokazuje komunikat „Trzeba pobrać książkę…” (stan `nodl`),
  nie sam tekst i nie głos systemowy.
- **Pobieranie całej książki (offline)**: przycisk „Pobierz całą książkę do trybu offline” na karcie w Bibliotece →
  `EG.offline.downloadBook(num, onProgress)`: (1) tekst wszystkich gotowych części (IndexedDB `eg-books`), (2) nagrania
  wszystkich gotowych batchy (IndexedDB `eg-audio`, kawałki po 196608 B, znacznik `keep`), z paskiem postępu
  (`{phase:'text'|'audio', done, total, pct}`), **wznawianiem** po przerwaniu (stan `K|<num>` w `eg-audio/meta` + pomijanie
  zapisanych kawałków; ponowne stuknięcie „Wznów pobieranie książki”) i przyciskiem „Wstrzymaj”. Pobrane książki **zostają
  na stałe** (LRU ich nie wypiera) do jawnego „Usuń z telefonu”. **Limit pamięci offline: 300 MB** na nagrania (stała
  `IDB_MAX` w `eg-core.js`; po przekroczeniu pobieranie kończy się komunikatem, nic nie jest wypierane). API:
  `EG.audio.{downloadBook, cancelDownload, bookStatus, removeBook, usage}`.
- **Powłoka offline** (agent OFFLINE): `sw.js` (precache powłoki: index, ekrany, eg-core, ikony, manifest, `katalog.json`
  wyszukiwarki — cache wersjonowany; runtime: `/p/v1/catalog` network-first (lista książek zawsze aktualna z serwera, cache
  tylko gdy brak sieci; `catalog()` w `eg-core.js` pyta z `cache: 'no-cache'`), `/manifest` network-first; batche i nagrania
  (`/books/*/batches/*`, `/books/*/audio/*`) SW nie dubluje — trzyma je IndexedDB), `manifest.webmanifest` (name „Education game”, PL, display standalone,
  ikony 192/512 + maskable), wskaźnik „Offline” w nagłówku, ekran **„Offline i internet”** (`screens/info.html`) z
  tabelą co działa offline / co wymaga sieci, **polityka prywatności** (`privacy.html`, wymagana przez Play),
  `/.well-known/assetlinks.json` (szablon; SHA-256 klucza z Play App Signing wpisze Marcin/Claude po założeniu aplikacji).
  **Aktualizacje (08.12)**: nowy `sw.js` aktywuje się od razu (`skipWaiting` po pobraniu całego rdzenia), a strona przeładowuje się raz
  na `controllerchange` — wcześniej stary rdzeń zostawał na telefonie, dopóki nikt nie dotknął „odśwież”. Ekrany `screens/*.html` są
  pobierane świeżo przez ramkę, ale `eg-core.js` pochodzi z precache, więc zmiana rdzenia wymaga nowej wersji SW.

## Android `apps/android/` (właściciel: agent ANDROID)

TWA wygenerowana konfiguracją Bubblewrap (`twa-manifest.json`) + projekt Gradle w repo, `applicationId` tymczasowo
`pl.educationgame.app` (do potwierdzenia przez Marcina przed pierwszym uploadem — po publikacji nie do zmiany),
minSdk wg Bubblewrap, fallback do Custom Tabs, ekran startowy, `README.md` z krokami: konto Google Play Developer
(Marcin), podpisywanie (Play App Signing + upload key — Marcin generuje, Claude nie widzi haseł), build AAB w GitHub
Actions (`.github/workflows/android.yml`, sekrety keystore), assetlinks. Plus `docs/PLAY-LISTING.md`: opis sklepu PL,
odpowiedzi do „Data safety” (brak zbierania danych osobowych; losowy identyfikator urządzenia tylko do limitów),
klasyfikacja treści, lista zrzutów.

## Zasady

- NIC nie trafia do `main` bez zgody Marcina w czacie (od 08.12 `main` zawiera całość: potok, PWA, TWA, Worker). Gałąź `play-app`
  jest historyczna. Worker uruchamia workflow z gałęzi z `GITHUB_WORKFLOW_REF` (dziś `main`).
- Każdy agent pracuje tylko w swoich katalogach; zmiany wspólnych plików zgłasza w raporcie.
- Testy: vitest dla Workera (istniejące `services/batches/test`), Playwright dla PWA (offline: `context.setOffline(true)`).
- Bez WebFetch (curl w Bash); sekretów nie wpisujemy nigdzie.
