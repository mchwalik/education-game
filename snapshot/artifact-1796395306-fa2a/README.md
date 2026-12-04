# Wersja stabilna 04.12.2026 („bardzo dobrze działa” — Marcin, 16:49)

Ta gałąź (`stable-2026-12-04`, tag `stable-2026-12-04`) jest zamrożona. NIE zmieniać, nie robić force-push. Nowe zmiany idą na `main`.

## Co tu jest
- Kod repozytorium = `main` w commicie **29a1323** (pipeline, Worker, workflowy).
- `snapshot/artifact-1796395306-fa2a/` = pliki kodu opublikowane w głównym artefakcie „Education game”
  (slug 350bfd7a-ff2a-493c-9b44-fcc24877d647, https://claude.ai/artifact/7YviJtXwcv8nYVNqjqNePG),
  **wersja 1796395306-fa2a** (opublikowana 04.12.2026 15:41 CET), skróty sha256 zgodne z `list_files`.
  Dane (`data/`, `screens/katalog.json`) pominięte — nie zmieniały się dziś.
  Deklaracja możliwości: `artifact-kokoro/declaration.json` + narzędzia `book_audio_meta`, `book_audio`.

## Stan funkcji
- Czytanie na głos: Phonon 31m (głos Easton), MP3 32 kb/s @ 24 kHz, pauza między zdaniami wstawiana przez aplikację (`gap_s`).
- „Czytaj dalej”: Biblioteka przygotowuje audio w miejscu czytelnika każdej książki (40 zdań do IndexedDB), Worker pilnuje audio wszystkich książek (cron 5 min).
- Nowa książka: pierwszy dźwięk ok. 54 s od dodania (pomiar: książka 55).
- Okno słówka: filtr fraz `phrase-filter@1` (tylko utrwalone wyrażenia w minimalnej formie).
- Zdania bez liter (np. „* * * *”) = klip ciszy.

## Jak wrócić do tej wersji
- Aplikacja: opublikować pliki z tego katalogu do artefaktu (publish_files, ścieżki jak w katalogu) albo przywrócić wersję 1796395306-fa2a z historii artefaktu.
- Worker / pipeline: wdrożyć z commita 29a1323 (Workers Builds buduje z `main` — przywrócenie = revert na main do 29a1323).
