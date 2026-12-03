"""Słownik glos trybu lite: `gl` (znaczenie słownikowe PL) RAZ na (lemat, UPOS), a nie przy każdym wystąpieniu słowa.

Plik JSON (domyślnie `<out>/lexicon.json`, w workflow: `books/<num>/meta/lexicon.json` na gałęzi docelowej — patrz book.yml):
    {"version": 1, "entries": {"<lemat>|<UPOS>": {"gl": "...", "model": "...", "prompt_version": "..."}}}
Klucz zawiera UPOS, bo glosa ma podawać tylko znaczenia danej części mowy (np. „hollow|ADJ” ≠ „hollow|NOUN”).
Scalanie (`merge`) NIE nadpisuje istniejących wpisów: raz nadana glosa zostaje stała w całej książce (ta sama glosa
słowa w każdym rozdziale), a równoległe joby rozdziałów mogą bezpiecznie dopisywać swoje nowe lematy.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

LEXICON_VERSION = 1


def lex_key(lem: str, upos: str) -> str:
    return f"{lem}|{upos}"


class Lexicon:
    def __init__(self, entries: dict[str, dict] | None = None) -> None:
        self.entries: dict[str, dict] = dict(entries or {})
        self.loaded = len(self.entries)  # ile wpisów było znanych przed przebiegiem
        self.added = 0

    def __contains__(self, key: str) -> bool:
        return key in self.entries

    def __len__(self) -> int:
        return len(self.entries)

    def gl(self, key: str) -> str:
        e = self.entries.get(key)
        return (e or {}).get("gl", "") if isinstance(e, dict) else ""

    def add(self, key: str, gl: str, model: str = "", prompt_version: str = "") -> None:
        gl = (gl or "").strip()
        if not gl or key in self.entries:
            return
        self.entries[key] = {"gl": gl, "model": model, "prompt_version": prompt_version}
        self.added += 1

    def merge(self, other: "Lexicon | dict") -> int:
        """Dopisuje wpisy, których tu nie ma (istniejące wygrywają). Zwraca liczbę dopisanych."""
        src = other.entries if isinstance(other, Lexicon) else (other.get("entries", other) if isinstance(other, dict) else {})
        n = 0
        for k, v in src.items():
            if k not in self.entries and isinstance(v, dict) and str(v.get("gl", "")).strip():
                self.entries[k] = dict(v)
                n += 1
        return n

    def to_dict(self) -> dict:
        return {"version": LEXICON_VERSION, "entries": dict(sorted(self.entries.items()))}

    @classmethod
    def load(cls, path: Path | str | None) -> "Lexicon":
        if not path:
            return cls()
        p = Path(path)
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return cls()
        ents = d.get("entries", {}) if isinstance(d, dict) else {}
        return cls({k: v for k, v in ents.items() if isinstance(v, dict) and str(v.get("gl", "")).strip()})

    def save(self, path: Path | str) -> None:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.to_dict(), ensure_ascii=False, indent=0), encoding="utf-8")
        os.replace(tmp, p)
