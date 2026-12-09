# Education game — decyzje i wymagania Marcina (eksport z notatek projektu, stan na 04.12.2026)

> Źródło: notatki projektu z claude.ai, przeniesione 09.12.2026 do repo bez zmian merytorycznych (tylko zdjęte znaczniki).
> Pełne dokumenty projektu (`claude/education-game-spec.md`, `-aplikacja.md`, `-przebiegi.md`, `-zasady.md`, `-makiety.md`,
> `-handoff-2026-12-04.md`, `-testy-2026-12-03.md`, `decyzje-30-11-wieczor.md`) leżą w projekcie claude.ai — jeśli zostaną
> dodane do repo, mają pierwszeństwo przed tym streszczeniem. Późniejsze wpisy korygują wcześniejsze (patrz „KOREKTA”).
> Od 09.12.2026 głównym kierunkiem jest strona https://eg-batches.eg-marcin.workers.dev (kod: `apps/play/` + `services/batches/`).

## Chronologia decyzji

- Marcin pracuje nad własnym projektem „Education game” — grą do nauki angielskiego opartą na książkach.
- 30.11.2026: koncepcja, etap projektowania. Praca trzynastu subagentów, sześć torów zamkniętych, wymagania v1.2 (88 wymagań), przed prototypem P0.
- Reguła (30.11, powtórzona 3 razy, z naciskiem): subagenci MUSZĄ działać RÓWNOLEGLE — nigdy pojedynczo jeden po drugim; rozplanować całą pracę z góry i wystartować wszystkie tory w jednym rzucie, a tory zależne od wyników innych uzupełniać deltą.
- Źródłem tekstu jest czysty Gutenberg #45 („Anne of Green Gables”); skan OCR odrzucony (błędy systematyczne).
- Ustalona kolejność: odsłuch próbek syntezy mowy → runda decyzji z otwartych luk → zaplecze importu (Gutenberg nie wysyła nagłówka CORS) → prototyp P0 na prawdziwym materiale.
- Subagenci nie mają narzędzia Projects — treść dokumentów trzeba kłaść na wspólnym dysku albo wklejać do polecenia; w środowisku wykonawczym są Playwright i Chrome.
- 30.11: do zakresu wchodzi biblioteka — wybór lektury, dodawanie nowej, pamięć miejsca zakończenia czytania, przeglądanie i usuwanie zapisanych słów (zdania wycofane 02.12). Marcin chce sam ocenić jakość modeli generowania mowy przed wyborem dostawcy.
- 02.12: usunąć całą funkcję zapisywania zdań (kolekcja pamięta tylko słówka); usunąć grę 1 (kawałki) i grę 2 (produkcja PL→EN); dodać krzyżówkę (4–6 krzyżujących się haseł, polskie znaczenia, wybór z 6–8 angielskich podpowiedzi) i dopasowanie par (4 PL + 4 EN); rozsypanka z krótszymi zdaniami; wszystkie gry z identycznym odliczaniem 3-2-1 z auto-przejściem.
- 02.12 (druga runda): wszystkie gry w jednym ekranie „Utrwalanie”, numeracja 1–6 (luka, rozsypanka, definicja, podstawienie, krzyżówka, pary); wszystkie ekrany w jednolitym układzie; z aplikacji usunąć wszystko, co służy diagnostyce — ma wyglądać jak gotowy produkt.
- 02.12: uwagi do makiet zgłasza głosowo z telefonu w artefakcie „Education game — makiety z uwagami”; oryginalnych makiet nie rusza.
- 02.12 13:28: makieta https://claude.ai/artifact/HjP88HYkQxcQGry3sLBJcy w wersji `1796214339-f212` jest ZAMROŻONYM mockupem — nie zmieniać; logika i wygląd z tej wersji mają się nie zmienić w kodzie. Kodowanie maksymalnie modułowo (mikrosekcje rozwijane przez osobnych agentów).
- 02.12: kod w repozytorium GitHub; aplikacja musi działać niezależnie od tego, czy Mac Marcina jest włączony — stąd mini baza w chmurze.
- 02.12: architektura — PWA + mini baza w chmurze (Cloudflare Worker + D1/R2), przygotowanie treści książek w GitHub Actions (Python + Claude API), audio Kokoro-82M w przeglądarce.
- Reguła (02.12): przy pracy wieloagentowej zawsze osobny agent „Chief of Staff”, który pilnuje pozostałych (żeby się nie zapętlały, nie czekały za długo) i dzieli pracę na możliwie dużą liczbę agentów.
- 02.12: wdrożenie (GitHub, Cloudflare, Anthropic) robi Claude sam w maksymalnym zakresie; Marcin robi tylko to, czego Claude nie może (konta, logowania, zgody, klucze). Konto Cloudflare założone; bez własnej domeny — adres workers.dev.
- 02.12: model do treści gier — Claude Sonnet 5.5; limit wydatków API 50 USD/mies.; aplikacja prywatna, więc bezpieczeństwo traktuje luźno; nie chce analiz kosztów/modeli ani pracy, o którą nie prosił — ma po prostu działać.
- 02.12: GitHub (repo, push, workflow) prowadzony w osobnym wątku, Cloudflare w głównym. Repo na Macu: ~/Projects/education-game; GitHub mchwalik/education-game (main); sekrety ustawia skrypt `docs/setup-secrets.sh`.
- 02.12 wieczór: wersja jako NOWY artefakt claude.ai (nie PWA), działający samodzielnie, bez łączenia na żywo z Workerem. (Od 09.12 zastąpione — patrz nagłówek.)
- 02.12 późny wieczór: rozstrzygnięto 9 decyzji (rozsypanka z puli zdań 5–8 wyrazów z rozdziałów, krzyżówka od 5 słów, prośby o lektury z wycofaniem, statusy kolekcji z harmonogramu powtórek, podstawienie tylko dla spotkanych słów, odsłuch w grach po odpowiedzi, znaczenie użytkownika wygrywa, numer lektury w rekordach, komunikat na końcu ostatniego rozdziału).
- 02.12 22:28: przygotowanie książki dzielone na osobne przebiegi per rozdział.
- 03.12: przebiegi za długie — zwykłe zapytania API (sync) zamiast wsadowych (szybkość ważniejsza niż 50% zniżki batch); test Haiku na rozdz. 1–2.
- 03.12: koszt ~1,5 USD/rozdział uznany za nieakceptowalny — szukać optymalizacji lub darmowego modelu; test „wariantu A” (LLM tylko tłumaczy + idiomy, reszta darmowym kodem) równolegle z modelem Bielik. Limit API podniesiony, ale wydawać ostrożnie („przepaliło się już $50, a nic konkretnego nie mamy”). Docelowo tańszy/darmowy model ma działać hostowany, nie na komputerze Marcina.
- 03.12: Bielik odrzucony jako „ślepa uliczka”. Podsumowanie testów: `claude/education-game-testy-2026-12-03.md`.
- 03.12 ok. 10:00: Sonnet w trybie lite; książki w batchach na żądanie zależnie od postępu czytelnika (na start batche 1–2, po skończeniu batcha k rusza k+2; krótki pierwszy batch); aplikacja SAMA wyzwala przetwarzanie, opóźnienie maks. 1–2 min; procent przetworzenia aktualizowany na bieżąco.
- 03.12 11:35: dzienny limit wydatków na przetwarzanie — 10 USD; nowe książki z Gutenberga (wyszukiwarka tytuł/autor + numer).
- 03.12 12:31: procent przetworzenia = gotowe batche / wszystkie batche.
- 03.12 13:25–13:30: przygotowywanie części „stanowczo za wolno” — agresywniej (zapas 3 części, start książki od części 1–3); limit dzienny 15 USD.
- 03.12: testuje z telefonu; uwagi głosowe przyciskiem 🎤 (kolekcja „uwagi”); oczekuje, że Claude je przerabia.
- 03.12 ok. 13:55: chce raportów zaawansowania od Chief of Staff na bieżąco; handoff: `claude/education-game-handoff-2026-12-03-wieczor.md`.
- 03.12 14:50: zlecił wersję na Google Play (decyzje: publiczna, katalog lektur, bez kont, maksimum offline). KOREKTA 03.12 21:12–21:15: aplikacja jest tylko dla niego, nie będzie publiczna ani dystrybuowana; chce ją instalować na Androidzie, z pobieraniem treści do pamięci telefonu, w pełni używalną offline. Zirytowany, że Claude nie przeczytał specyfikacji i powtarzał pytania, na które już odpowiadał.
- 03.12 ok. 15:30: wersja Play bez nazwy „Project Gutenberg” (zamiast niej „klasyka w domenie publicznej”); applicationId `pl.educationgame.app`.
- 03.12 21:20–21:25: Android przez podpisany plik APK; najpierw dopracować wersję pod https://eg-batches.eg-marcin.workers.dev; uwagi głosowe z informacją, z którego ekranu pochodzą.
- 04.12 08:32: rezygnuje na razie z Google Play; chce cofnąć projekt do ostatniej działającej wersji artefaktu sprzed prac nad Play.
- 04.12 08:40: stan Play zachowany na osobnej gałęzi; dalej praca na wersji przywróconej; obie linie zapisane w dokumentacji: `claude/education-game-handoff-2026-12-04.md`.
- 04.12 10:15: czytanie na głos ma działać zawsze, na różnych telefonach Android i iPhonie, przez przeglądarkę, bez zmiany ustawień; głos przeglądarki/claude.ai odrzucony — „tylko Kokoro” (wcześniej wygenerowane audio).
- 04.12 10:35–10:45: repo mchwalik/education-game upublicznione (szybsze, darmowe runnery dla audio Kokoro), także po informacji, że widoczne będą imię, nazwisko i gmail.
- Reguła (04.12 11:16): dla książek opracowanych aplikacja MUSI działać offline — także czytanie na głos.
- 04.12 11:27: ponowna ocena modeli głosu pod kątem szybkości przy zadowalającej jakości — wyłącznie modele darmowe.
- 04.12 11:34–11:35: jakość Kokoro „bardzo dobra”; zgoda na Kokoro w głównej aplikacji pod warunkiem szybkości i offline.
- 04.12 11:42–11:44: po zmianie lektury lub przeskoku do przodu pierwszy dźwięk najpóźniej po ok. 1 minucie (kilka–kilkanaście minut nieakceptowalne).
- 04.12 12:05: przeskok do fragmentu bez przetworzonego tekstu (~3 min do pierwszego dźwięku) nieakceptowalny — przyspieszyć przetwarzanie tekstu.
- 04.12 12:25: po ślepym odsłuchu jakość Kokoro, Phonon 31m i Kitten 2 nano „bardzo dobra”; kluczowa szybkość przetwarzania, potem rozmiar plików.
- 04.12 14:37–14:49: akceptuje jakość tylko w MP3 32 kb/s; ok. 120 MB na całą książkę OK przy pobieraniu po rozdziałach/częściach; szukanie mniejszego formatu (AAC) zatrzymane.

## Zasady współpracy (stałe)

- Dokumentacja projektu aktualizowana na bieżąco; nowe uwagi Marcina zapisywać jako wymagania.
- Nie powtarzać pytań, na które Marcin już odpowiedział — najpierw przeczytać dokumentację.
- Pytania zadawać pojedynczo, z wadami i zaletami opcji z punktu widzenia użytkownika.
- Commit i push tylko po akceptacji Marcina.
