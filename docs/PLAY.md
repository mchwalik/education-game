# Education game — wersja na Google Play (kontrakt prac, 03.12.2026)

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

| metoda i ścieżka                                                     | opis                                                                                                                            | cache                                                  |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `GET /p/v1/health`                                                   | `{ok, service, time}`                                                                                                           | no-store                                               |
| `GET /p/v1/catalog`                                                  | lektury mające ≥1 gotowy batch: `{books:[{num,title,author,batches_ready,batches_total,progress_pct,lang:"en"}], generated_at}` | `public, max-age=300`                                  |
| `GET /p/v1/books/{num}/manifest`                                     | jak `/v1/books/{num}/manifest` (treść manifestu)                                                                                | `public, max-age=15` + ETag                            |
| `GET /p/v1/books/{num}/batches/{n}`                                  | jak `/v1/.../batches/{n}`; tylko batch `ready`                                                                                  | `public, max-age=31536000, immutable` gdy ready + ETag |
| `POST /p/v1/books/{num}/progress` body `{sentence_id: string\|null}` | jak `svc.progress` (LOOKAHEAD, budżety); dla książki BEZ manifestu = zlecenie NOWEGO tytułu → limit na urządzenie               | no-store                                               |
| `GET /p/v1/books/{num}/audio/{n}/meta` | metadane audio batcha n (kształt jak narzędzie `book_audio_meta`: `{v, book, n, voice, format:"mp3", bitrate, sample_rate, bytes, asset, release, gap_s, encoder_delay, sentences:[{sid,b0,b1,dur,words:[[ti,start,end]]}]}`); brak nagrania: błąd `audio_not_ready` | wg Workera (ETag) |
| `GET /p/v1/books/{num}/audio/{n}?from=&to=` | bajty MP3 (surowe, bez base64) z zakresu `[from,to)`, nagłówki `Content-Range`, `ETag`; kawałek ≤ `MCP_AUDIO_CHUNK_BYTES` (196608 B); dane publiczne, `X-EG-Device` opcjonalny dla GET | `no-store` po stronie aplikacji |
| `GET /p/v1/search?q=`                                                | jak `svc.search` (Gutendex/katalog)                                                                                             | `public, max-age=3600`                                 |
| `GET /p/v1/limits`                                                   | `{device:{new_titles_today, new_titles_max}, global:{usd_today, usd_max}}` dla `X-EG-Device`                                    | no-store                                               |

Limity (vars w wrangler.toml, nowe): `PUBLIC_NEW_TITLES_PER_DEVICE_PER_DAY=1`, `PUBLIC_NEW_TITLES_PER_IP_PER_DAY=3`,
`PUBLIC_MAX_NEW_TITLES_PER_DAY=10` (globalnie), `PUBLIC_RATE_PER_IP_PER_MIN=60`; istniejące `MAX_USD_PER_DAY`,
`MAX_BATCHES_PER_DAY` itd. obowiązują łącznie dla wszystkich. Kontynuacja już rozpoczętej książki (LOOKAHEAD) nie zużywa
limitu nowych tytułów (koszt wspólny — każda część powstaje raz dla wszystkich). Liczniki w Durable Object `Coordinator`.
Kody błędów limitów: `limit_device_new_titles`, `limit_ip_new_titles`, `limit_global_new_titles`, istniejące `daily_*`.

Audio (kontrakt dla aplikacji, 06.12.2026): aplikacja nie zleca generowania nagrań przez `/p/v1` — pobiera tylko gotowe; nagrania
są gotowe, gdy w manifeście `batches[i].audio == "ready"`. Lista książek w aplikacji = zawsze `GET /p/v1/catalog` (bez listy
wbudowanej; offline — tylko książki pobrane).

## PWA `apps/play/` (właściciele: agent WEB — ekrany i dane; agent OFFLINE — powłoka offline i strony informacyjne)

- Źródło ekranów: pliki artefaktu (`screens/biblioteka.html`, `czytanie.html`, `utrwalanie.html`, `kolekcja.html`,
  `eg-core.js`, `index.html`) — kopia robocza w `/home/claude/fix/` (najnowsze poprawki U031–U034 wejdą też tam).
- Build: statyczny (bez frameworka; dopuszczalny prosty skrypt kopiujący `scripts/build.mjs` → `apps/play/dist`).
- Usuwane zależności od claude.ai: `window.claude` (db, user, mcp, tts, dictation, assets), `uwagi.js`, `h2c.js`.
- **Transport** (agent WEB, w `eg-core.js`): zamiast MCP → `fetch('/p/v1/...')` z `X-EG-Device`.
- **Dane użytkownika** (agent WEB): tylko lokalnie — `EG.storage` na localStorage (jak dziś) + **eksport/import kopii
  zapasowej** (plik JSON) na ekranie Kolekcja/Ustawienia. Brak synchronizacji.
- **Treść książek offline** (agent WEB): IndexedDB `eg-books` (v1), magazyny `manifests` (klucz `num`) i `batches`
  (klucz `"<num>:<n>"`, wartość = tekst JSON batcha). Pobrane części zostają na stałe; przycisk „Pobierz całą książkę
  (gotowe części) do czytania offline” + automatycznie zapisywane części, które użytkownik czyta, i LOOKAHEAD.
  API dla innych ekranów: `EG.offline.{status(num), downloadBook(num, onProgress), removeBook(num), usage()}` (od 06.12.2026 obejmują też nagrania).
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

## Android `apps/android/` (właściciel: agent ANDROID)

TWA wygenerowana konfiguracją Bubblewrap (`twa-manifest.json`) + projekt Gradle w repo, `applicationId` tymczasowo
`pl.educationgame.app` (do potwierdzenia przez Marcina przed pierwszym uploadem — po publikacji nie do zmiany),
minSdk wg Bubblewrap, fallback do Custom Tabs, ekran startowy, `README.md` z krokami: konto Google Play Developer
(Marcin), podpisywanie (Play App Signing + upload key — Marcin generuje, Claude nie widzi haseł), build AAB w GitHub
Actions (`.github/workflows/android.yml`, sekrety keystore), assetlinks. Plus `docs/PLAY-LISTING.md`: opis sklepu PL,
odpowiedzi do „Data safety” (brak zbierania danych osobowych; losowy identyfikator urządzenia tylko do limitów),
klasyfikacja treści, lista zrzutów.

## Zasady

- Gałąź robocza `play-app`; NIC nie trafia do `main` bez zgody Marcina (merge = automatyczny deploy Workera).
- Każdy agent pracuje tylko w swoich katalogach; zmiany wspólnych plików zgłasza w raporcie.
- Testy: vitest dla Workera (istniejące `services/batches/test`), Playwright dla PWA (offline: `context.setOffline(true)`).
- Bez WebFetch (curl w Bash); sekretów nie wpisujemy nigdzie.
