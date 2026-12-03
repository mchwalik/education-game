# Klucz upload, sekrety GitHub i instalacja aplikacji na Androidzie (Mac, Terminal)

Dla kogo: Marcin, Mac **bez** Android Studio. Czas: ok. 15 minut. Wszystko kopiuj-wklej w aplikacji **Terminal**
(Finder → Programy → Narzędzia → Terminal). Każde polecenie wklejasz osobno i naciskasz Enter.

Co powstaje:

- **klucz upload** (plik `~/.eg-android/upload.keystore` + Twoje hasło) — podpisuje pliki aplikacji, które budujemy;
- **4 sekrety w GitHub** (repozytorium `mchwalik/education-game`) — z nich GitHub Actions podpisuje aplikację;
- potem jednym poleceniem: **APK** (instalacja od razu na telefonie) i **AAB** (dla Google Play, test wewnętrzny).

Zasady bezpieczeństwa (repozytorium jest **publiczne**):

- Hasło wymyślasz i wpisujesz **tylko Ty**, w Terminalu (wpisywanie jest niewidoczne — to normalne). Nie wysyłaj go
  Claude'owi ani nikomu innemu; nie zapisuj w plikach repozytorium.
- Plik klucza nigdy nie trafia do repozytorium ani do artefaktów GitHub — tylko do zaszyfrowanych sekretów
  (GitHub nie pokazuje ich treści nikomu, także Tobie).
- **Kopia zapasowa** klucza i hasła **poza repozytorium** — krok 6. Bez niej przy utracie Maca nie podpiszesz kolejnej
  wersji tym samym kluczem.

> Uwaga do pierwszego użycia: poniższy skrypt w nowej wersji (sam generuje klucz) jest w PR z gałęzi `aab-ready`.
> Dopóki PR nie jest scalony do `main`, w kroku 4 zamień w adresie `/main/` na `/aab-ready/`. Workflow buduje APK
> dopiero po scaleniu (przycisk „Run workflow” uruchamia wersję z `main`).

## Krok 1. Homebrew (instalator programów) — sprawdź, czy masz

```bash
brew --version
```

- Widzisz np. `Homebrew 4.x` → przejdź do kroku 2.
- Widzisz `command not found: brew` → zainstaluj Homebrew poleceniem ze strony <https://brew.sh> (skopiuj stamtąd
  jedną linię zaczynającą się od `/bin/bash -c "$(curl ...`). Instalator zapyta o **hasło do Maca** (to samo, którym
  logujesz się do komputera — nie jest to hasło klucza). Na końcu wypisze 2–3 polecenia „Next steps” (`echo ... >>
~/.zprofile` i `eval ...`) — wklej je, potem zamknij i otwórz Terminal.

## Krok 2. GitHub CLI i Java (keytool)

```bash
brew install gh
brew install --cask temurin@17
```

- `gh` — oficjalny program GitHub do wiersza poleceń; nim ustawimy sekrety i uruchomimy budowanie.
- `temurin@17` — darmowa Java 17 (ta sama wersja, której używa budowanie w GitHub). Zawiera `keytool`, program do
  tworzenia klucza. **macOS nie ma Javy w standardzie**: polecenie `keytool` istnieje, ale bez Javy wyświetla tylko
  „Unable to locate a Java Runtime”. Instalator poprosi o **hasło do Maca**.

Sprawdzenie (ma się wyświetlić `openjdk version "17...`):

```bash
java -version
```

## Krok 3. Zalogowanie do GitHub

```bash
gh auth login
```

Odpowiedzi w kolejnych pytaniach: **GitHub.com** → **HTTPS** → „Authenticate Git with your GitHub credentials?” **Y**
→ **Login with a web browser**. Terminal pokaże 8-znakowy kod; naciśnij Enter, w przeglądarce wklej kod i zatwierdź.
Sprawdzenie: `gh auth status` → „Logged in to github.com account mchwalik”.

## Krok 4. Pobranie skryptu

```bash
mkdir -p ~/.eg-android && chmod 700 ~/.eg-android
curl -fsSL https://raw.githubusercontent.com/mchwalik/education-game/main/apps/android/scripts/setup-android-secrets.sh -o ~/.eg-android/setup-android-secrets.sh
```

- Pierwsza linia tworzy ukryty folder `~/.eg-android` (w Twoim katalogu domowym), dostępny tylko dla Ciebie.
- Druga pobiera skrypt z repozytorium (nie trzeba klonować całego projektu). Możesz go przejrzeć:
  `less ~/.eg-android/setup-android-secrets.sh` (wyjście: `q`).

## Krok 5. Klucz + sekrety jednym poleceniem

```bash
bash ~/.eg-android/setup-android-secrets.sh --repo mchwalik/education-game
```

Co się dzieje po kolei:

1. Skrypt sprawdza, czy masz `gh` (zalogowany) i działającą Javę.
2. Nie ma jeszcze klucza → generuje go: `keytool` pyta **dwa razy o NOWE hasło** („Enter keystore password” i
   „Re-enter new password”). Wymyśl hasło: min. 6 znaków, najlepiej długie, **bez polskich znaków i cudzysłowów**.
   **Od razu zapisz je w menedżerze haseł.** Klucz: RSA 2048 bitów, ważny 30 lat (Google wymaga ważności po 2033 r.),
   alias `upload`.
3. Skrypt prosi o **to samo hasło trzeci raz** („Haslo magazynu kluczy”) — sprawdza nim, że klucz się otwiera.
4. Wypisuje **odcisk SHA-256 certyfikatu upload** (np. `AB:CD:...`, 32 pary). To nie jest sekret — zachowaj go,
   przyda się przy instalacji APK (sekcja „assetlinks”).
5. Ustawia w GitHub 4 sekrety: `ANDROID_UPLOAD_KEYSTORE_BASE64`, `ANDROID_UPLOAD_KEYSTORE_PASSWORD`,
   `ANDROID_UPLOAD_KEY_ALIAS`, `ANDROID_UPLOAD_KEY_PASSWORD` (wartości idą do `gh` przez wejście standardowe — nie
   pojawiają się na ekranie ani w historii poleceń).

Pomyłka w haśle w punkcie 3 → komunikat „Nie da sie otworzyc keystore” — uruchom krok 5 jeszcze raz (klucz już
istnieje, więc skrypt zapyta tylko o hasło). Ponowne uruchomienie przy ustawionych sekretach nic nie zmienia; podmiana
na nowe: dopisz `--rotate`.

## Krok 6. Kopia zapasowa (obowiązkowo, poza repozytorium)

```bash
open ~/.eg-android
```

Otworzy się okno Findera z plikiem `upload.keystore`. Skopiuj ten plik do **menedżera haseł** (np. jako załącznik
wpisu „Education game — klucz upload”, razem z hasłem i aliasem `upload`) albo na zaszyfrowany dysk/pendrive.
Nie wrzucaj go do repozytorium, maila ani czatu. Plik `setup-android-secrets.sh` z tego folderu możesz zostawić.

Utrata klucza upload nie oznacza utraty aplikacji w Google Play (Google trzyma swój klucz; w Play Console jest
procedura „Request upload key reset”), ale aplikację zainstalowaną z APK (sekcja niżej) trzeba by wtedy odinstalować.

## Krok 7. Sprawdzenie i zbudowanie aplikacji

```bash
gh secret list --repo mchwalik/education-game
```

Mają być 4 nazwy `ANDROID_UPLOAD_...` (same nazwy i daty — wartości GitHub nigdy nie pokazuje). Teraz budowanie:

```bash
gh workflow run android.yml --repo mchwalik/education-game -f version_name=1.0.0
gh run watch --repo mchwalik/education-game
```

Pierwsze polecenie uruchamia budowanie w GitHub Actions (ok. 5–8 minut), drugie pokazuje postęp (wybierz przebieg
strzałkami i Enter). Na końcu w podsumowaniu przebiegu (strona Actions w GitHub) zobaczysz ten sam odcisk SHA-256 co
w kroku 5. Pobranie plików na Maca (do folderu Pobrane) — najpierw numer przebiegu, potem pobranie:

```bash
gh run list --repo mchwalik/education-game --workflow android.yml --limit 1
cd ~/Downloads && gh run download <ID_Z_KOLUMNY_ID> --repo mchwalik/education-game
```

(`<ID_Z_KOLUMNY_ID>` zamień na długi numer z pierwszego polecenia, bez nawiasów; numer przebiegu jest potrzebny, bo
w repozytorium są też inne workflowy z artefaktami.)

Powstaną foldery `education-game-apk-N` (plik `eg-release.apk`) i `education-game-aab-N` (plik `eg-release.aab`);
`N` = numer wersji (`versionCode`, rośnie z każdym przebiegiem).

**Artefakty w publicznym repozytorium może pobrać każdy zalogowany użytkownik GitHub** (dokumentacja GitHub wymaga
tylko prawa odczytu repozytorium, a publiczne repo czyta każdy). Ryzyko jest niskie — APK to cienka powłoka
otwierająca publiczną stronę `eg-batches.eg-marcin.workers.dev`, a klucz w nim nie występuje (jest tylko publiczny
certyfikat) — ale obca osoba mogłaby zainstalować lub rozesłać plik podpisany Twoim kluczem. Dlatego workflow trzyma
APK 3 dni, a AAB 7 dni. Po pobraniu możesz od razu usunąć przebieg razem z plikami:

```bash
gh run delete <ID_Z_KOLUMNY_ID> --repo mchwalik/education-game
```

Pełna prywatność plików wymagałaby zmiany repozytorium na prywatne (Settings → General → Danger Zone → Change
visibility; uwaga: wtedy minuty GitHub Actions są limitowane w planie darmowym).

## Instalacja APK na telefonie (od razu, bez Sklepu Play)

1. Przenieś `eg-release.apk` na telefon, np. wrzuć plik z Maca na **Dysk Google** i na telefonie otwórz go w aplikacji
   Dysk (albo na telefonie zaloguj się do github.com → Actions → przebieg → Artifacts → pobierz ZIP i rozpakuj go w
   aplikacji **Pliki**).
2. Stuknij plik APK. Android zapyta o zgodę na **instalowanie nieznanych aplikacji** dla programu, z którego otwierasz
   plik (Dysk / Pliki / Chrome) → **Ustawienia** → włącz **Zezwalaj z tego źródła** → wróć → **Zainstaluj**.
3. Google Play Protect może pokazać ostrzeżenie o nieznanym deweloperze lub zaproponować skanowanie — wybierz
   „Więcej informacji” → „Zainstaluj mimo to” / zgódź się na skan (aplikacja nie ma żadnych uprawnień poza
   wewnętrznym, technicznym — sprawdzone w zbudowanym pliku).
4. Po instalacji możesz z powrotem wyłączyć „Zezwalaj z tego źródła” (Ustawienia → Aplikacje → Dostęp specjalny →
   Instalowanie nieznanych aplikacji).
5. Aktualizacja: zbuduj nowy przebieg (krok 7; `versionCode` rośnie sam) i zainstaluj nowy APK na starym — dane
   zostają, bo podpis jest ten sam.

Dopóki w `assetlinks.json` nie ma odcisku klucza upload, aplikacja otworzy się z paskiem adresu Chrome u góry —
działa, ale nie wygląda jak natywna. Zobacz „assetlinks” niżej.

## Google Play — test wewnętrzny (tylko Ty jako tester)

Aplikacja jest prywatna: Google Play służy wyłącznie jako **test wewnętrzny** (bez testu zamkniętego i produkcji).

1. Play Console → aplikacja → **Test and release → Testing → Internal testing**.
2. Zakładka **Testers** → **Create email list** (np. „Ja”) → wpisz **swój adres Gmail** (ten, na którym masz Sklep
   Play w telefonie) → zapisz i zaznacz tę listę.
3. **Create new release** → przy pierwszym wydaniu zostaw **Play App Signing z kluczem generowanym przez Google**
   (domyślne) → wgraj `eg-release.aab` → nazwa wydania np. `1.0.0 (N)` → **Next → Save and publish** (test wewnętrzny
   zwykle jest dostępny po kilku minutach).
4. W zakładce **Testers** skopiuj **link opt-in** („Copy link”, adres w stylu
   `https://play.google.com/apps/internaltest/...`), otwórz go **na telefonie** zalogowanym tym samym kontem Google →
   **Become a tester / Zostań testerem** → link do Sklepu Play → **Zainstaluj**.
5. Każda kolejna wersja: nowy przebieg (krok 7), wgranie AAB jako nowe wydanie w Internal testing — telefon
   zaktualizuje aplikację ze Sklepu.
6. Odcisk do `assetlinks.json`: Play Console → aplikacja → strona **Play app signing** (menu: Protected with Play /
   Test and release → App integrity → **App signing**) → sekcja **App signing key certificate** → skopiuj
   **SHA-256 certificate fingerprint**. Wklej go Claude'owi w czacie (jest publiczny) — wpisze go do
   `apps/play/src/.well-known/assetlinks.json` i przygotuje wdrożenie.

## Wybierz jedną drogę na stałe: APK albo Sklep Play

APK z GitHub jest podpisany **kluczem upload**, a wersję ze Sklepu Play Google podpisuje **swoim kluczem**
(Play App Signing). Android traktuje je jak tę samą aplikację (`pl.educationgame.app`) z **innym podpisem**, więc:

- nie da się zaktualizować jednej wersji drugą — Sklep/instalator odmówi; trzeba najpierw odinstalować;
- przy odinstalowaniu dane aplikacji mogą przepaść. Treść i postępy tej aplikacji przechowuje Chrome (dane strony
  `eg-batches.eg-marcin.workers.dev`), a Chrome po odinstalowaniu aplikacji może zaproponować ich usunięcie — przyjmij
  ostrożnie, że dane offline (pobrane książki, postęp) mogą zniknąć.

Zalecenie: jeśli chcesz mieć aplikację **od razu** i nie zależy Ci na Sklepie — zostań przy APK. Jeśli wolisz
automatyczne aktualizacje ze Sklepu — od początku instaluj przez test wewnętrzny i nie instaluj APK.

## assetlinks.json — żeby aplikacja działała bez paska adresu

Android sprawdza, czy strona `https://eg-batches.eg-marcin.workers.dev/.well-known/assetlinks.json` „zna” podpis
aplikacji. Plik może zawierać kilka odcisków naraz:

- **APK z GitHub** → odcisk **certyfikatu upload** (krok 5 albo podsumowanie przebiegu w Actions);
- **Sklep Play (test wewnętrzny)** → odcisk **App signing key** z Play Console (punkt 6 sekcji wyżej).

Wklej Claude'owi odpowiedni odcisk (lub oba) — to nie są sekrety. Po wdrożeniu Workera sprawdzenie:
`https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://eg-batches.eg-marcin.workers.dev&relation=delegate_permission/common.handle_all_urls`
— w odpowiedzi ma być `pl.educationgame.app` i Twój odcisk. Jeśli pasek adresu nie znika od razu, wyczyść dane
aplikacji lub zainstaluj ją ponownie (Android weryfikuje powiązanie przy instalacji).

## Co sprawdzono (03.12.2026, środowisko Claude, klucz testowy usunięty po teście)

- Pełny build z czystego klona: `generate.mjs` (Bubblewrap 1.28.1) → `./gradlew bundleRelease assembleRelease`
  → AAB ok. 1,0 MB i APK ok. 1,0 MB; `targetSdk 36`, `minSdk 24`, pakiet `pl.educationgame.app`.
- Scalony manifest: brak uprawnienia `com.google.android.gms.permission.AD_ID` (i żadnych innych poza technicznym
  `pl.educationgame.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`) — w Play deklarujesz „nie używa identyfikatora
  reklamowego”.
- Skrypt sekretów z atrapą `gh`: generacja klucza, sprawdzenie hasła, odrzucenie złego hasła, 4 sekrety przez stdin;
  base64 klucza → dekodowanie w workflow daje identyczny plik.
- Kroki podpisu z workflow uruchomione lokalnie: `jarsigner -verify` → „jar verified”, `apksigner verify` → schematy
  v2+v3, odcisk certyfikatu w APK = odcisk z keytool.
- Nie sprawdzone: przebieg w prawdziwym GitHub Actions, instalacja na telefonie, wgranie do Play.
