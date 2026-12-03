# Education game — materiały do sklepu Google Play (PL)

Stan na **03.12.2026**. Teksty są gotowe do wklejenia w Play Console; wszystkie twierdzenia o wymaganiach Play mają źródło i datę sprawdzenia
(sekcja „Źródła”). Co nieustalone — oznaczone **nieustalone**. Kroki konta, kluczy i buildu: `apps/android/README.md`; kontrakt: `docs/PLAY.md`.

## 1. Dane podstawowe

| Pole w Play Console           | Wartość                                                                                                                                                                                                                                       |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Nazwa aplikacji (≤ 30 znaków) | `Education game` (14 znaków)                                                                                                                                                                                                                  |
| Pakiet (`applicationId`)      | `pl.educationgame.app` — do potwierdzenia przed pierwszym uploadem, potem nie do zmiany                                                                                                                                                       |
| Typ                           | Aplikacja (App), nie gra                                                                                                                                                                                                                      |
| Cena                          | Bezpłatna (po wydaniu za darmo nie da się zmienić na płatną)                                                                                                                                                                                  |
| Kategoria                     | **Education** („Edukacja”) — w opisie kategorii Play: _exam preparations, study-aids, vocabulary, educational games, language learning_. Alternatywa: Books and Reference (czytniki, słowniki) — nie rekomenduję, bo sednem jest nauka języka |
| Tagi (maks. 5)                | nauka języków, angielski (dobór z listy podpowiedzi Play w konsoli — lista tagów jest dynamiczna)                                                                                                                                             |
| Język domyślny                | polski (pl-PL); wersję angielską (en-US) można dodać później — teksty poniżej są tylko po polsku                                                                                                                                              |
| E-mail kontaktowy             | **wymagany** w sklepie — `marcin.chwalik@gmail.com` (ten sam co w `privacy.html`)                                                                                                                                                             |
| Strona / polityka prywatności | `https://<host>/privacy.html` (polityka musi być **w sklepie i w aplikacji** — jest ekran „Offline i internet” z linkiem)                                                                                                                     |

## 2. Teksty sklepu

### Krótki opis (limit 80 znaków; tu 75)

```
Angielski z klasycznych książek: czytanie, tłumaczenia i gry, także offline
```

Zgodne z wytycznymi Play dla krótkiego opisu: bez emoji, bez wezwań do działania („pobierz teraz”), bez superlatywów i ranking-słów, bez
kropki na końcu jednego zdania, bez WIELKICH LITER dla wyróżnienia.

### Pełny opis (limit 4000 znaków; tu 2461) — wariant przyjęty 03.12.2026: bez nazwy „Project Gutenberg”; tekst 1:1 z wersją wpisaną do Play Console

```
Education game to aplikacja do nauki angielskiego przez czytanie prawdziwych książek. Wybierasz lekturę z biblioteki, czytasz ją po angielsku fragment po fragmencie, a to, czego nie rozumiesz, sprawdzasz jednym dotknięciem: znaczenie słowa, tłumaczenie zdania na polski, odsłuch całego wiersza.

Co robi aplikacja

• Czytanie książek po angielsku. Tekst jest podzielony na części i strony, a aplikacja zapamiętuje, gdzie skończyłeś.
• Słowa i zdania pod ręką. Stuknij słowo, żeby zobaczyć jego znaczenie; stuknij zdanie, żeby zobaczyć tłumaczenie pod wierszem.
• Kolekcja słów, par i fraz. Dodajesz do niej to, co chcesz zapamiętać, i możesz ją sortować oraz filtrować według lektury i rodzaju.
• Sześć gier do utrwalania: Luka, Rozsypanka, Definicja, Podstawienie, Krzyżówka i Pary. Ćwiczą słowa z książek, które czytasz, i z Twojej kolekcji.
• Odsłuch angielskiego głosem systemowym telefonu.
• Biblioteka gotowych lektur i wyszukiwarka katalogu. Możesz też zamówić przygotowanie nowego tytułu; dla ochrony przed nadużyciami obowiązuje dzienny limit nowych lektur.

Działa bez internetu

Pobrane części książek, tłumaczenia, wszystkie gry, kolekcja słów, postępy i odsłuch działają w trybie samolotowym. Internet jest potrzebny tylko do pobrania nowych części i nowych książek, przygotowania nowego tytułu oraz odświeżenia katalogu. Odsłuch offline wymaga pobranego w telefonie głosu angielskiego (Ustawienia, Zamiana tekstu na mowę).

Prywatność

• Bez kont i logowania.
• Bez reklam i bez narzędzi analitycznych.
• Postępy, kolekcja i pobrane książki są zapisane tylko w Twoim telefonie; aplikacja pozwala wykonać eksport i import kopii zapasowej, bo wyczyszczenie danych aplikacji lub witryny usuwa je bezpowrotnie.
• Do serwera trafiają tylko zapytania potrzebne do działania aplikacji (katalog, pobieranie części książek, wyszukiwanie, postęp czytania, zamówienie lektury) wraz z losowym identyfikatorem urządzenia; serwer widzi też adres IP. Identyfikator i adres IP służą wyłącznie do egzekwowania limitów i ochrony przed nadużyciami. Nie udostępniamy ich nikomu. Na serwerze zapisujemy tylko ich nieodwracalne skróty (SHA-256 z solą) i usuwamy je automatycznie, najpóźniej po ok. 4 dobach.

Aplikacja jest bezpłatna. Interfejs jest po polsku, a czytane książki są po angielsku.

Teksty

Książki pochodzą z domeny publicznej. Tłumaczenia, objaśnienia i ćwiczenia przygotowano na potrzeby aplikacji z pomocą sztucznej inteligencji i mogą zawierać błędy.
```

Uwagi do treści:

- Wszystkie funkcje w opisie pochodzą z działających ekranów `apps/play/src/screens` (Biblioteka, Czytanie, Utrwalanie — 6 gier, Kolekcja, „Offline i internet”)
  i z `docs/PLAY.md`. Po zmianie funkcji trzeba poprawić opis (Play wymaga, by metadane odzwierciedlały aplikację).
- Zdanie o sztucznej inteligencji jest zgodne z pipeline’em (tłumaczenia i ćwiczenia generuje model językowy); zostaw je albo zmodyfikuj świadomie.
- Nie ma tu opinii użytkowników, rankingów ani cen — Play zakazuje takich elementów w metadanych.

## 3. Project Gutenberg — nazwa, znak towarowy, sformułowania

**Decyzja Marcina 03.12.2026: wariant A — w aplikacji i w sklepie nie używamy nazwy „Project Gutenberg”** (build `apps/play` podmienia wzmianki w ekranach, test pilnuje braku frazy w `dist/`). Poniżej analiza, na której oparto decyzję.

**Co mówi licencja Project Gutenberg** (tekst „The Full Project Gutenberg License” z oficjalnej kopii pliku książki na mirrorze `gutenberg.pglaf.org`, plik `/2/6/9/2699/2699-0.txt`):

- **1.B** — „Project Gutenberg” to **zarejestrowany znak towarowy**; może być użyty na dziele lub w związku z nim tylko przez osoby, które zgadzają się na warunki licencji.
- **1.C** — jeśli dzieło jest w domenie publicznej w USA, a Ty jesteś w USA, fundacja nie rości sobie prawa do zakazania kopiowania, dystrybucji ani tworzenia dzieł zależnych, **pod warunkiem że usunięto wszystkie odwołania do Project Gutenberg**.
- **1.D** — poza USA obowiązują dodatkowo przepisy o prawach autorskich danego kraju; fundacja nie zapewnia, że dzieło jest wolne od praw w innych krajach.
- **1.E** („dopóki nie usunąłeś wszystkich odwołań do Project Gutenberg”): zdanie z 1.E.1 **z aktywnym linkiem lub bezpośrednim dostępem do pełnej licencji** musi być wyświetlane **w widocznym miejscu** przy każdym dostępie do dzieła z frazą „Project Gutenberg”; nie wolno oderwać pełnych warunków licencji (1.E.4); format inny niż oficjalny wymaga pełnej licencji i zapewnienia kopii oryginału (1.E.6); **nie wolno pobierać opłat** (1.E.7), chyba że 1.E.8 (20% zysku brutto dla właściciela znaku, zwrot pieniędzy itd.) albo 1.E.9 (pisemna zgoda fundacji i właściciela znaku).

Zdanie z 1.E.1 (dosłownie, po angielsku):

> This eBook is for the use of anyone anywhere at no cost and with almost no restrictions whatsoever. You may copy it, give it away or re-use it under the terms of the Project Gutenberg License included with this eBook or online at www.gutenberg.org

**Dwie drogi (decyzja Marcina; obie zgodne z licencją):**

| Wariant                              | Co trzeba zrobić                                                                                                                                                                                                                                                                                                          | Plusy / minusy                                                                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **B (rekomendowany): zostaje nazwa** | W aplikacji (np. ekran „Offline i internet” / „O książkach”, widoczny przy lekturze) zdanie 1.E.1 z klikalnym linkiem `https://www.gutenberg.org/license`; link do licencji także na stronie informacyjnej. W sklepie: akapit „Teksty” z wariantu B (źródło + brak powiązania). Aplikacja pozostaje **bezpłatna** (1.E.7) | Uczciwe wskazanie źródła, wyszukiwarka „katalog Project Gutenberg” zostaje w UI. Wymaga pilnowania, by nie pobierać opłat (monetyzacja = 20% lub zgoda 1.E.9)                         |
| **A: usuwamy wszystkie odwołania**   | Usunąć frazę „Project Gutenberg” z aplikacji, manifestu PWA (`description`), polityki prywatności, `info.html`, opisu sklepu i z tekstów w batchach (nagłówki/stopki Gutenberga); numery książek traktować jako identyfikatory wewnętrzne. W sklepie wariant A akapitu „Teksty”                                           | Brak zobowiązań z 1.E; ale 1.C dotyczy wprost USA i użytkowników w USA, a w Polsce o statusie każdej książki decyduje prawo autorskie (1.D) — i tak trzeba pilnować domeny publicznej |

**Co dotychczas zawiera aplikacja (do zgłoszenia innym agentom — poza moim zakresem):** `apps/play/src/manifest.webmanifest` (`description`: „…z książek Project Gutenberg”),
`apps/play/src/privacy.html` (nagłówek i zdanie o katalogu), `apps/play/src/screens/info.html` i `biblioteka.html` („Sprawdzone książki z Project Gutenberg”, „katalog Project Gutenberg”).
Przy wariancie B brakuje w aplikacji **zdania 1.E.1 z linkiem do licencji** w widocznym miejscu — do dodania (właściciel: agent OFFLINE/WEB).
Do sprawdzenia też: czy pipeline usuwa z treści batchy nagłówki i stopki „Project Gutenberg” (jeśli zostają, 1.E dotyczy ich wprost).

Zasady dla tekstów sklepu (niezależnie od wariantu): nie sugerować, że aplikacja jest oficjalnym produktem, partnerem ani rekomendowanym przez Project Gutenberg;
nie używać nazwy ani logo Project Gutenberg w nazwie aplikacji, ikonie, grafice funkcji ani zrzutach (nazwę wolno wymienić tylko tekstem jako źródło).

**Nieustalone:** (1) oddzielna strona zasad „Permissions, Licensing and other Common Requests” (`gutenberg.org/policy/permission`) z ewentualnymi wyjaśnieniami dot. produktów pochodnych — w dniu sprawdzenia
cały serwis `www.gutenberg.org` zwracał **HTTP 503 (przerwa serwisowa)**, więc czytałem tylko kopię licencji z mirrora; należy sprawdzić ponownie aktualne brzmienie na `https://www.gutenberg.org/policy/license`
i `…/policy/permission`; (2) czy kopia licencji z mirrora jest identyczna z bieżącą; (3) stan prawny każdej książki w Polsce (1.D) — katalog jest otwarty, więc to kwestia reguł wyboru tytułów, nie jednorazowego sprawdzenia.
To nie jest porada prawna.

## 4. Grupa docelowa i klasyfikacja treści

**Grupa docelowa (App content → Target audience and content).** Zapisane w Play Console 03.12.2026: wyłącznie **18+**. Uzasadnienie: katalog jest otwarty (wyszukiwarka i zamawianie dowolnego tytułu z domeny publicznej), a filtr treści działa tylko po metadanych katalogu (tytuł, tematy), nie po samym tekście — nie da się zagwarantować braku treści dla dorosłych, więc nie deklarujemy grup niepełnoletnich. Play: aplikacja z grupą wiekową obejmującą dzieci musi spełniać Families Policy; w sklepie nie używać elementów sugerujących dzieci (np. młodzieżowa animacja, postacie) — Play może odrzucić aplikację. Rozszerzenie grupy (np. 16–17) wymagałoby filtrowania treści książek, nie tylko metadanych.

**Klasyfikacja treści (kwestionariusz IARC w Play Console).** Wypełnia Marcin, uczciwie; błędne odpowiedzi grożą usunięciem aplikacji. Proponowane odpowiedzi:

| Obszar kwestionariusza                                              | Odpowiedź                                     | Uzasadnienie                                                                                                                                                                                                           |
| ------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kategoria                                                           | aplikacja edukacyjna / referencyjna (nie gra) | jak w sekcji 1                                                                                                                                                                                                         |
| Interakcja użytkowników, czat, treści generowane przez użytkowników | brak                                          | brak kont i komunikacji; użytkownik tylko wybiera tytuł z katalogu                                                                                                                                                     |
| Udostępnianie lokalizacji, zakupy w aplikacji, hazard, reklamy      | nie                                           | brak tych funkcji                                                                                                                                                                                                      |
| Przemoc, treści seksualne, wulgaryzmy, używki                       | **zależy od katalogu — nieustalone**          | teksty to literatura; klasyka bywa przemocowa lub dla dorosłych. Katalog jest otwarty (wyszukiwarka + zamawianie nowych tytułów), więc odpowiadaj tak, jakby dowolna książka mogła się pojawić — albo ogranicz katalog |

Wynik (PEGI/ESRB/USK/IARC…) nalicza system po wysłaniu kwestionariusza — **nieustalone** do czasu wypełnienia. Skala w Play: np. PEGI 3/7/12/16/18 (opisy w tabeli „Rating authorities and descriptions”).
Decyzja do podjęcia: czy aplikacja ma filtrować tytuły dla dorosłych (wpływa na ocenę wiekową i grupę docelową).

## 5. Bezpieczeństwo danych (Data safety) — odpowiedzi

Zgodne z kodem i `apps/play/src/privacy.html` (stan 03.12.2026): brak kont, losowy identyfikator urządzenia i IP tylko do limitów i ochrony przed nadużyciami (na serwerze tylko skróty SHA-256 z solą — `services/batches/src/public.ts` `hashId`), brak udostępniania, brak reklam. Do serwera trafiają jednak **nie wyłącznie** identyfikator i IP: także numer zamawianej książki (zapisany ze skrótami w tabeli `titles` — `services/batches/src/coordinator.ts` ~432), pozycja czytania `sentence_id` w `POST /p/v1/books/{num}/progress` (nie jest zapisywana z identyfikatorem) i treść wyszukiwania (`GET /p/v1/search?q=`, przekazywana do gutendex.com bez ID i IP — `services/batches/src/books.ts` ~330).
Formularz trzeba wypełnić nawet przy braku zbierania danych (wymagany link do polityki prywatności); „zbieranie” (collect) = przesłanie danych poza urządzenie; dane pseudonimowe trzeba ujawnić.

**Wybory zapisane w Play Console (03.12.2026):**

| Typ danych (Play Console)                                 | Zbierane / udostępniane | Wymagane / opcjonalne                         | Cele                                           |
| --------------------------------------------------------- | ----------------------- | --------------------------------------------- | ---------------------------------------------- |
| Identyfikatory urządzenia lub inne (Device or other IDs)  | zbierane / nie          | **wymagane**                                  | działanie aplikacji; ochrona przed nadużyciami |
| Aktywność w aplikacji → Interakcje z aplikacją            | zbierane / nie          | **wymagane**                                  | działanie aplikacji; ochrona przed nadużyciami |
| Aktywność w aplikacji → Historia wyszukiwania w aplikacji | zbierane / nie          | **opcjonalne**, przetwarzane **efemerycznie** | działanie aplikacji                            |

Pozostałe odpowiedzi w konsoli: dane szyfrowane w tranzycie — **TAK**; usuwanie — **automatyczne** (bez wniosku użytkownika); **brak udostępniania** danych stronom trzecim.

| Pytanie w formularzu                                                                    | Odpowiedź                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Czy aplikacja zbiera lub udostępnia wymagane typy danych?                               | **Tak** (zbiera) — na pewno **Device or other IDs**; ostrożnie także **App activity → App interactions** (numer zamówionej książki zapisany ze skrótem urządzenia, do ok. 4 dób) i **App activity → In-app search history** jako „processed ephemerally” (treść wyszukiwania przechodzi przez serwer do gutendex.com bez ID/IP). Wszystkie trzy zaznaczone w Play Console 03.12.2026 (patrz „Wybory zapisane w Play Console” powyżej)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Typ danych                                                                              | **Device or other IDs** („Identyfikatory urządzenia lub inne”) — losowy `X-EG-Device` (UUID v4) generowany w telefonie. Adres IP: Play każe ujawniać go „zależnie od użycia”, a gdy nie służy do ustalania lokalizacji, nie ma osobnej kategorii — **rekomendacja ostrożna: opisz go w tej samej pozycji** (cel identyczny) i w polityce prywatności (już jest)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Zbierane / udostępniane                                                                 | **Zbierane: tak; udostępniane: nie** (brak przekazywania stronom trzecim; przetwarzanie przez własny Worker to nie „sharing”)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Obowiązkowe czy opcjonalne                                                              | Identyfikatory urządzenia i interakcje z aplikacją — **wymagane** (aplikacja zawsze wysyła identyfikator przy żądaniach zapisu; nie ma opcji rezygnacji); historia wyszukiwania — **opcjonalne** (użytkownik nie musi korzystać z wyszukiwarki), przetwarzane efemerycznie                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Cele                                                                                    | **App functionality** (limity użycia) oraz **Fraud prevention, security, and compliance** (ochrona przed nadużyciami); **bez** Analytics, Advertising, Personalization, Account management, Developer communications                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Pozostałe typy (lokalizacja, kontakty, imię, e-mail, płatności, zdjęcia, dane osobowe…) | **Nie zbieramy**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Szyfrowanie w tranzycie                                                                 | **Tak** (HTTPS — Worker na `workers.dev`/własnej domenie z TLS; sprawdź po wdrożeniu)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Mechanizm żądania usunięcia danych                                                      | **Automatyczne usuwanie**: serwer nie przechowuje surowego identyfikatora ani IP, tylko skróty SHA-256 (z solą `PUBLIC_HASH_SALT`) w tabeli liczników; wpisy z dni starszych niż 2 doby UTC (`TITLES_RETENTION_DAYS = 2`) są kasowane przy każdej próbie zamówienia nowego tytułu i alarmem Durable Object co ~24 h (wpis żyje dobę zapisu + 2 doby, a usunięcie następuje najpóźniej przy kolejnym alarmie — łącznie maks. ok. 4 doby); liczniki zapytań/min (skrót IP) — kasowane przy obsłudze kolejnych zapytań, gdy starsze niż poprzednia minuta. Dane w telefonie użytkownik usuwa sam (odinstalowanie/wyczyszczenie danych). Wniosek o usunięcie niepotrzebny, bo skrótu nie da się powiązać z osobą; zaznacz „dane usuwane automatycznie/zanonimizowane” i podaj to w polityce (jest — sekcje „Jak długo przechowujemy dane” i „Twoje prawa”) |
| Zgodność z Families Policy                                                              | nie dotyczy (aplikacja nie jest dla dzieci)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Niezależna walidacja bezpieczeństwa (MASA)                                              | nie                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Dane zapisane tylko w telefonie (postępy, kolekcja, pobrane książki, ustawienia) **nie są „zbierane”** w rozumieniu Play (przetwarzanie wyłącznie na urządzeniu — brak obowiązku ujawniania).
Zakres retencji (potwierdzony w kodzie `Coordinator`, `TITLES_RETENTION_DAYS = 2`): identyfikator urządzenia i IP w postaci skrótów (oraz numer zamówionej książki) — doba zapisu + 2 doby UTC, usuwane przy najbliższym zamówieniu albo alarmie (co ~24 h), czyli maks. ok. 4 doby (wcześniejsze „≤ 3 doby” nie uwzględniało opóźnienia alarmu). Uwaga: logi sieciowe Cloudflare (poza naszym kodem) mogą zawierać IP wg zasad operatora.
Wszystkie zapytania `/p/v1/*` niosą nagłówek `X-EG-Device` (`apps/play/src/eg-core.js:222`; serwer wymaga go przy POST, przy GET jest opcjonalny) i IP widoczne dla serwera. Serwer zapisuje skróty wyłącznie w tabelach `titles` (zamówienia nowych tytułów) i `rate` (skrót IP, licznik minutowy).

## 6. Pozostałe deklaracje „App content” (lista kontrolna)

| Deklaracja                                          | Odpowiedź                                                                                                                  |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Polityka prywatności                                | URL `https://<host>/privacy.html` (+ link w aplikacji); e-mail kontaktowy `marcin.chwalik@gmail.com`                       |
| Reklamy                                             | **Nie**, aplikacja nie zawiera reklam                                                                                      |
| Dostęp do aplikacji                                 | Cała treść dostępna bez logowania (brak danych dostępowych dla recenzentów)                                                |
| Grupa docelowa i treść                              | sekcja 4                                                                                                                   |
| Klasyfikacja treści                                 | sekcja 4                                                                                                                   |
| Bezpieczeństwo danych                               | sekcja 5                                                                                                                   |
| Aplikacje rządowe / finansowe / zdrowotne / newsowe | Nie (aplikacja edukacyjna)                                                                                                 |
| Status trader (UE) — konto i aplikacja              | decyzja Marcina, termin 1.02.2027 (patrz `apps/android/README.md`); **nieustalone**, czy „non-trader”, to nie ocena prawna |
| Eksport/kontrola kryptografii (US export laws)      | potwierdza Marcin przy tworzeniu aplikacji (deklaracja w formularzu Create app)                                            |

## 7. Grafiki

| Zasób                             | Wymagania Play                                                                                                                                                                                                         | Stan w repozytorium                                                                                                                                                                                                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ikona aplikacji                   | **512 × 512 px**, PNG 32-bit z alfą, ≤ **1024 KB**, zgodna ze specyfikacją ikon Play; bez plakietek i tekstu sugerującego ranking/cenę/kategorie                                                                       | `docs/play-assets/icon-512.png` (kopia `apps/play/src/icons/icon-512.png`) — 512×512, RGBA, 8,6 KB: **spełnia**; do podglądu rogów i marginesów przed uploadem                                                                                                                                                                        |
| Grafika funkcji (feature graphic) | **1024 × 500 px**, JPEG albo PNG 24-bit **bez alfy**; wymagana do publikacji wizytówki; ważne elementy w środku, bez drobnych detali; kolorystyka spójna z ikoną i aplikacją (zieleń `#2f5d50`, kremowe tło `#f6f4ef`) | **jest:** `docs/play-assets/feature-graphic-1024x500.png` — 1024×500, PNG RGB bez alfy: **spełnia**                                                                                                                                                                                                                                   |
| Zrzuty ekranu — telefon           | **2–8** sztuk, PNG/JPEG (24-bit bez alfy), ≤ 8 MB każdy, każdy bok **320–3840 px**, dłuższy bok ≤ **2,3×** krótszego; zalecane 9:16 / 16:9                                                                             | **jest:** `docs/play-assets/screenshots/` — 8 plików 1082×2402 (proporcja ≈ 2,22, nie 9:16), PNG RGB; mieszczą się w limicie Play „dłuższy bok ≤ 2,3× krótszego”. Do sklepu: 01–06 i 08 (7 szt.), **pominąć `07-kolekcja-kopia.png`** (wadliwy). Gdyby konsola odrzuciła proporcje — przegenerować z viewportem 412×732 (→ 1082×1922) |
| Zrzuty — tablet/Chromebook        | (opcjonalnie) min. 4, boki 1080–7680 px, 16:9 lub 9:16 — tylko jeśli chcesz osobną ekspozycję na dużych ekranach                                                                                                       | nie planowane; czy brak ich obniża widoczność na tabletach — **nieustalone**                                                                                                                                                                                                                                                          |
| Wideo promocyjne                  | opcjonalne                                                                                                                                                                                                             | brak                                                                                                                                                                                                                                                                                                                                  |
| Ikona launchera (w aplikacji)     | generuje Bubblewrap z `icon-512.png` i `maskable-512.png` (adaptacyjna + ekran startowy)                                                                                                                               | pliki są; **do sprawdzenia wzrokiem** po pierwszym buildzie na telefonie                                                                                                                                                                                                                                                              |

Zasady treści grafik (Play): nie sugerować dziecięcej grupy docelowej, jeśli aplikacja nie jest dla dzieci; bez haseł promocyjnych i CTA w krótkim opisie; zrzuty mają pokazywać realne ekrany aplikacji.
Google dostaje licencję na wykorzystanie zasobów sklepu promocyjnie (Umowa dystrybucji, pkt 6) — wyłącz „External marketing” w Store settings, jeśli nie chcesz promocji poza sklepem.

## 8. Działanie offline — tekst do sklepu, do testerów i do FAQ

Do sklepu: akapit „Działa bez internetu” z sekcji 2 (zgodny z ekranem „Offline i internet”).

Do instrukcji dla testerów zamkniętych (do wklejenia w mailu):

```
Dziękuję za pomoc w teście Education game. Zainstaluj aplikację z linku testowego i korzystaj z niej normalnie przez co najmniej 14 dni, nie wypisując się z testu (Google liczy ciągłość zapisu).
Co sprawdzić: (1) dodaj książkę z biblioteki i przeczytaj kilka stron; (2) stuknij słowo i zdanie, żeby zobaczyć znaczenie i tłumaczenie; (3) dodaj słowa do kolekcji i zagraj w kilka gier z zakładki „Utrwalanie”; (4) pobierz część książki, włącz tryb samolotowy i sprawdź, czy czytanie, gry i kolekcja działają; (5) wykonaj eksport kopii zapasowej w zakładce „Kolekcja”.
Uwagi wyślij na: marcin.chwalik@gmail.com albo w Sklepie Play (Opinie testowe).
```

## 9. Źródła (sprawdzone 03.12.2026)

- Dodawanie zasobów graficznych i krótki opis: `https://support.google.com/googleplay/android-developer/answer/9866151` (ikona, grafika funkcji, zrzuty, limit 80 znaków).
- Limity pól wizytówki (nazwa 30, krótki opis 80, pełny opis 4000), e-mail kontaktowy wymagany: `https://support.google.com/googleplay/android-developer/answer/9859152`.
- Metadane (nazwa ≤ 30 znaków, bez emoji, bez słów rankingowych): `https://support.google.com/googleplay/android-developer/answer/9898842`.
- Kategorie i tagi (maks. 5 tagów; opis kategorii Education): `https://support.google.com/googleplay/android-developer/answer/9859673`.
- Data safety (definicje „collect/share”, typy danych, IP, identyfikatory, formularz wymagany także bez zbierania danych): `https://support.google.com/googleplay/android-developer/answer/10787469`.
- Polityka danych użytkownika (polityka prywatności w sklepie i w aplikacji): `https://support.google.com/googleplay/android-developer/answer/10144311`.
- Grupa docelowa i Families Policy: `https://support.google.com/googleplay/android-developer/answer/9867159`.
- Klasyfikacja treści (kwestionariusz IARC): `https://support.google.com/googleplay/android-developer/answer/9859655`.
- Licencja Project Gutenberg: kopia „The Full Project Gutenberg License” w pliku książki, `https://gutenberg.pglaf.org/2/6/9/2699/2699-0.txt` (strona `gutenberg.org/license` była niedostępna — HTTP 503).
