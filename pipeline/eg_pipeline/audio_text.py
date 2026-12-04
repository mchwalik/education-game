"""Tekst wejściowy szybkiego startu audio (audio-from-en, 04.12.2026): zdania okna od miejsca czytelnika BEZ czekania na
tłumaczenie.

Przeskok czytelnika do batcha bez tekstu: book.yml (job `build`) zapisuje zaraz po segmentacji i anotacji plik częściowy
books/<num>/batches/NNN.partial.json z samym angielskim (`partial.en_only = true`; te same sentence_id, text i tokeny co
później w pełnym NNN.json), a potem nadpisuje go oknem z tłumaczeniem. Job szybkiego startu audio (audio.yml `quick`,
wywołany z book.yml równolegle z `build`) przygotowuje środowisko, ładuje model i CZEKA tutaj na pierwszy z plików:
  1. books/<num>/batches/NNN.json (pełny batch już gotowy),
  2. books/<num>/batches/NNN.partial.json zawierający `from_sid` (wersja EN albo z tłumaczeniem — synteza potrzebuje tylko
     angielskiego tekstu i tokenów).
Tor K (04.12.2026): job może też liczyć tekst okna sam (eg_pipeline.quick_text, plik lokalny `local`) — wtedy wygrywa pierwszy
gotowy: plik lokalny albo gałąź.
Zwracany dokument ma format pliku batcha (chapters[].sentences[] z sentence_id, text, tokens) — `build_batch` z `window`
i `validate_meta` działają na nim bez zmian (okno = ciągły fragment batcha od `from_sid`).

CLI (lokalnie / diagnostyka):
    python3 -m eg_pipeline.audio_text --book 16 --batch 6 --from-sid g16:c06:s0103 --wait 240 --out out/text/006.json
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Callable

from .batches import batch_filename, batch_partial_filename

POLL_S = 1.0  # odstęp zapytań do Contents API (limit GITHUB_TOKEN: 1000 zapytań/h na repozytorium — 240 s ≈ 290 zapytań)
FULL_EVERY = 5  # pełny NNN.json sprawdzany co 5. próbę


def _sids(doc: dict) -> list[str]:
    return [s.get("sentence_id") for ch in doc.get("chapters") or [] for s in ch.get("sentences") or []]


def usable(doc: dict | None, from_sid: str) -> bool:
    """Dokument batcha/okna nadaje się do syntezy okna: zawiera `from_sid`, a jego zdania mają tekst i tokeny."""
    if not isinstance(doc, dict) or from_sid not in _sids(doc):
        return False
    return all(isinstance(s.get("text"), str) and s.get("text") and isinstance(s.get("tokens"), list)
               for ch in doc.get("chapters") or [] for s in ch.get("sentences") or [])


LOCAL_POLL_S = 0.2  # tekst lokalny (quick_text, plik w tym samym jobie) sprawdzany częściej niż gałąź


def _read_local(local: Path, from_sid: str):
    """Tekst okna policzony w tym jobie (quick_text local): (dokument | None, powód porażki | None)."""
    failed = local.with_name(local.name + ".failed")
    if failed.exists():
        return None, failed.read_text(encoding="utf-8", errors="replace")[:300] or "błąd"
    if not local.exists():
        return None, None
    try:
        doc = json.loads(local.read_text(encoding="utf-8"))
    except ValueError:
        return None, "uszkodzony plik"
    return (doc, None) if usable(doc, from_sid) else (None, "okno bez from_sid albo bez tokenów")


def wait_for_text(br, book: int | str, n: int, from_sid: str, wait_s: float, poll_s: float = POLL_S,
                  now: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep,
                  log=None, local: Path | None = None, full_only: bool = False) -> tuple[dict | None, str, float]:
    """Czeka (najwyżej `wait_s`) na tekst okna. Zwraca (dokument, źródło, czas oczekiwania w s); źródło: local | full |
    partial | en | timeout. `local` (tor K): plik tekstu okna liczonego w tym samym jobie (quick_text local) — sprawdzany co
    LOCAL_POLL_S; jego porażka (`<plik>.failed`) = dalej tylko gałąź. `full_only` (tor H, kontrola zgodności): tylko pełny
    NNN.json, co próbę. Błędy sieci są ponawiane do końca limitu (zapis pliku
    może trwać, gałąź może jeszcze nie istnieć)."""
    log = log or (lambda m: print(m, file=sys.stderr, flush=True))
    full = f"books/{book}/batches/{batch_filename(n)}"
    part = f"books/{book}/batches/{batch_partial_filename(n)}"
    t0 = now()
    tries = 0
    last_err = ""
    next_remote = t0
    while True:
        if local is not None:
            doc, why = _read_local(Path(local), from_sid)
            if doc is not None:
                waited = round(now() - t0, 1)
                log(f"[audio-text] {local}: local po {waited} s (tekst okna policzony w jobie audio)")
                return doc, "local", waited
            if why is not None:
                log(f"[audio-text] tekst lokalny niedostępny ({why}) — tylko gałąź")
                local = None
        if now() >= next_remote:
            tries += 1
            try:
                # plik częściowy co próbę, pełny co FULL_EVERY prób (po zapisie pełnego plik częściowy znika) — mniej zapytań
                if full_only:
                    paths = ((full, "full"),)
                elif tries % FULL_EVERY == 1 or FULL_EVERY == 1:
                    paths = ((part, "partial"), (full, "full"))
                else:
                    paths = ((part, "partial"),)
                for path, kind in paths:
                    raw, _sha = br.get(path)
                    if raw is None:
                        continue
                    try:
                        doc = json.loads(raw)
                    except ValueError:
                        continue  # plik w trakcie podmiany — kolejna próba
                    if usable(doc, from_sid):
                        if kind == "partial" and (doc.get("partial") or {}).get("en_only"):
                            kind = "en"
                        waited = round(now() - t0, 1)
                        log(f"[audio-text] {path}: {kind} po {waited} s ({tries} zapytań)")
                        return doc, kind, waited
            except (RuntimeError, OSError) as e:
                last_err = str(e)[:200]
            next_remote = now() + poll_s
        if now() - t0 >= wait_s:
            log(f"[audio-text] brak tekstu okna po {round(now() - t0, 1)} s ({tries} zapytań){': ' + last_err if last_err else ''}")
            return None, "timeout", round(now() - t0, 1)
        sleep(min(LOCAL_POLL_S, poll_s) if local is not None else max(0.0, next_remote - now()))


def main(argv: list[str] | None = None) -> int:
    from .ghbranch import GitHubBranch

    p = argparse.ArgumentParser(prog="eg_pipeline.audio_text", description="Tekst okna szybkiego startu audio (bez tłumaczenia)")
    p.add_argument("--book", type=int, required=True)
    p.add_argument("--batch", type=int, required=True)
    p.add_argument("--from-sid", required=True)
    p.add_argument("--wait", type=float, default=240.0)
    p.add_argument("--poll", type=float, default=POLL_S)
    p.add_argument("--out", type=Path, required=True)
    a = p.parse_args(argv)
    doc, kind, waited = wait_for_text(GitHubBranch.from_env(), a.book, a.batch, a.from_sid, a.wait, a.poll)
    out = os.environ.get("GITHUB_OUTPUT")
    if doc is None:
        if out:
            with open(out, "a", encoding="utf-8") as fh:
                fh.write(f"text=timeout\nwaited={waited}\n")
        return 0
    a.out.parent.mkdir(parents=True, exist_ok=True)
    a.out.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
    if out:
        with open(out, "a", encoding="utf-8") as fh:
            fh.write(f"text={kind}\nwaited={waited}\nfile={a.out}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
