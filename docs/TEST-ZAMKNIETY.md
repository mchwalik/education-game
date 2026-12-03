# Education game — test zamknięty i wniosek o dostęp do produkcji (Google Play)

Stan na **03.12.2026**. Aplikacja `pl.educationgame.app`, konto deweloperskie **osobiste** założone w 2026 r., grupa
docelowa **18+**. Każde wymaganie Google ma źródło (sekcja 10, strony pobrane curl-em 03.12.2026). Miejsca zależne od
przebiegu testu: **[DO UZUPEŁNIENIA]**. Materiały sklepu: `docs/PLAY-LISTING.md`; kontrakt aplikacji: `docs/PLAY.md`.

## 1. Wymagania Google — co dokładnie trzeba spełnić

| Wymaganie                                                                                                                                                                                                                      | Źródło |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| Dotyczy kont **osobistych założonych po 13.11.2023** — nasze konto (2026) się kwalifikuje. Do spełnienia wymagań wyłączone są strony **Production** i **Pre-registration**.                                                    | [A]    |
| Test **zamknięty** (nie wewnętrzny) z **co najmniej 12 testerami**, którzy są zapisani (_opted-in_) **nieprzerwanie przez co najmniej 14 dni**. Liczy się stan **w chwili składania wniosku** i 14 dni bezpośrednio przed nim. | [A]    |
| Tester, który zapisał się, testował krócej niż 14 dni i się wypisał — **nie liczy się**. Po wypisaniu i ponownym zapisie 14 dni liczy się od nowa (muszą być kolejne dni).                                                     | [A]    |
| Liczba wymaganych testerów została obniżona z 20 do **12** (komunikat Google, styczeń 2025).                                                                                                                                   | [F]    |
| Test zamknięty można uruchomić dopiero **po ukończeniu konfiguracji aplikacji** (App content, wizytówka itd.). Test wewnętrzny — przed konfiguracją, opcjonalny.                                                               | [A]    |
| Wniosek: **Panel (Dashboard) → „Apply for production”**; trzy części pytań (sekcja 7). Ocena zwykle **do 7 dni**, czasem dłużej; wynik e-mailem do właściciela konta.                                                          | [A]    |
| Google może kazać **kontynuować test**: m.in. gdy zapisanych testerów jest mniej niż 12 albo **zaangażowanie testerów było niewystarczające**.                                                                                 | [A]    |
| Google wprost zaleca: **poinformuj testerów, że muszą pozostać zapisani nieprzerwanie co najmniej 14 dni**.                                                                                                                    | [A]    |
| Po zatwierdzeniu dostępny jest Production i **Open testing** (test otwarty dopiero po uzyskaniu dostępu do produkcji).                                                                                                         | [A]    |

**Jak Google liczy aktywność.** Oficjalne kryterium liczbowe to wyłącznie **12 zapisanych testerów × 14 dni ciągłości**
[A]. Google **nie publikuje** progu aktywności (np. liczby uruchomień dziennie) — w pomocy jest tylko, że wniosek pyta o
zaangażowanie testerów (czy użyli wszystkich funkcji, czy zachowywali się jak przyszli użytkownicy) i że
„niewystarczające zaangażowanie” może skończyć się nakazem dalszego testu [A]. Wniosek praktyczny: testerzy mają
**zainstalować aplikację i faktycznie jej używać** przez cały okres, a my zbieramy dowody (opinie, zgłoszenia, zmiany w
kolejnych wersjach). Testerzy w Sklepie Play godzą się, że dane o użyciu aplikacji (urządzenie, użycie, zdarzenia) są
przekazywane deweloperowi [D].

**Pułapki techniczne (oficjalne):**

- Dołączenie do testu wymaga **konta Google** (lub Google Workspace) [B].
- Osoba zapisana na test **wewnętrzny** **nie jest uprawniona** do testu zamkniętego, nawet jeśli jest na liście — musi
  najpierw wypisać się z testu wewnętrznego [B]. Nie dodawaj tych samych osób do testu wewnętrznego.
- **Link opt-in pojawia się dopiero, gdy wydanie ma status „Published”** (nie „Draft” ani „Pending publication”); po
  pierwszej publikacji testu link może zacząć działać dopiero **po kilku godzinach** [B].
- Przy teście zamkniętym przez **Google Group** tester musi **najpierw dołączyć do grupy**, potem kliknąć opt-in [B].
- Przed testem otwartym/produkcją **aplikacji nie da się znaleźć wyszukiwarką Sklepu** — testerom trzeba wysłać link [B].
- Testerzy **nie mogą wystawiać publicznych recenzji** wersji testowych; mogą wysłać **prywatną opinię** w Sklepie Play,
  widoczną w Play Console: _Monitor and improve → Ratings and reviews → Testing feedback_ [A][B][C].
- Opinie z testu nie wpływają na publiczną ocenę aplikacji [B].

## 2. Harmonogram (dzień 0 = dzień, w którym 12. tester kliknął opt-in i zainstalował aplikację)

Licznik 14 dni biegnie **dla każdego testera osobno** od jego zapisu, a liczy się 12 osób spełniających warunek w chwili
wniosku [A]. Dlatego planujemy z zapasem: **cel 16–20 testerów** i wniosek najwcześniej w **dniu 15–16** liczonym od
zapisu ostatniej z „bazowych” dwunastu osób.

| Dzień            | Co robi Marcin                                                                                                                                                                                                                                                                  | Co robią testerzy                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| −7 … −3          | Lista kandydatów (cel 16–20, sekcja 3), zebrać **adresy Gmail używane w Sklepie Play** na telefonach z Androidem. Uzupełnić App content (`docs/PLAY-LISTING.md` §4–§6) — bez tego test zamknięty się nie uruchomi [A].                                                          | Odpowiadają, czy mają Androida i podają adres konta Google.             |
| −2               | Play Console → _Test and release → Testing → Closed testing → Manage track → Testers_: lista e-mail albo Google Group (sekcja 3), **kanał opinii** (e-mail/URL formularza — pokazuje się na stronie opt-in) [B]. Utworzyć wydanie z AAB z GitHub Actions i wysłać do przeglądu. | —                                                                       |
| −1 … 0           | Gdy wydanie ma status **Published**, skopiować **link opt-in** (pojawia się dopiero wtedy; może zadziałać po kilku godzinach) [B]. Sprawdzić link na własnym, drugim koncie Google. Wysłać wiadomości (sekcja 4).                                                               | Opt-in (link) → instalacja z Google Play → pierwsze uruchomienie.       |
| 0                | Arkusz kontrolny (sekcja 8): kto zapisany, kto zainstalował, data zapisu. Brakujących przypomnieć tego samego dnia.                                                                                                                                                             | Przejście checklisty „dzień 0” (sekcja 5).                              |
| 1–3              | Odpowiadać na pierwsze zgłoszenia; poprawki krytyczne → nowe wydanie w tym samym torze zamkniętym (testerzy dostaną aktualizację automatycznie) [B].                                                                                                                            | Codzienne krótkie użycie (5–10 min): czytanie + jedna gra.              |
| 4                | Przypomnienie nr 1 (krótka wiadomość + link do formularza). Sprawdzić _Testing feedback_ w Play Console [A].                                                                                                                                                                    | Test offline (tryb samolotowy) i kopia zapasowa.                        |
| 7                | Przypomnienie nr 2 + prośba o wypełnienie formularza (półmetek). Zanotować, co zmieniono (do pytań wniosku, sekcja 7).                                                                                                                                                          | Formularz uwag (sekcja 6) — wypełnienie nr 1.                           |
| 8–12             | Wydanie z poprawkami z opinii (warto mieć **co najmniej jedną aktualizację w trakcie testu** — pytanie wniosku „jakie zmiany po teście”) [A]. Kontrola liczby zapisanych testerów.                                                                                              | Aktualizacja aplikacji ze Sklepu, sprawdzenie poprawek.                 |
| 13               | Przypomnienie nr 3: „**nie odinstalowujcie i nie wypisujcie się** do odwołania”.                                                                                                                                                                                                | Formularz uwag — wypełnienie nr 2 (końcowe).                            |
| 14               | Ostatni dzień minimum dla „bazowej” dwunastki. Policzyć w arkuszu osoby z ≥ 14 pełnymi dniami ciągłego zapisu.                                                                                                                                                                  | Dalej normalne użycie.                                                  |
| 15–16            | Jeśli ≥ 12 osób spełnia warunek z zapasem: **Dashboard → Apply for production**, odpowiedzi z sekcji 7 [A]. Jeśli nie — czekać, aż dodatkowe osoby dobiją do 14 dni (nie składać „na styk”).                                                                                    | **Zostają w teście** do czasu decyzji Google (do ok. 7 dni lub dłużej). |
| 16+ (do decyzji) | Nie kończyć testu i nie zwalniać testerów przed decyzją — Google może zażądać kontynuacji testu [A]. Po akceptacji: wydanie produkcyjne (_Production_).                                                                                                                         | Po akceptacji mogą zostać testerami albo przejść na wersję publiczną.   |

## 3. Jak dodać testerów — lista e-mail czy Google Group

Oba sposoby są oficjalnie dostępne dla testu zamkniętego [B].

| Kryterium                      | **Lista e-mail** (Play Console)                                               | **Google Group** (groups.google.com)                                                                                                                   |
| ------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kto dodaje adresy              | Marcin, w Play Console                                                        | Marcin (zaproszenie) albo sam tester (jeśli grupa pozwala dołączyć)                                                                                    |
| Limity                         | do 200 list na konto, do 50 list na tor, **do 2000 testerów na listę** [B]    | bez limitu wielkości grupy [B]                                                                                                                         |
| Kroki testera                  | 1) link opt-in → „Become a tester”, 2) instalacja                             | 1) **dołączenie do grupy**, 2) link opt-in, 3) instalacja [B]                                                                                          |
| Zalety                         | Prościej dla testera (o jeden krok mniej); pełna kontrola nad listą           | Tester może dołączyć sam (np. z linku w wiadomości), bez podawania Marcinowi adresu; grupa przyda się jako wspólny kanał opinii (zalecenie Google) [A] |
| Wady                           | Trzeba zebrać dokładne adresy kont Google; literówka = tester nie widzi testu | Dodatkowy krok i dodatkowa strona dla testera                                                                                                          |
| **Rekomendacja dla 12–20 os.** | **Lista e-mail** (znajomi i rodzina — adresy łatwo zebrać)                    | gdy rekrutacja idzie przez grupy w mediach społecznościowych / nieznajomych                                                                            |

**Lista e-mail — kroki [B]:** Play Console → aplikacja → _Test and release → Testing → Closed testing_ → **Manage
track** → karta **Testers** → **Create email list** → nazwa listy (np. `EG testerzy 2026-12`) → adresy oddzielone
przecinkami albo **Upload CSV file** (jeden adres w wierszu, bez przecinków; plik **bez BOM**; wgranie CSV **nadpisuje**
wcześniej wpisane adresy) → _Save changes_ → _Create_. Następnie zaznaczyć listę w tabeli _Testers_, wpisać **feedback
URL lub e-mail** (pokaże się na stronie opt-in), **skopiować link do udostępniania** (_Copy link_) → _Save changes_.

**Google Group — kroki [B][E]:** groups.google.com → _Create group_ → nazwa (≤ 73 znaki), adres
`<nazwa>@googlegroups.com` (≤ 63 znaki przed domeną) → **Who can join group**: _Only invited users_ (zaproszenia od
Marcina) albo _Anyone can ask_ (prośby do zatwierdzenia) → **Who can view members**: tylko zarządzający (prywatność
testerów) → _Create group_ (odczekać kilka minut, zanim grupa zacznie działać) [E]. W Play Console: _Closed testing →
Manage track → Testers_ → **Google Groups** → wpisać adres grupy → feedback URL/e-mail → _Copy link_ → _Save changes_ [B].

**Kogo zaprosić (zalecenia Google [A]):** sieć prywatna i zawodowa (rodzina, znajomi, współpracownicy), osoby
reprezentujące przyszłych użytkowników — tu **dorośli uczący się angielskiego** (grupa docelowa 18+), różne telefony i
wersje Androida. Wymagania praktyczne: telefon z Androidem i Sklepem Play, konto Google, zgoda na 14+ dni.
Nie zapraszać osób niepełnoletnich (grupa docelowa 18+, `docs/PLAY-LISTING.md` §4).

## 4. Gotowe wiadomości do testerów (PL)

`[LINK-OPT-IN]` = link skopiowany z karty _Testers_ (działa dopiero, gdy wydanie ma status Published [B]).
`[LINK-GRUPY]` — tylko przy Google Group. `[LINK-FORMULARZA]` — formularz z sekcji 6. `[E-MAIL]` —
`marcin.chwalik@gmail.com` (kontakt ze sklepu, `docs/PLAY-LISTING.md` §1) albo inny.

### 4.1. Zaproszenie — krótkie (SMS / WhatsApp), przed zebraniem adresów

```
Cześć! Robię aplikację na Androida do nauki angielskiego z klasycznych książek (Education game). Żeby Google wpuścił ją do Sklepu Play, potrzebuję 12+ testerów na 14 dni. Pomożesz? Wystarczy telefon z Androidem i ~5 min dziennie. Jeśli tak, odpisz adresem Gmail, którego używasz w Sklepie Play.
```

### 4.2. Instrukcja instalacji — krótka (SMS / WhatsApp), po dodaniu do testu

Wariant **lista e-mail**:

```
Dzięki! Jesteś na liście testerów Education game.
1) Na telefonie otwórz: [LINK-OPT-IN]
2) Zaloguj się kontem [adres testera], stuknij „Zostań testerem” / „Become a tester”.
3) Stuknij link do Sklepu Play na tej stronie i zainstaluj.
WAŻNE: nie wypisuj się i nie odinstalowuj przez min. 14 dni (Google liczy ciągłość). Uwagi: [LINK-FORMULARZA]
```

Wariant **Google Group** (krok 0 na początku):

```
Dzięki! 0) Najpierw dołącz do grupy testerów: [LINK-GRUPY] (tym samym kontem Google co w Sklepie Play). Potem:
1) otwórz [LINK-OPT-IN], 2) „Zostań testerem”, 3) zainstaluj ze Sklepu Play.
WAŻNE: zostań w teście min. 14 dni, bez odinstalowywania. Uwagi: [LINK-FORMULARZA]
```

### 4.3. E-mail — dłuższy (instrukcja + co sprawdzić)

```
Temat: Test aplikacji Education game — instrukcja (14 dni)

Cześć [IMIĘ],

dziękuję, że pomożesz w teście Education game — aplikacji do nauki angielskiego przez czytanie klasycznych książek z domeny publicznej (tłumaczenia słów i zdań, kolekcja słówek, 6 gier, działa także offline). Aplikacja jest bezpłatna, bez reklam i bez zakładania konta.

Dlaczego to ważne: Google wpuszcza aplikację nowego dewelopera do Sklepu Play dopiero po teście zamkniętym, w którym co najmniej 12 osób jest zapisanych NIEPRZERWANIE przez co najmniej 14 dni. Jeśli ktoś się wypisze albo odinstaluje aplikację wcześniej, nie jest liczony, a licznik zaczyna się od nowa.

Instalacja (ok. 3 minuty, na telefonie z Androidem):
[tylko przy Google Group: 0. Dołącz do grupy testerów: [LINK-GRUPY]]
1. Otwórz na telefonie link: [LINK-OPT-IN]
2. Upewnij się, że jesteś zalogowany(-a) kontem Google [adres testera] — tym samym, którego używasz w Sklepie Play.
3. Stuknij „Zostań testerem” („Become a tester”).
4. Stuknij link do Sklepu Play na tej stronie i zainstaluj aplikację. W wyszukiwarce Sklepu jej nie znajdziesz — tylko przez link.
Jeśli link pokazuje błąd, odczekaj kilka godzin i spróbuj ponownie albo napisz do mnie.

Co proszę zrobić:
- Dzień 1: przejdź „pierwsze kroki” z listy poniżej.
- Przez 14 dni: używaj aplikacji normalnie, najlepiej codziennie choć 5 minut (rozdział czytania + jedna gra).
- Około 7. i 13. dnia: wypełnij krótki formularz: [LINK-FORMULARZA] (ok. 5 min).
- NIE odinstalowuj aplikacji i NIE wypisuj się z testu, dopóki nie napiszę, że test się skończył (to może być ok. 3 tygodnie, bo Google rozpatruje wniosek do tygodnia).

Pierwsze kroki (lista kontrolna):
1. Biblioteka: dodaj lekturę z listy „Sprawdzone lektury do dodania” albo znajdź tytuł w wyszukiwarce.
2. Czytanie: przeczytaj kilka stron; stuknij słowo (znaczenie) i zdanie (tłumaczenie pod wierszem); posłuchaj wiersza przyciskiem 🔊.
3. Kolekcja: dodaj kilka słów i zdań; spróbuj sortowania i filtra lektur.
4. Utrwalanie: zagraj w kilka gier (Luka, Rozsypanka, Definicja, Podstawienie, Krzyżówka, Pary).
5. Offline: w Bibliotece stuknij „Pobierz całą książkę do czytania offline”, włącz tryb samolotowy i sprawdź czytanie, gry i kolekcję.
6. Kopia zapasowa: w Kolekcji zrób eksport kopii zapasowej (plik). Uwaga: odinstalowanie aplikacji usuwa postępy — dlatego proszę, nie odinstalowuj jej w trakcie testu.

Uwagi i błędy: formularz [LINK-FORMULARZA], e-mail [E-MAIL] albo w Sklepie Play: Profil → Zarządzaj aplikacjami i urządzeniem → Beta → Education game → „Prywatna opinia dla dewelopera”. Zrzut ekranu bardzo pomaga.

Prywatność: aplikacja nie ma kont ani reklam, postępy są zapisane tylko w telefonie. Jako tester Sklepu Play przekazujesz Google/deweloperowi podstawowe dane techniczne o działaniu aplikacji (model urządzenia, użycie, błędy). Polityka prywatności: [URL-POLITYKI]

Dziękuję!
Marcin
```

### 4.4. Przypomnienia (SMS / WhatsApp)

```
[Dzień 4] Hej, jak idzie z Education game? Jeśli masz chwilę: sprawdź czytanie w trybie samolotowym (najpierw „Pobierz całą książkę” w Bibliotece). Uwagi: [LINK-FORMULARZA]. Dzięki!
```

```
[Dzień 7] Półmetek testu Education game 🙂 Proszę o 5 min na formularz: [LINK-FORMULARZA]. I przypominam: nie odinstalowuj i nie wypisuj się z testu.
```

```
[Dzień 13] Ostatnia prośba: końcowy formularz [LINK-FORMULARZA]. Aplikację zostaw zainstalowaną do mojej wiadomości „koniec testu” — Google jeszcze sprawdza wniosek. Wielkie dzięki!
```

```
[Ktoś się wypisał / odinstalował] Hej, widzę, że Education game zniknęło z testu — czy coś nie działało? Jeśli możesz, zapisz się ponownie: [LINK-OPT-IN] (licznik 14 dni zaczyna się wtedy od nowa).
```

```
[Koniec testu] Google zatwierdził Education game — dziękuję! Możesz zostać testerem (dostajesz wersje wcześniej) albo wypisać się w Sklepie Play: Profil → Zarządzaj aplikacjami i urządzeniem → Beta → Education game → „Opuść”.
```

Ścieżki w Sklepie Play (prywatna opinia, opuszczenie programu) — wg pomocy Google Play [D][G]; nazwy pozycji menu mogą się
różnić w zależności od wersji Sklepu i języka telefonu.

## 5. Checklista testera (ekrany z `apps/play/src/screens`)

Zakres zgodny z działającymi ekranami: `biblioteka.html`, `czytanie.html`, `utrwalanie.html`, `kolekcja.html`,
`info.html` („Offline i internet”) oraz warstwą Play `play-adapter.js` (pobieranie książek, kopia zapasowa).

| #   | Ekran                     | Co sprawdzić                                                                                                                                                                                    | Oczekiwany wynik                                                        |
| --- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1   | Start                     | Instalacja z linku, pierwsze uruchomienie, czas ładowania; brak paska adresu przeglądarki                                                                                                       | Aplikacja otwiera się na pełnym ekranie w < kilka s                     |
| 2   | Biblioteka                | Lista „Sprawdzone lektury do dodania”, dodanie lektury, wyszukiwarka (tytuł/autor), zamówienie nowego tytułu (limit dzienny — komunikat po przekroczeniu)                                       | Lektura pojawia się w bibliotece; komunikat limitu jest zrozumiały      |
| 3   | Biblioteka → offline      | „Pobierz całą książkę do czytania offline”, postęp pobierania, „Usuń z telefonu”                                                                                                                | Pobieranie kończy się; usunięcie zostawia miejsce czytania i słowa      |
| 4   | Czytanie                  | Przewijanie części i stron, stuknięcie słowa (znaczenie), stuknięcie zdania (tłumaczenie pod wierszem), 🔊 odsłuch słowa/zdania/kwestii, dialogi z półpauzą, zapamiętanie miejsca po zamknięciu | Tłumaczenia sensowne; po ponownym otwarciu wraca do tego samego miejsca |
| 5   | Kolekcja                  | Dodawanie słów, par i fraz z czytania; sortowanie; filtr lektur; odsłuch hasła i zdania                                                                                                         | Wpisy widoczne, filtr działa                                            |
| 6   | Utrwalanie                | Każda z 6 gier: **Luka, Rozsypanka, Definicja, Podstawienie, Krzyżówka, Pary**; odsłuch po odpowiedzi                                                                                           | Gry się uruchamiają, ocena odpowiedzi jest poprawna                     |
| 7   | Kolekcja → kopia zapasowa | Eksport kopii zapasowej (plik JSON), import tego pliku                                                                                                                                          | Po imporcie kolekcja i postępy są takie same                            |
| 8   | Offline i internet (info) | Tabela „Tryb samolotowy / Tylko przy połączeniu”, „Miejsce w telefonie”, lista pobranych książek, link do polityki prywatności                                                                  | Informacje zgodne z tym, co działa                                      |
| 9   | Tryb samolotowy           | Po pobraniu książki: czytanie, tłumaczenia, gry, kolekcja, wskaźnik „Offline” w nagłówku                                                                                                        | Wszystko z listy działa bez sieci                                       |
| 10  | Odsłuch offline           | Odsłuch bez sieci; gdy brak głosu angielskiego — komunikat z instrukcją (Ustawienia → Zamiana tekstu na mowę)                                                                                   | Głos działa albo jest jasna instrukcja                                  |
| 11  | Ogólne                    | Obrót ekranu, przycisk „Wstecz”, duża czcionka systemowa, tryb ciemny telefonu, słabe łącze                                                                                                     | Brak zawieszeń, ucinania tekstu, wyrzucania z aplikacji                 |
| 12  | Aktualizacja (dzień 8–12) | Aktualizacja ze Sklepu do nowej wersji testowej                                                                                                                                                 | Dane (kolekcja, postępy, pobrane książki) zostają                       |

## 6. Formularz uwag — szablon pytań (np. Google Forms)

Tytuł: **„Education game — uwagi z testu”**. Opis: _Ok. 5 minut. Odpowiedzi trafiają tylko do autora aplikacji._
Nie zbierać danych ponad potrzebę (bez nazwiska; imię/pseudonim tylko do kontaktu zwrotnego).

| #   | Pytanie                                                        | Typ odpowiedzi                                                                                                                        | Wymagane |
| --- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 1   | Imię lub pseudonim (żebym wiedział, komu odpisać)              | krótka odpowiedź                                                                                                                      | nie      |
| 2   | Który to formularz?                                            | jednokrotny wybór: półmetek (ok. 7. dzień) / końcowy (ok. 13. dzień) / zgłoszenie błędu                                               | tak      |
| 3   | Telefon i wersja Androida (np. Samsung A54, Android 15)        | krótka odpowiedź                                                                                                                      | tak      |
| 4   | Jak często używałeś(-aś) aplikacji?                            | jednokrotny wybór: codziennie / kilka razy w tygodniu / raz w tygodniu / rzadziej                                                     | tak      |
| 5   | Z których części korzystałeś(-aś)?                             | wielokrotny wybór: Biblioteka, wyszukiwarka/zamówienie tytułu, Czytanie, Kolekcja, Utrwalanie (gry), Offline, Kopia zapasowa, Odsłuch | tak      |
| 6   | W które gry grałeś(-aś)?                                       | wielokrotny wybór: Luka, Rozsypanka, Definicja, Podstawienie, Krzyżówka, Pary, żadna                                                  | tak      |
| 7   | Czy aplikacja się zawiesiła, zamknęła sama albo pokazała błąd? | tak / nie + akapit „co robiłeś(-aś) tuż przed”                                                                                        | tak      |
| 8   | Czy tryb samolotowy działał zgodnie z opisem?                  | tak / częściowo / nie sprawdzałem(-am) + akapit                                                                                       | nie      |
| 9   | Jakość tłumaczeń i objaśnień                                   | skala 1–5 + akapit (przykłady błędów)                                                                                                 | tak      |
| 10  | Co było niezrozumiałe lub trudne do znalezienia?               | akapit                                                                                                                                | nie      |
| 11  | Czego najbardziej brakuje?                                     | akapit                                                                                                                                | nie      |
| 12  | Czy korzystał(a)byś z aplikacji po teście?                     | skala 1–5                                                                                                                             | tak      |
| 13  | Poziom angielskiego (samoocena)                                | jednokrotny wybór: A1–A2 / B1 / B2 / C1–C2                                                                                            | nie      |
| 14  | Zrzut ekranu problemu                                          | przesłanie pliku (wymaga logowania Google u testera) **albo** prośba o wysłanie na [E-MAIL]                                           | nie      |
| 15  | Zgoda na kontakt zwrotny w sprawie zgłoszenia                  | tak / nie                                                                                                                             | nie      |

URL formularza (albo e-mail) wpisać w Play Console jako **feedback URL** na karcie _Testers_ — pokazuje się na stronie
opt-in [B]. Odpowiedzi + _Testing feedback_ z Play Console [A] + wiadomości prywatne = materiał do podsumowania w
sekcji 7 (Google wymaga podsumowania opinii we wniosku) [A].

## 7. Wniosek o dostęp do produkcji — pytania i szkic odpowiedzi

Struktura wniosku wg pomocy Google [A]: trzy części, każdą zatwierdzić przyciskiem **Next** (opuszczenie strony bez
Next/Apply = utrata odpowiedzi). Odpowiedzi części 2 nie są publiczne i nie wpływają na widoczność aplikacji [A].
Dokładne brzmienie pól i listy opcji widać w konsoli („Wyświetl podgląd pytań”) — Google w pomocy podaje tylko zakres
pytań, **nie publikuje list opcji** [A]. Odpowiedzi po angielsku (konsola w EN) lub po polsku — jak interfejs konsoli.

### Część 1 — „About your closed test”

| Pytanie (wg [A])                                                                                  | Szkic odpowiedzi                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Jak łatwo było zrekrutować testerów (wybór z listy)                                               | **[DO UZUPEŁNIENIA]** — wybrać zgodnie z przebiegiem (opcje widoczne w konsoli).                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Zaangażowanie: czy testerzy użyli **wszystkich dostępnych funkcji**                               | „Testers were asked to follow a checklist covering every feature: library and search, ordering a new title, reading with word/sentence translation and text-to-speech, the word collection (sort, filter), all six practice games (Gap fill, Word order, Definition, Substitution, Crossword, Pairs), offline mode in airplane mode and backup export/import. Feedback forms show that **[DO UZUPEŁNIENIA: X z N]** testers used all main sections; **[DO UZUPEŁNIENIA: która funkcja najrzadziej]**.” |
| Czy użycie przez testerów odpowiadało oczekiwanemu zachowaniu użytkowników produkcyjnych; różnice | „Expected production use: adults learning English read for 5–15 minutes a day and practise with games. During the test **[DO UZUPEŁNIENIA: odsetek]** testers used the app daily or several times a week. Differences: **[DO UZUPEŁNIENIA, np. testerzy częściej sprawdzali tryb offline niż przeciętny użytkownik, bo był w checkliście; mniej korzystali z zamawiania nowych tytułów z powodu dziennego limitu]**.”                                                                                  |
| Podsumowanie opinii i **jak je zbierano**                                                         | „Feedback was collected through a Google Form (mid-test and final), Google Play private testing feedback, e-mail and direct messages. Main points: **[DO UZUPEŁNIENIA: 3–5 najczęstszych uwag]**. Bugs reported: **[DO UZUPEŁNIENIA: liczba, najważniejsze]**.”                                                                                                                                                                                                                                        |

### Część 2 — „About your app/game”

| Pytanie (wg [A])                                     | Szkic odpowiedzi (fakty z `docs/PLAY-LISTING.md` i `docs/PLAY.md`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Grupa docelowa (jak najbardziej szczegółowo)         | „Adults (18+) in Poland who are learning English (roughly A2–C1) and want to improve by reading real literature rather than textbook dialogues. The interface is in Polish; the books are in English. Typical users: people commuting or travelling who read on the phone, often offline.”                                                                                                                                                                                                                                                                                                                               |
| Wartość dla użytkownika (app — value proposition)    | „The app turns public-domain classic books into an English course: users read a book part by part, tap any word to see its meaning and any sentence to see a Polish translation, listen with the phone's text-to-speech, collect words and phrases, and practise them in six games built from the books they actually read. It works offline (downloaded parts, translations, games, collection, progress), has no accounts, no ads and no analytics, and keeps user data only on the device with export/import backup. Translations and exercises are prepared with AI help and labelled as such in the store listing.” |
| Szacowana liczba instalacji w pierwszym roku (wybór) | **[DO UZUPEŁNIENIA]** — wybrać realistycznie z listy w konsoli. Wskazówka: dzienny budżet globalny nowych tytułów to `PUBLIC_MAX_NEW_TITLES_PER_DAY=10` (`docs/PLAY.md`), a aplikacja jest bez promocji płatnej — przy braku danych wybierać najniższy sensowny przedział.                                                                                                                                                                                                                                                                                                                                               |

### Część 3 — „About your production readiness”

| Pytanie (wg [A])                                        | Szkic odpowiedzi                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Jakie zmiany wprowadzono na podstawie testu zamkniętego | „We released **[DO UZUPEŁNIENIA: liczba]** updates during the closed test (versions **[DO UZUPEŁNIENIA: versionCode/versionName]**). Changes: **[DO UZUPEŁNIENIA: lista konkretnych poprawek, np. ‘fixed X on Android Y’, ‘clearer message when no English TTS voice is installed’, ‘translation fixes in book Z’]**.” — opisywać tylko zmiany, które naprawdę weszły (historia commitów / wydań w Play Console).                                                                                                                                                 |
| Jak ustalono, że aplikacja jest gotowa do produkcji     | „Criteria: (1) no open crash or blocker reports from testers and no crashes in Play Console vitals for the last **[DO UZUPEŁNIENIA]** days; (2) every feature in the tester checklist confirmed working on **[DO UZUPEŁNIENIA: liczba]** different devices / Android versions; (3) offline mode verified in airplane mode; (4) automated tests pass (Vitest for the server, Playwright for the web app incl. offline mode); (5) pre-launch report **[DO UZUPEŁNIENIA: wynik]**; (6) store listing, privacy policy, Data safety and content rating match the app.” |

Przed wysłaniem — warunki Google [A][H]: aplikacja zgodna z zasadami programu (treść, funkcje, brak monetyzacji),
grupa docelowa i klasyfikacja treści zgodne z wizytówką (18+), **stabilna, bez awarii, niedziałających funkcji i
brakujących ekranów** (polityka „Broken functionality” — m.in. aplikacje, które się nie instalują, nie ładują lub nie
reagują), **nie** może mieć „ograniczonej funkcjonalności” (polityka „Limited functionality and content”) [H]. Dane
logowania dla recenzentów — **nie dotyczy** (brak kont, `docs/PLAY-LISTING.md` §6).

## 8. Arkusz kontrolny testerów (do prowadzenia przez Marcina)

| Tester | Adres konta Google | Kanał (SMS/WA/e-mail) | Zaproszony | Opt-in (data) | Zainstalował | Dzień 14 (data) | Formularz 1 | Formularz 2 | Uwagi |
| ------ | ------------------ | --------------------- | ---------- | ------------- | ------------ | --------------- | ----------- | ----------- | ----- |
| 1      |                    |                       |            |               |              |                 |             |             |       |

Daty opt-in potwierdzać u testerów (Play Console pokazuje liczbę zapisanych w torze; dokładnej daty zapisu per osoba
oficjalna pomoc nie opisuje — dlatego arkusz). „Dzień 14” = data opt-in + 14 dni; wniosek dopiero, gdy co najmniej 12
wierszy ma tę datę za sobą i nikt z nich się nie wypisał [A].

## 9. Ryzyka i jak im zapobiegać

| Ryzyko                                                                             | Skutek                                                                                                                                               | Zapobieganie                                                                                                                                        |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tester **wypisze się** z testu (lub zmieni konto) przed 14. dniem                  | Nie liczy się; ponowny zapis = 14 dni od nowa [A] → spadek poniżej 12, przesunięcie wniosku                                                          | 16–20 testerów zamiast 12; wyraźne „nie wypisuj się” w każdej wiadomości [A]; arkusz (sekcja 8); przypomnienia dni 4/7/13                           |
| Tester **odinstaluje** aplikację, ale się nie wypisze                              | Oficjalnie kryterium to zapis (opt-in) [A]; brak użycia może jednak zostać oceniony jako „niewystarczające zaangażowanie” → nakaz dalszego testu [A] | Prosić o zostawienie aplikacji i codzienne 5 min; informacja, że odinstalowanie usuwa postępy (`info.html`)                                         |
| Za mało zaangażowania (testerzy zapisani, ale nie używają)                         | Google może zażądać kontynuacji testu [A]                                                                                                            | Checklista + 2 formularze + co najmniej jedna aktualizacja w trakcie testu; zbierać opinie w Play Console [A]                                       |
| Złożenie wniosku „na styk” (dokładnie 12 osób, dokładnie 14 dni)                   | Jedna rezygnacja w dniu wniosku = niespełniony warunek [A]                                                                                           | Wniosek w dniu 15–16 i przy ≥ 14 osobach z pełnymi 14 dniami                                                                                        |
| Tester w teście **wewnętrznym** tej aplikacji                                      | Nie jest uprawniony do testu zamkniętego [B]                                                                                                         | Nie dodawać testerów zamkniętych do toru wewnętrznego; w razie potrzeby wypisać ich z wewnętrznego                                                  |
| Zły adres (konto Google inne niż w Sklepie Play) / literówka na liście             | Tester nie widzi testu                                                                                                                               | Prosić o adres „z Profilu w Sklepie Play”; po dodaniu potwierdzić, że link działa                                                                   |
| Link opt-in nie działa (wydanie nieopublikowane, świeża publikacja)                | Tester się zniechęca                                                                                                                                 | Wysyłać link dopiero przy statusie **Published**; odczekać kilka godzin po pierwszej publikacji; przetestować samemu [B]                            |
| Google Group: tester kliknął opt-in, nie będąc członkiem grupy                     | Nie może się zapisać [B]                                                                                                                             | W wiadomości krok 0 „dołącz do grupy”; albo lista e-mail                                                                                            |
| iPhone / brak Sklepu Play u kandydata                                              | Nie może testować                                                                                                                                    | W zaproszeniu wymagany Android ze Sklepem Play                                                                                                      |
| Konfiguracja aplikacji niekompletna                                                | Testu zamkniętego nie da się uruchomić [A]                                                                                                           | Najpierw App content (`docs/PLAY-LISTING.md` §4–§6)                                                                                                 |
| Awarie, niedziałające funkcje, przekroczenie dziennych limitów API w trakcie testu | Ryzyko odrzucenia za „Broken functionality” [H]; złe opinie                                                                                          | Monitorować Worker i budżety (`docs/PLAY.md`: limity `/p/v1`); limit nowych tytułów pokazuje zrozumiały komunikat; poprawki w torze zamkniętym      |
| Aplikacja oceniona jako „ograniczona funkcjonalność” (opakowanie strony WWW — TWA) | Odrzucenie wg polityki „Limited functionality and content” [H]                                                                                       | We wniosku opisywać funkcje aplikacyjne (offline, gry, kolekcja, odsłuch), nie „stronę w aplikacji”; to ocena ryzyka, nie stwierdzenie Google o TWA |
| Treści dla dorosłych w otwartym katalogu książek                                   | Niezgodność z grupą docelową / klasyfikacją                                                                                                          | Tylko dorośli testerzy (18+); deklaracje jak w `docs/PLAY-LISTING.md` §4                                                                            |
| Długi czas oceny wniosku                                                           | Zwykle ≤ 7 dni, czasem dłużej [A] — testerzy mogą zrezygnować w międzyczasie                                                                         | Prosić o pozostanie w teście do wiadomości „koniec testu”                                                                                           |

## 10. Źródła (pobrane curl-em 03.12.2026)

- [A] App testing requirements for new personal developer accounts — Play Console Help:
  `https://support.google.com/googleplay/android-developer/answer/14151465` (konta po 13.11.2023; 12 testerów × 14 dni
  ciągle; FAQ o ciągłości; trzy części wniosku; ocena ≤ 7 dni; kontynuacja testu; zalecenia rekrutacji; Testing feedback).
- [B] Set up an open, closed, or internal test — Play Console Help:
  `https://support.google.com/googleplay/android-developer/answer/9845334` (konto Google; lista e-mail vs Google Groups,
  limity list; feedback URL; link opt-in tylko przy statusie Published, do kilku godzin; Google Group — najpierw
  dołączenie; test wewnętrzny wyklucza zamknięty; brak publicznych recenzji).
- [C] Testing feedback (Ratings and reviews) — Play Console Help:
  `https://support.google.com/googleplay/android-developer/answer/9844492`.
- [D] Try new Android apps before their official release — Google Play Help (prywatna opinia, dane przekazywane
  deweloperowi): `https://support.google.com/googleplay/answer/7003180`.
- [E] Create a group & choose group settings — Google Groups Help: `https://support.google.com/groups/answer/2464926`.
- [F] Play Monthly, styczeń 2025 — „We've reduced the required number of testers from 20 to 12”:
  `https://developer.android.com/newsletter/play-monthly/2025/content/january`.
- [G] Leave an app's beta program — Google Play Help: `https://support.google.com/googleplay/answer/15654751`.
- [H] Functionality, Content, and User Experience (Limited functionality, Broken functionality) — Play Console Help:
  `https://support.google.com/googleplay/android-developer/answer/9898783`.

Nieoficjalne (tylko kontekst, nie podstawa wymagań): poradnik webtoapp.design o pytaniach wniosku
(`https://webtoapp.design/blog/apply-for-production-access`) podaje m.in. pytanie „How many installs do you expect to have
in your first year?” z przedziałem „0–10K”; brzmienie i listy opcji sprawdzić w konsoli („Wyświetl podgląd pytań”).
