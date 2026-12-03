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
import re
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

    def stale(self, key: str) -> bool:
        """Wpis jest, ale jego glosa ma złą formę dla części mowy z klucza (np. słownik z enrich-lite-v3: „merry|ADJ” =
        „karuzela”) — taki lemat jest pytany ponownie, a nowa glosa zastępuje starą (`add(..., replace=True)`)."""
        e = self.entries.get(key)
        if not isinstance(e, dict) or e.get("checked"):
            return False
        lem, _, upos = key.rpartition("|")
        return gloss_issue(str(e.get("gl", "")), upos, lem) is not None

    def __len__(self) -> int:
        return len(self.entries)

    def gl(self, key: str) -> str:
        e = self.entries.get(key)
        return (e or {}).get("gl", "") if isinstance(e, dict) else ""

    def add(self, key: str, gl: str, model: str = "", prompt_version: str = "", replace: bool = False,
            checked: bool = False) -> None:
        """`replace` = zastąp wpis „stale” (zła forma glosy); `checked` = glosa po naprawie, zaakceptowana mimo ostrzeżenia
        heurystyki (nie pytamy o nią drugi raz)."""
        gl = (gl or "").strip()
        if not gl or (key in self.entries and not (replace and self.stale(key))):
            return
        e = {"gl": gl, "model": model, "prompt_version": prompt_version}
        if checked:
            e["checked"] = True
        if key not in self.entries:
            self.added += 1
        self.entries[key] = e

    def merge(self, other: "Lexicon | dict") -> int:
        """Dopisuje wpisy, których tu nie ma (istniejące wygrywają). Zwraca liczbę dopisanych."""
        src = other.entries if isinstance(other, Lexicon) else (other.get("entries", other) if isinstance(other, dict) else {})
        n = 0
        for k, v in src.items():
            if not (isinstance(v, dict) and str(v.get("gl", "")).strip()):
                continue
            if k not in self.entries or (self.stale(k) and v.get("gl") != self.entries[k].get("gl")):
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


# --- kontrola formy glosy względem części mowy (U009, 03.12.2026: „triangular” z glosą „trójkąt”) ---------------------
# Heurystyka polskich końcówek. Przymiotnik w formie słownikowej (M. lp. r.m.) kończy się na -y/-i (trójkątny, tani);
# wyjątki to krótkie formy orzecznikowe (rad, wart, pewien…) i kwantyfikatory (few → kilka, much → dużo). Czasownik w
# bezokoliczniku kończy się na -ć (albo -c: móc, piec, biec…). Rzeczownik nie powinien być samym przymiotnikiem z typową
# końcówką przymiotnikową (ostrożny, koronkowy) — to sprawdzamy tylko dla CAŁEJ glosy (liczba mnoga rzeczowników też
# kończy się na -y/-i: włosy, drzwi, wskazówki). Sens wielowyrazowy („w kształcie trójkąta”, „pełne usta”) przechodzi.
_ADJ_SHORT = frozenset("rad wart pewien gotów winien ciekaw zdrów pełen łaskaw godzien świadom wesół kontent".split())
_ADJ_QUANT = frozenset(
    "few many much more most several half enough least less little sundry plenty all own other such both various "
    "numerous same next last only".split()
)
_INF_END = ("ć", "móc", "piec", "biec", "strzec", "wlec", "ciec", "rzec", "siec", "tłuc", "przysiąc", "lec", "żec")
_ADJ_LIKE = re.compile(r"(?:owy|czny|alny|ący|ski|śki|cki|dzki|żny|liwy|awy|eńki|utki|ączy)$")
_WORDS = re.compile(r"[^\W\d_]+")


def _senses(gl: str) -> list[str]:
    return [x.strip() for x in (gl or "").split(";") if x.strip()]


def _sense_ok(sense: str, upos: str) -> bool:
    ws = _WORDS.findall(sense.lower())
    if not ws:
        return False
    if upos == "ADJ":  # -ości/-ści: rzeczownik (mdłości, wiadomości), nie przymiotnik
        return len(ws) > 1 or (ws[0].endswith(("y", "i")) and not ws[0].endswith("ści")) or ws[0] in _ADJ_SHORT
    if upos == "VERB":
        return any(w.endswith(_INF_END) for w in ws)
    return True


def gloss_issue(gl: str, upos: str, lemma: str = "") -> str | None:
    """Opis niezgodności glosy z częścią mowy albo None (zgodna / nie sprawdzamy: ADV, NUM, PRON, INTJ)."""
    ss = _senses(gl)
    if not ss:
        return "pusta glosa"
    if upos == "ADJ" and lemma.lower() in _ADJ_QUANT:
        return None
    if upos in ("ADJ", "VERB"):
        if not any(_sense_ok(s, upos) for s in ss):
            return f"glosa „{gl}” nie ma formy {'przymiotnika' if upos == 'ADJ' else 'bezokolicznika'}"
        return None
    if upos == "NOUN":
        single = [_WORDS.findall(s.lower()) for s in ss]
        if all(len(w) == 1 and _ADJ_LIKE.search(w[0]) for w in single):
            return f"glosa „{gl}” wygląda na przymiotnik, a słowo jest rzeczownikiem"
    return None


def clean_gloss(gl: str, upos: str, lemma: str = "") -> tuple[str, str | None]:
    """(glosa bez sensów innej części mowy, opis problemu). Dla ADJ/VERB zdejmuje pojedyncze sensy w złej formie
    („plain” ADJ: „prosty; zwyczajny; równina” → „prosty; zwyczajny”). Gdy nie zostaje żaden zgodny sens — ('', problem)."""
    issue = gloss_issue(gl, upos, lemma)
    if issue:
        return "", issue
    if upos in ("ADJ", "VERB") and not (upos == "ADJ" and lemma.lower() in _ADJ_QUANT):
        kept = [s for s in _senses(gl) if _sense_ok(s, upos)]
        return "; ".join(kept), None
    return "; ".join(_senses(gl)), None
