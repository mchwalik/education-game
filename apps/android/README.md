# Education game — aplikacja na Android (Google Play)

Opakowanie PWA z `apps/play` w **Trusted Web Activity (TWA)** — pełnoekranowe, bez paska adresu, z fallbackiem do Custom Tabs.
Całą treść i logikę dostarcza Worker `eg-batches` (ten sam origin); aplikacja z Play jest cienką powłoką. Szczegóły architektury: `docs/PLAY.md`.

Stan na **03.12.2026**: projekt generuje się i buduje się do podpisanego AAB (sprawdzone lokalnie, patrz „Co zweryfikowano”). Brakuje rzeczy,
które może zrobić tylko Marcin (konto Play, klucz upload, sekrety) oraz hosta wdrożonego Workera.

## Co jest w katalogu

| Plik                                  | Rola                                                                                                                                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `twa-manifest.json`                   | Konfiguracja Bubblewrap (źródło prawdy): `pl.educationgame.app`, nazwa „Education game”, kolory z aplikacji, `fallbackType: customtabs`, host `eg-batches.eg-marcin.workers.dev`                     |
| `bubblewrap-version.txt`              | Przypięta wersja CLI Bubblewrap (obecnie `1.28.1`) — czyta ją skrypt i workflow                                                                                                                      |
| `scripts/generate.mjs`                | Generuje projekt Gradle bez pytań (`bubblewrap update`); host i wersję podajesz parametrami; ikony i manifest PWA bierze z `apps/play/src`                                                           |
| `scripts/setup-android-secrets.sh`    | Ustawia 4 sekrety podpisu w GitHub (wartości tylko przez stdin, nic nie wypisuje)                                                                                                                    |
| `../../.github/workflows/android.yml` | Ręczny build podpisanego AAB w GitHub Actions                                                                                                                                                        |
| `dist/project/`                       | Wynik generacji (**poza gitem, prettierem i eslintem** — katalog `dist/` jest już ignorowany) — host jest znany dopiero po wdrożeniu Workera, a Bubblewrap i tak nadpisuje ten katalog przy `update` |

Kolory: `themeColor` `#2f5d50` (pasek stanu, jak `theme_color` w `manifest.webmanifest` i `--accent` w aplikacji), `backgroundColor` `#f6f4ef`
(ekran startowy i tło aplikacji — kremowe, tak jak w PWA; zielone tło ekranu startowego odbiegałoby od `background_color` manifestu).

## Wymagania i źródła (sprawdzone 03.12.2026)

| Kwestia                              | Ustalenie                                                                                                                                                                                                                                                                                      | Źródło                                                                                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Bubblewrap — wersja                  | `@bubblewrap/cli` i `@bubblewrap/core` **1.28.1** (opublikowane 2026-12-01); wymaga Node ≥ 18, JDK 17                                                                                                                                                                                          | `https://registry.npmjs.org/@bubblewrap/cli/latest`; `https://github.com/GoogleChromeLabs/bubblewrap/blob/main/packages/cli/README.md` |
| Szablon projektu (Bubblewrap 1.28.1) | `compileSdk 36`, **`targetSdk 36`**, Android Gradle Plugin 8.9.1, Gradle 8.11.1, `androidbrowserhelper 2.8.0`, `minSdk` domyślnie/minimalnie 24                                                                                                                                                | pakiet npm `@bubblewrap/core@1.28.1` (`template_project/…`), README CLI (`minSdkVersion`)                                              |
| Wymagany `targetSdk` w Play          | Od **31.08.2026**: nowe aplikacje i aktualizacje muszą celować w **Android 16 (API 36)** lub wyżej (wyjątki: Wear OS/Automotive 35, TV/XR 34). Szablon Bubblewrap już daje 36 — nic nie trzeba podbijać                                                                                        | `https://developer.android.com/google/play/requirements/target-sdk`                                                                    |
| Format wydania                       | Android App Bundle (AAB); Play App Signing: Google trzyma klucz podpisujący, Ty podpisujesz wgrywane AAB kluczem **upload**. Klucz własny: RSA ≥ 2048, ważny po **22.10.2033**, zalecane ≥ 25 lat                                                                                              | `https://support.google.com/googleplay/android-developer/answer/9842756`; `https://developer.android.com/studio/publish/app-signing`   |
| Opłata za konto                      | **25 USD jednorazowo**; karty Mastercard/Visa/American Express (nie przedpłacone); Google może wymagać dokumentu tożsamości i karty na to samo nazwisko, a opłata nie jest zwracana przy odrzuceniu; trzeba mieć ≥ 18 lat                                                                      | `https://support.google.com/googleplay/android-developer/answer/6112435`                                                               |
| Weryfikacja tożsamości               | Konto osobiste: nazwa dewelopera, imię i nazwisko, adres, kontaktowy e-mail i telefon (weryfikowane kodem jednorazowym), adres e-mail dewelopera pokazywany w sklepie, status „trader”. Prawne imię i nazwisko, kraj i e-mail dewelopera są widoczne w Google Play                             | `https://support.google.com/googleplay/android-developer/answer/13628312`, `…/answer/10841920`                                         |
| Weryfikacja urządzenia               | Nowe konta osobiste: potwierdzenie dostępu do **fizycznego telefonu z Androidem 10+ (bez roota)** w aplikacji Play Console na telefon (zadanie „Verify that you have access to an Android mobile device”, ok. minuty)                                                                          | `https://support.google.com/googleplay/android-developer/answer/14316361`                                                              |
| Test zamknięty (konto osobiste)      | Dotyczy kont osobistych założonych **po 13.11.2023**: zamknięty test z **min. 12 testerami, zapisanymi nieprzerwanie przez min. 14 dni**; dopiero potem „Apply for production” (3 części formularza). Do tego czasu Produkcja jest wyłączona                                                   | `https://support.google.com/googleplay/android-developer/answer/14151465`                                                              |
| Konto organizacji                    | Wymaga numeru D-U-N-S (bezpłatny w Dun & Bradstreet). Wymóg 12 testerów jest w dokumentacji opisany dla kont **osobistych**; czy konto organizacji go omija, strona nie mówi wprost — nie zakładaj. Konto organizacji jest obowiązkowe m.in. dla apek finansowych/zdrowotnych (tu nie dotyczy) | `https://support.google.com/googleplay/android-developer/answer/13634885`                                                              |
| Deklaracja „trader” (UE)             | Każde aktywne konto musi złożyć deklarację trader / non-trader (EOG i UK) **do 1.02.2027**; Google nie rozstrzyga za Ciebie, w razie wątpliwości doradza prawnika                                                                                                                              | `https://support.google.com/googleplay/android-developer/answer/17594752`                                                              |
| Free → paid                          | Aplikacji raz oferowanej za darmo **nie da się zmienić na płatną** (trzeba nowej aplikacji z nowym pakietem); nazwa pakietu jest trwała                                                                                                                                                        | `https://support.google.com/googleplay/android-developer/answer/6334373`, `…/answer/9859152`                                           |
| Uruchamianie workflow                | `workflow_dispatch` działa tylko, gdy plik workflow jest na **domyślnej gałęzi** (przycisk „Run workflow” też); dopiero po pierwszym uruchomieniu można wskazywać inne gałęzie                                                                                                                 | `https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows`                                     |

## Kroki — kto co robi

Legenda: **[Marcin]** — wymaga Twojej tożsamości, karty, telefonu lub haseł; **[Claude]** — robię w repozytorium/na prośbę.

### 0. Decyzje przed pierwszym uploadem [Marcin]

1. **`applicationId`**: `pl.educationgame.app` czy inny? Po publikacji nie do zmiany. Jeśli zmieniasz — powiedz, poprawię `twa-manifest.json`, `assetlinks.json` i listing.
2. **Aplikacja bezpłatna na zawsze** (zgodnie z decyzją z 03.12.2026) — pamiętaj, że Play nie pozwala później przełączyć jej na płatną.
3. **Host**: adres Workera `eg-batches` po wdrożeniu (np. `eg-batches.eg-marcin.workers.dev` albo własna domena). Domena stała = łatwiej (zmiana hosta = nowy build i nowy `assetlinks.json`).

### 1. Konto Google Play Developer [Marcin]

1. Wejdź na `https://play.google.com/console/signup`, zaloguj kontem Google, które ma być właścicielem (nie zmienisz go później łatwo).
2. Akceptuj Umowę dystrybucji, wybierz typ konta: **osobiste** (hobby/prywatny projekt) albo **organizacji** (D-U-N-S). Zalecenie robocze: osobiste — ale wtedy obowiązuje test zamknięty (krok 11).
3. Zapłać **25 USD** (karta Visa/Mastercard na to samo nazwisko co dokument).
4. Zweryfikuj tożsamość (dokument tożsamości, adres, telefon, e-mail — kodami jednorazowymi) i **urządzenie**: zainstaluj aplikację **Play Console** na fizycznym telefonie z Androidem 10+, zaloguj tym samym kontem, „Verify”.
5. Złóż deklarację **trader / non-trader** (Manage account → Account details → About you); termin 1.02.2027. Aplikacja jest darmowa, bez reklam — ale to Twoja ocena prawna, nie moja.
6. Przygotuj adres e-mail kontaktowy do sklepu i do polityki prywatności (w `apps/play/src/privacy.html` stoi jeszcze `marcin.chwalik@gmail.com`).

### 2. Utworzenie aplikacji w Play Console [Marcin]

Create app → nazwa „Education game”, język domyślny polski, **App** (nie Game), **Free**, e-mail kontaktowy, deklaracje. Nazwa pakietu pojawia się dopiero przy pierwszym wgraniu AAB (musi pasować do `applicationId`).

### 3. Klucz upload na Macu [Marcin]

**Najprościej: `docs/ANDROID-KLUCZ.md`** — kroki 3 i 4 jednym skryptem (sam generuje klucz, jeśli go nie ma), plus
instalacja APK na telefonie i test wewnętrzny. Poniżej wersja ręczna.

Klucz upload podpisuje pliki, które wgrywasz; klucz, którym Google podpisuje aplikację u użytkowników, trzyma Google (Play App Signing).

```bash
brew install --cask temurin@17        # jeśli nie masz keytool (JDK)
mkdir -p ~/.eg-android && chmod 700 ~/.eg-android
keytool -genkeypair -v -storetype PKCS12 \
  -keystore ~/.eg-android/upload.keystore -alias upload \
  -keyalg RSA -keysize 2048 -validity 10950 \
  -dname "CN=Education game, C=PL"
```

- keytool zapyta o hasło (ukryte). Dla PKCS12 hasło klucza = hasło magazynu — wpisz jedno, **proste, bez cudzysłowów i znaków specjalnych powłoki**, i zapisz je w menedżerze haseł.
- `-validity 10950` = 30 lat (wymóg Play: ważność po 22.10.2033).
- **Zrób kopię** `~/.eg-android/upload.keystore` (menedżer haseł / szyfrowany dysk). Nigdy nie commituj (`.gitignore` blokuje `*.keystore`, `*.jks`). Utrata klucza upload = procedura „Request an upload key reset” w Play Console (Play App Signing), a nie utrata aplikacji.
- Nie wysyłaj mi pliku ani hasła — Claude ich nie widzi i nie potrzebuje.

### 4. Sekrety w GitHub [Marcin]

```bash
gh auth login                                  # jeśli jeszcze nie
bash apps/android/scripts/setup-android-secrets.sh
```

Skrypt (wzorowany na `docs/setup-secrets.sh`) pyta o hasło (ukryte), sprawdza, że keystore się otwiera i ma alias `upload`, i ustawia przez stdin:
`ANDROID_UPLOAD_KEYSTORE_BASE64`, `ANDROID_UPLOAD_KEYSTORE_PASSWORD`, `ANDROID_UPLOAD_KEY_ALIAS`, `ANDROID_UPLOAD_KEY_PASSWORD`.
Wypisuje tylko odcisk SHA-256 certyfikatu upload (jest publiczny; przyda się do porównania). Opcje: `--keystore`, `--alias`, `--repo`, `--rotate`, `--dry-run`. Weryfikacja: `gh secret list`.

Opcjonalnie zmienna repozytorium z hostem (żeby nie wpisywać go przy każdym buildzie):
`gh variable set EG_ANDROID_HOST --body "eg-batches.eg-marcin.workers.dev"`.

### 5. Wdrożenie Workera i workflow na `main` [Marcin — zgoda; Claude — przygotowanie]

- Workflow `android.yml` musi być na domyślnej gałęzi (`main`), żeby dało się go uruchomić (patrz tabela). **Merge do `main` = automatyczny deploy Workera** (`docs/PLAY.md`) — to Twoja decyzja i zgoda; do tego czasu nic się nie dzieje.
- Po wdrożeniu sprawdź w przeglądarce: `https://<host>/`, `https://<host>/manifest.webmanifest`, `https://<host>/privacy.html`.

### 6. Build podpisanego AAB [Marcin uruchamia; Claude może pomóc z diagnozą]

```bash
gh workflow run android.yml -f host=eg-batches.eg-marcin.workers.dev -f version_name=1.0.0
gh run watch                                   # postęp
gh run download <ID_PRZEBIEGU> -n education-game-aab-<versionCode>   # plik eg-release.aab
```

Albo w GitHub: Actions → android → Run workflow. `version_code` puste = numer przebiegu (rośnie sam); przy każdym wgraniu do Play musi być **większy niż poprzedni**.
W podsumowaniu przebiegu zobaczysz odcisk SHA-256 certyfikatu **upload**. Pliki są w artefaktach: AAB 7 dni, APK (instalacja bez Sklepu) 3 dni — repozytorium jest publiczne, więc artefakty
może pobrać każdy zalogowany użytkownik GitHub; klucz nie opuszcza runnera (usuwany na końcu).

Co robi workflow: JDK 17 (Temurin), Android SDK z runnera (platforma 36), `bubblewrap update` → `./gradlew bundleRelease assembleRelease` → `jarsigner` (AAB) i `zipalign` + `apksigner` (APK, v2+v3) kluczem upload (hasła przez zmienne środowiskowe, nie w argumentach) → artefakty.

### 7. Pierwsze wgranie i Play App Signing [Marcin]

1. Play Console → aplikacja → **Test and release → Testing → Internal testing → Create new release** (test wewnętrzny: do 100 testerów, bez wymogu dni; dobry na pierwszy sprawdzian na własnym telefonie).
2. Przy pierwszym wydaniu zostaw **Play App Signing z kluczem wygenerowanym przez Google** (domyślnie) i wgraj `eg-release.aab`.
3. Dodaj siebie jako testera (lista e-maili), zainstaluj z linku testowego na telefonie.

### 8. Odcisk SHA-256 → `assetlinks.json` [Marcin kopiuje, Claude wpisuje]

Bez tego aplikacja otworzy się z paskiem adresu Chrome (Android zweryfikuje powiązanie aplikacja ↔ strona przez Digital Asset Links w obie strony).

1. Play Console → aplikacja → strona **Play app signing** (w obecnym menu: **Protected with Play → Play Store protection → Manage Play app signing**; wcześniej: Test and release → App integrity) → sekcja **App signing key certificate** → skopiuj **SHA-256** (32 pary hex rozdzielone `:`).
2. Wklej mi odcisk w czacie (jest publiczny — to nie sekret). Wpiszę go w `apps/play/src/.well-known/assetlinks.json` (`package_name` = `applicationId`) i przygotuję zmianę do wdrożenia.
3. Po wdrożeniu sprawdź: `https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://<host>&relation=delegate_permission/common.handle_all_urls` — w odpowiedzi ma być Twój pakiet i odcisk.
4. Opcjonalnie dopisz drugi odcisk — certyfikatu **upload** (z podsumowania przebiegu), jeśli chcesz instalować build podpisany kluczem upload bez Play (sideload). Produkcja używa klucza z Play App Signing.

Źródła: `https://developer.chrome.com/docs/android/trusted-web-activity/integration-guide` (Digital Asset Links, plik pod `/.well-known/assetlinks.json` w korzeniu domeny), `apps/play/README-assetlinks.md`.

### 9. Wizytówka sklepu i deklaracje [Claude przygotowuje, Marcin wkleja]

Wszystko jest w `docs/PLAY-LISTING.md`: nazwa, opisy, kategoria (Education), grupa docelowa, klasyfikacja treści, odpowiedzi „Data safety”, lista grafik z wymiarami. Marcin klika w Play Console (Grow users → Store presence → Main store listing; Policy and programs → App content). Wymagany jest też adres polityki prywatności: `https://<host>/privacy.html`.

### 10. Grafiki [Claude]

Gotowe w `docs/play-assets/` (opis: `docs/play-assets/README.md`, wymagania: `docs/PLAY-LISTING.md`, sekcja „Grafiki”): ikona `icon-512.png` (512×512, kopia `apps/play/src/icons/icon-512.png`), grafika funkcji `feature-graphic-1024x500.png` (1024×500, bez alfy) i 8 zrzutów telefonu `screenshots/*.png` (1082×2402, proporcja ≈ 2,22 — w limicie Play 2,3×, ale nie 9:16). Do sklepu: zrzuty 01–06 i 08; `07-kolekcja-kopia.png` pominąć (wadliwy).

### 11. Test zamknięty: 12 testerów × 14 dni (konto osobiste) [Marcin rekrutuje, Claude pomaga w przygotowaniu]

1. Test and release → Testing → **Closed testing → Create track** → wgraj ten sam (lub nowszy) AAB, dodaj listę e-maili testerów.
2. Testerzy muszą kliknąć link „Become a tester” i **pozostać zapisani nieprzerwanie przez min. 14 dni**; w dniu składania wniosku musi ich być **co najmniej 12**. Zalecenie (moje, nie z dokumentacji): zbierz 15–20, bo część odpadnie.
3. Poproś testerów o realne użycie (czytanie, gry, kolekcja, tryb samolotowy) i o uwagi — we wniosku opiszesz zaangażowanie i podsumujesz feedback.
4. Po spełnieniu warunków: **Dashboard → Apply for production**, 3 sekcje: o teście zamkniętym (łatwość rekrutacji, użycie funkcji, podsumowanie feedbacku), o aplikacji (grupa docelowa, wartość, szacowana liczba instalacji w 1. roku), o gotowości produkcyjnej (zmiany po teście, skąd wiesz, że jest gotowa). Szkice odpowiedzi przygotuję po teście.
5. Czas rozpatrzenia wniosku przez Google: **nieustalone** (dokumentacja go nie podaje).

### 12. Produkcja i aktualizacje [Marcin]

Production → Create new release → ten AAB (lub nowszy) → rollout. Każda aktualizacja: nowy build workflow z **większym** `version_code` i wgranie. Zmiany treści, ekranów i API **nie wymagają** nowej wersji z Play — to ta sama strona z Workera; nowy AAB jest potrzebny tylko przy zmianie konfiguracji TWA (host, kolory, ikony, nazwa) lub podniesieniu `targetSdk`/Bubblewrap.

## Budowanie lokalnie (opcjonalnie, Mac)

```bash
node apps/android/scripts/generate.mjs --host eg-batches.eg-marcin.workers.dev   # → apps/android/dist/project
cd apps/android/dist/project
export ANDROID_HOME=$HOME/Library/Android/sdk      # JDK 17 w JAVA_HOME
./gradlew bundleRelease                             # → app/build/outputs/bundle/release/app-release.aab
```

Podpis: tak jak w workflow (`jarsigner … -storepass:env … -signedjar`). Nie używam `bubblewrap build`, bo wymaga katalogu `tools`/`bin` w SDK i wkłada hasła w argumenty procesu.

## Co zweryfikowano (03.12.2026, środowisko Claude)

- `generate.mjs` → `bubblewrap update` (CLI 1.28.1) generuje projekt bez interakcji; ikony i manifest PWA brane z repo przez chwilowy serwer na 127.0.0.1 (nie trzeba mieć wdrożonego hosta); wersje `--version-code/--version-name` trafiają do `build.gradle`.
- Pełny build: `./gradlew bundleRelease` (JDK 21 — środowisko nie miało 17; workflow używa 17) z Android SDK platforma 36 → `app-release.aab` (ok. 1 MB), `targetSdk` 36, `applicationId` `pl.educationgame.app`; podpis `jarsigner` z kluczem **testowym** (jarsigner -verify: „jar verified”); odcisk SHA-256 certyfikatu odczytany `keytool`-em. Klucza testowego nie ma w repo.
- Skrypt sekretów sprawdzony z atrapą `gh` (wartości wyłącznie na stdin, argumenty bez wartości).
- `actionlint` (1.7.12) i parser YAML: bez uwag; `eslint` i `prettier --check` na `apps/android` i workflow: czysto.
- **Nie sprawdzone:** uruchomienie na prawdziwym GitHub Actions, wgranie do Play, otwarcie TWA bez paska adresu (wymaga hosta i `assetlinks.json`), `bubblewrap validate` (wymaga działającego hosta).

## Otwarte kwestie

1. Host Workera: `eg-batches.eg-marcin.workers.dev` (wdrożony; zapisany w `twa-manifest.json`, domyślnie w workflow i w README).
2. `applicationId` do potwierdzenia przez Marcina przed pierwszym uploadem.
3. Czy `dist/project/` ma być w repo: Bubblewrap ostrzega, że nadpisuje ten katalog, a host jest w nim „wypalony” — dlatego jest generowany (workflow, skrypt) i ignorowany. Po ustaleniu stałego hosta można go zacommitować, jeśli wolisz.
4. Test zamknięty: konto osobiste vs organizacji (D-U-N-S) — decyzja Marcina; patrz tabela.
5. `workflow_dispatch` wymaga pliku na `main` — czyli merge (i deploy Workera) przed pierwszym buildem AAB.
