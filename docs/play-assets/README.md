# Materiały graficzne do Google Play (stan 03.12.2026)

Wszystkie zrzuty pochodzą z prawdziwej aplikacji `apps/play` (build z `dist/`) z atrapą API z testów (`apps/play/tests/fixtures.mjs`, dane testowe „Anne of Green Gables” i „Pride and Prejudice”); brak danych osobowych i frazy „Project Gutenberg”. Wymagania: `docs/PLAY-LISTING.md`, sekcja 7.

| Plik                                    | Wymiary     | Tryb                           | Do czego                                                                                                                                      |
| --------------------------------------- | ----------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `icon-512.png`                          | 512 × 512   | PNG RGBA, 8 KB (limit 1024 KB) | Ikona aplikacji w Play Console (kopia `apps/play/src/icons/icon-512.png`)                                                                     |
| `feature-graphic-1024x500.png`          | 1024 × 500  | PNG RGB, bez alfy              | Grafika funkcji (feature graphic): nazwa, hasło „Czytaj klasykę po angielsku. Ucz się słów w grach. Także offline.”, fragment ekranu Czytanie |
| `screenshots/01-biblioteka.png`         | 1082 × 2402 | PNG RGB                        | Zrzut telefonu 1: Biblioteka z dwiema lekturami                                                                                               |
| `screenshots/02-czytanie.png`           | 1082 × 2402 | PNG RGB                        | Zrzut 2: Czytanie, dialog, otwarta chmurka słowa „threw” z „Dodaj do kolekcji”                                                                |
| `screenshots/03-gra-luka.png`           | 1082 × 2402 | PNG RGB                        | Zrzut 3: Utrwalanie, gra Luka (poprawna odpowiedź)                                                                                            |
| `screenshots/04-gra-krzyzowka.png`      | 1082 × 2402 | PNG RGB                        | Zrzut 4: Utrwalanie, Krzyżówka z kolekcji                                                                                                     |
| `screenshots/05-gra-pary.png`           | 1082 × 2402 | PNG RGB                        | Zrzut 5: Utrwalanie, Pary (polskie i angielskie słowa)                                                                                        |
| `screenshots/06-kolekcja.png`           | 1082 × 2402 | PNG RGB                        | Zrzut 6: Kolekcja z wyszukiwarką, sortowaniem i filtrami                                                                                      |
| `screenshots/07-kolekcja-kopia.png`     | 1082 × 2402 | PNG RGB                        | Zrzut 7: Kolekcja, sekcja kopii zapasowej i informacji (opcjonalny)                                                                           |
| `screenshots/08-offline-i-internet.png` | 1082 × 2402 | PNG RGB                        | Zrzut 8: ekran „Offline i internet”                                                                                                           |
| `make-screenshots.mjs`                  | —           | —                              | Skrypt Playwright (viewport 412 × 915, skala 2,625) generujący zrzuty                                                                         |
| `make-assets.py`                        | —           | —                              | Grafika funkcji, kopia ikony i kontrola wymiarów/alfy (Pillow)                                                                                |

Zrzuty mają 1082 × 2402 px (viewport 412 × 915 × 2,625), czyli proporcję ≈ 2,22 (ok. 9:20) — **nie 9:16**. Mieszczą się w aktualnych limitach Play (2–8 sztuk, PNG 24-bit bez alfy, ≤ 8 MB, boki 320–3840 px, dłuższy bok ≤ 2,3× krótszego; stan strony pomocy 03.12.2026), ale nie w dawnej regule 2:1 ani w zalecanym 9:16. Jeśli Play Console je odrzuci albo potrzebne będzie 9:16, przegenerować z viewportem 412 × 732 (→ 1082 × 1922). Do sklepu: 01–06 i 08 (7 sztuk); `07-kolekcja-kopia.png` pominąć (wadliwy).

Odtworzenie:

```
EG_SKIP_CATALOG=1 npm run build -w apps/play
(cd apps/play && node tests/serve.mjs &)       # port 4180
node docs/play-assets/make-screenshots.mjs
python3 docs/play-assets/make-assets.py
```
