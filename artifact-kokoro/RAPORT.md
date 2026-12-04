# Education game: warstwa audio Kokoro w aplikacji (przygotowane, NIEopublikowane)

Stan na 04.12.2026. Artefakt `350bfd7a-ff2a-493c-9b44-fcc24877d647`, baza: wersja `1796375045-504b`. Pliki źródłowe pobrane z artefaktu (sha256 identyczne z kopiami w `/home/claude/eg-kokoro/src/`). **Nic nie zostało opublikowane.** Artefakt, deklaracja, baza i repo są bez zmian.

## 1. Pliki gotowe do publikacji (`/home/claude/eg-audio-app/out/`)
| Plik | Linie przed → po | Zmiana |
|---|---|---|
| `eg-core.js` | 967 → 1481 | nowy moduł `EG.audio`; usunięty głos claude.ai (`use('tts')`, `speak`, `ttsState`, `ttsAvailable`, aliasy `__appSpeak` i `__appTtsState`); `EG.stop()` zatrzymuje nagranie; `MCP_TOOLS` += `book_audio_meta`, `book_audio`; `version` 1.6 |
| `index.html` | 77 → 81 | `eg-core.js?v=11`; odblokowanie audio przy pierwszym dotyku w ramce (`touchend`/`pointerup`/`click`/`keydown`, faza capture → `EG.audio.unlock()`) |
| `screens/czytanie.html` | 1687 → 1585 | ścieżki głosu Claude i `speechSynthesis` usunięte (bridge, synthSpeak, pickVoice, chunks, packParts, speechText); `toggleSpeak(id, req)` → `EG.audio.toggle`; prefetch w `renderPage`; 🔊 w dymku = wyraz/fraza/czasownik frazowy wg `words`; stan „wait” (⏳) |
| `screens/utrwalanie.html` | 1843 → 1891 | `sayBtn` niesie `data-sid` / `data-ti` / `data-k`; gry 1–4: zdanie = nagranie zdania; „Słowo z luki”, „Poprawna odpowiedź” (gra 3), „W oryginale”, „Wskazane przez Ciebie” = wycinek zdania; dystraktory, „Podstawione”, słowa gier 5–6 = „Brak nagrania dla tego słowa”; prefetch zdań zadania w `render` |
| `screens/kolekcja.html` | 719 → 729 | 🔊 „Zdanie” (gdy wpis ma `sentence_id`) = nagranie zdania, pobierane przy otwarciu szczegółów; 🔊 hasła = „Brak nagrania dla tego słowa”; bez `speechSynthesis` |
| `declaration.json` | nowy | przygotowana deklaracja: `mcp.servers[0].tools` += `book_audio_meta`, `book_audio` (`tts` na razie zostaje) |
| `kokoro-audio.diff` | nowy | diff unified 5 plików względem 504b (1282 linie) |

Bez zmian: `biblioteka.html`, `uwagi.js`, `h2c.js` i dane. Formatowanie dialogów z 504b jest nietknięte: diff Czytania nie zmienia `dialogize`, `markRows` ani wierszy U031, tylko przyciski 🔊.

**Legacy:** wybrałem usunięcie zamiast flagi `EG_LEGACY_VOICE`. Żaden ekran ani `uwagi.js` nie woła już `EG.speak`. Jedynie zapasowe atrapy ekranów otwartych poza ramką mają `speak()`: w Bibliotece została, z Utrwalania i Kolekcji ją usunąłem.

## 2. `EG.audio` (eg-core.js): budowa
API: `unlock()`, `toggle(id, req)`, `play(id, req)`, `stop()`, `current()`, `onState(cb)`, `status(req)`, `prepare(book, chapterSids, pageSids)`, `prefetch(sids, book?)`, `message(state)`, `__debug()`.
`req`: `{book, sids:[...]}` (zdanie albo kwestia) lub `{book, word:{sid, a, b}}` (wyraz/fraza: tokeny a..b). Książka wynika też z prefiksu `gNN:` w sid.

- **Transport (KONTRAKT):** `book_audio_meta {book, n}` i `book_audio {book, n, from, to}` pobierają kawałki po 196 608 B (kawałek k = bajty k·CH … (k+1)·CH). Kod dobiera brakujące bajty, gdy serwer odda mniej, i odcina nadmiar, gdy `to` jest liczone włącznie. Sprawdza `from`, `total` i stałość `etag`; zmiana etag unieważnia meta. `audio_not_ready` daje stan „pending”. Status `pending|processing|failed` z manifestu daje „pending” bez wołania meta.
- **Bezpieczeństwo konektora:** błąd narzędzia audio (np. niezadeklarowane albo odmowa) **nie przełącza konektora w tryb lokalny dla tekstu**. Przywracany jest `mcpState`, a ustawiane `audioOff` do końca sesji, jak przy `book_status`.
- **Batch zdania:** `first_sid` z manifestu (to samo co `batchOfSid`). Offline lista batchy i meta pochodzą z IndexedDB.
- **Pobieranie:** `prepare` (Czytanie, każda zmiana strony): najpierw zdania bieżącej strony (priorytet 0), potem w tle całe batche rozdziału (priorytet 2). Kolejka ma 2 równoległe wywołania. Zmiana rozdziału anuluje tło poprzedniego. Batch „w przygotowaniu” jest sprawdzany ponownie co 60 s. `prefetch` (Utrwalanie, Kolekcja) pobiera tylko kawałki z danymi zdania.
- **Pamięć:** RAM to `Map` w kolejności LRU, limit 48 MB, kawałki bieżącego rozdziału przypięte. IndexedDB `eg-audio` ma magazyny `chunks` (ArrayBuffer), `lru` i `meta` oraz LRU 120 MB. Każda operacja jest w try/catch z timeoutem 3 s, a brak IDB oznacza pracę na samym RAM.
- **Odtwarzanie:** jeden `<audio playsinline>` w dokumencie nadrzędnym z `blob:` URL. `play()` jest **zawsze synchroniczne w handlerze kliknięcia**. Bez danych w RAM dostajemy stan `loading`, komunikat „Ładuję nagranie… Stuknij ponownie za chwilę.” i pobranie w tle bez autostartu, a po dotarciu danych zdarzenie `{state:'idle', reason:'loaded'}`.
  - Zdanie = Blob bajtów b0..b1. **Kwestia** = jeden Blob ze sklejonych bajtów kolejnych zdań, jedno `play()`, a zdarzenia `seg` (indeks zdania) przychodzą z `timeupdate`.
  - **Wyraz** = mały Blob z ramek MP3 pokrywających słowo (`cutWord`). Moduł parsuje nagłówki ramek MPEG i pomija ramkę Xing/Info oraz ID3. Zapas to 1 ramka przed słowem i ~60 ms + 1 ramka po nim. Najpierw zrobiłem przewijanie `currentTime` z wyciszeniem, ale w WebKit (Playwright/GStreamer) seek w `blob:` MP3 wracał do 0, więc z niego zrezygnowałem.
  - Opóźnienie enkodera: pipeline (`audio_build.py`) dodaje je do czasów słów i zapisuje `encoder_delay` w meta, więc aplikacja wtedy nic nie dodaje. Meta bez tego pola dostaje +46 ms. Ręczna korekta: `localStorage eg__audio_word_delay`.
  - Watchdog: długość + 4 s. `visibilitychange`, `pagehide` i `EG.stop()` (index.html przy zmianie ekranu) zatrzymują dźwięk.
- **Odblokowanie iOS:** przy pierwszym dotyku w ramce `unlock()` w tym samym synchronicznym handlerze wywołuje `src = data:audio/mpeg` (cichy MP3, 480 B, 24 kHz, 32 kb/s) i `play()`. Gdy istnieje `navigator.audioSession`, ustawia też `type = 'playback'`. Zabezpieczenie przed podwójnym startem (pointerup + click) jest w kodzie.
- **Stany i komunikaty** (`EG.audio.message`):

| Stan | Kiedy | Komunikat |
|---|---|---|
| `loading` | danych jeszcze nie ma w RAM | „Ładuję nagranie… Stuknij ponownie za chwilę.” |
| `pending` | batch w przygotowaniu albo `audio_not_ready` | „Audio w przygotowaniu — nagranie tego fragmentu będzie wkrótce.” |
| `missing` | meta jest, ale bez tego sid | „Brak nagrania dla tego zdania.” |
| `noword` | słowo bez sid albo bez timingu | „Brak nagrania dla tego słowa.” |
| `off` | brak konektora albo odmowa narzędzi audio | „Audio niedostępne — brak połączenia z serwerem nagrań.” |
| `error` | `play()` odrzucone | „Nie udało się odtworzyć — stuknij jeszcze raz.” |

  Przycisk na 2,6 s pokazuje ⏳ zamiast 🔊 (klasa `wait`).

**Założenia kontraktu, które przyjąłem (do potwierdzenia):** `b1` jest wyłączne (tak wychodzi z próbki pipeline'u: b1 zdania i = b0 zdania i+1); `dur` i czasy słów są w sekundach liczonych od początku zdania; `words[]` dla frazy obejmuje tokeny a..b. Rozdzielony czasownik frazowy („put … on”) gra od czasownika do partykuły, razem z wyrazami pomiędzy.

## 3. Deklaracja (punkt 3 zadania)
`read_declaration` dla 504b: `{"assets":{},"db":{},"dictation":{},"mcp":{"servers":[{"server":"Education game batches","tools":["book_manifest","book_batch","book_progress","book_add","book_search","book_status"]}]},"tts":{},"user":{}}`, contract 0.2.100, read `owner`. W plikach artefaktu deklaracji nie ma (list_files nie zawiera manifestu). Zmienia się ją wyłącznie przez `declare_capabilities`, które **samo publikuje nową wersję** z niezmienioną treścią.
Przygotowane: `out/declaration.json`. Kolejność wdrożenia:
1. `declare_capabilities(slug, base_version = wersja live, capabilities = declaration.json.capabilities)`;
2. `publish_files` z `out/` (eg-core.js, index.html, screens/czytanie|utrwalanie|kolekcja.html) w trybie patch, z `base_version` zwróconą w kroku 1;
3. później, po sprawdzeniu na telefonie, osobnym wywołaniem usunąć `tts` z deklaracji (kod już go nie używa).

Gdy narzędzia audio nie są zadeklarowane albo widz odmówi zgody, nowy kod działa dalej: tekst się ładuje, a 🔊 pokazuje „Audio niedostępne”. Sprawdza to test poniżej.

## 4. Testy (Playwright 1.63; serwer `python3 -m http.server 8765` w `test/site`)
Atrapa MCP (`test/mock.js`) podmienia `window.claude.use('mcp')` i obsługuje `book_manifest`, `book_batch`, `book_status`, `book_progress`, `book_audio_meta` i `book_audio`, na prawdziwych plikach MP3. Dane tekstowe to rozdział 1 książki 45 (plik artefaktu), podzielony na batch 1 (s0001–s0059) i batch 2 (s0060–s0135).
- `test/audio/`: sztuczne MP3 z ffmpeg (CBR 32 kb/s, mono, 24 kHz, bez ID3/Xing, jeden strumień na zdanie, sklejone), meta w formacie KONTRAKTU (`test/gen/make_audio.py`).
- `test/audio_real/`: s0001–s0004 to **prawdziwa próbka Kokoro z pipeline'u** (`/home/claude/eg-audio/scratch/out/b001.mp3` i `001.json`, af_heart, `encoder_delay` 0.046042). Pozostałe zdania są sztuczne, kodowane bez rezerwuaru bitów, z przesunięciem czasów słów. Uwaga: ścieżka `/home/claude/eg-audio/sample/` ze zlecenia nie istniała, próbka leży w `scratch/out`.

Uruchomienie: `node test/run.js chromium pixel iphone` oraz `AUDIO=audio_real node test/run.js chromium pixel iphone`.
**Wynik: 69/69 PASS dla każdego zestawu** (Chromium desktop, Pixel 7 = Chromium z emulacją dotyku i mobile, iPhone 13 = WebKit 26.6 z emulacją). Wyniki są w `test/results.json` i `test/results_audio_real.json`.

| Scenariusz (na każdym profilu) | Co sprawdza |
|---|---|
| prefetch | zdania bieżącej strony są w RAM po wejściu w rozdział |
| zdanie | `play()` wywołane w trakcie zdarzenia `click` ramki (`window.event`), cichy klip odblokowujący w tym samym geście (pointerup/touchend); Blob = dokładnie bajty b0..b1; `currentTime` rośnie; przycisk `.playing` |
| stop | drugi tap zatrzymuje |
| przełączanie | tap w inny 🔊 przerywa poprzedni; nowy Blob = bajty nowego wiersza |
| wyraz (dymek) | Blob = ramki obejmujące słowo (np. słowo 1,50–1,73 s → ramki 60–76 = 1,440–1,824 s, 1536 B); gra do końca (`ended`) i się zatrzymuje |
| kwestia | 4 zdania = jeden Blob (136 704 B = suma b1−b0), jedno `play()`, `duration` = suma `dur` (34,18 s), przejście przez granicę zdań przy playbackRate 4 bez przerwy, podświetlone wszystkie zdania |
| IndexedDB | po przeładowaniu 0 wywołań `book_audio`, 20 kawałków z IDB |
| brak zdania w meta | „Brak nagrania dla tego zdania”, ⏳ |
| brak audio (batch 2 „processing”) | „Audio w przygotowaniu”, ⏳, brak `play()`, brak wywołania meta; ⏳ znika po 2,6 s |
| ładowanie (konektor spowolniony o 1,2 s) | tap przed pobraniem daje „Ładuję nagranie…”, potem zdarzenie `loaded` i odtworzenie |
| brak IndexedDB (`window.indexedDB` rzuca) | działa z RAM, bez błędów JS |
| Kolekcja | 🔊 Zdanie (sentence_id) gra nagranie (u `audio_real` prawdziwe s0001 = 189 408 B, także w WebKit); 🔊 hasła daje „Brak nagrania dla tego słowa” i zatrzymuje poprzednie |
| Utrwalanie, gra 1 | 🔊 zdania po odpowiedzi; „Słowo z luki” = wycinek zdania; „Twój wybór” (zła odpowiedź) daje „Brak nagrania dla tego słowa” |
| brak konektora | tekst z plików lokalnych; 🔊 daje „Audio niedostępne”, bez dźwięku |
| narzędzia audio niezadeklarowane | tekst nadal z konektora (`remote = on`), 🔊 daje „Audio niedostępne” |
| bez błędów JS | na każdym ekranie |

Ograniczenia testów:
- WebKit w Playwright to WebKit na Linuksie z GStreamerem, a nie iOS (AVFoundation).
- Emulacja iPhone'a nie odtwarza zasad iOS: gestu wymaganego dla mediów, przełącznika wyciszenia, blokady ekranu ani polityki ramki w aplikacji Claude. Odtwarzania na prawdziwym urządzeniu nie zweryfikowałem.
- W `audio_real` prawdziwe nagranie Kokoro ma tylko 4 zdania narracji. Kwestie były testowane na sztucznych MP3.
- Gry 2–6 Utrwalania są sprawdzone tylko kodem (te same `sayLine`, `sayBtn` i `wordCard`), bez osobnych scenariuszy.

## 5. Do sprawdzenia na prawdziwym telefonie (Android Chrome, iPhone Safari i aplikacja Claude)
1. **Pierwszy tap na iPhonie:** czy 🔊 gra od pierwszego dotknięcia, także w aplikacji Claude (WKWebView, ramka cross-origin). Przy odmowie pojawia się „Nie udało się odtworzyć — stuknij jeszcze raz”.
2. **Odblokowanie a muzyka w tle:** cichy klip przy pierwszym dotyku w aplikacji (także bez użycia 🔊) oraz `audioSession.type = 'playback'` mogą **zatrzymać muzykę lub podcast** odtwarzany w tle na iPhonie. Jeśli to przeszkadza, można odblokowywać tylko przy pierwszym dotknięciu 🔊 (zmiana o 1 linię w index.html).
3. Przełącznik wyciszenia na iPhonie: `<audio>` powinno grać mimo trybu cichego.
4. **Precyzja wycinka wyrazu:** czy słowo nie jest ucięte i czy nie słychać sąsiednich słów. Korekta przez `localStorage eg__audio_word_delay` (sekundy). Sprawdzić też, czy na początku wycinka nie ma trzasku.
5. **Kwestia:** czy na granicy zdań w sklejonym Blobie nie ma trzasku ani przerwy, szczególnie na iOS (WebKit/GStreamer i Chromium grały ciągle).
6. **Czas do pierwszego dźwięku** po wejściu w rozdział: meta i 1–2 wywołania `book_audio` po 192 KiB (base64 ok. 256 KiB) dla bieżącej strony, potem ok. 20–25 wywołań na batch w tle. Do sprawdzenia, czy konektor wytrzymuje takie tempo (2 równoległe wywołania) i czy nie zwalnia ładowania tekstu.
7. **IndexedDB w ramce:** na iOS w aplikacji Claude może jej nie być, być partycjonowana albo czyszczona po 7 dniach. Wtedy działa sam RAM i nagrania są pobierane przy każdym otwarciu.
8. Okienko zgody na nowe narzędzia MCP po `declare_capabilities` (Marcin na telefonie) i zachowanie, gdy zgody nie będzie: aplikacja pokaże wtedy „Audio niedostępne”.
9. Blokada ekranu lub przejście aplikacji w tło zatrzymuje dźwięk (`visibilitychange`), co jest zamierzone. Sprawdzić, czy po powrocie 🔊 działa od razu.
10. Wersja z Google Play (WebView/TWA): `blob:` media, IndexedDB, gest.

## 6. Pozostałe uwagi
- Hasło w Kolekcji, dystraktory i słowa gier 5–6 nie mają nagrania. Pokazują „Brak nagrania dla tego słowa” zgodnie z decyzją. Klipy leksykonu (`book_audio_words`, app.md 3.6) nie wchodzą w zakres tego kontraktu.
- Zdarzenia `seg` (bieżące zdanie kwestii) są emitowane, ale Czytanie nadal podświetla cały wiersz, jak przed zmianą. Podświetlanie zdania po zdaniu można dodać później.
- Rozmiar `eg-core.js` wzrósł z 51 do 80 KB, z czego ok. 0,6 KB to cichy MP3 w base64.
- Pliki testów: `/home/claude/eg-audio-app/test/` (`run.js`, `mock.js`, `gen/make_audio.py`, `site/` z dowiązaniami do `out/`).
