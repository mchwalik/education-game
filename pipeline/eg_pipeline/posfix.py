"""Poprawki części mowy i lematu po spaCy (`en_core_web_sm`), sprawdzane z WordNet (zwarty indeks z `validators`).

Uwagi Marcina z aplikacji (03.12.2026):
- U008 (krzyżówka): „bloomiest” dostał lemat „bloomi” — reguła spaCy dla przymiotników obcina samo „-est”, gdy formy
  podstawowej nie ma w jego słowniku; hasło krzyżówki i klucz słownika (lemat|UPOS) brały ten ucięty lemat;
- U009 (pary): „triangular” otagowany jako NOUN (dep=compound) dostał glosę rzeczownikową „trójkąt”.
Model `sm` myli też inne przymiotniki (spry, lacy, cagey, weeny jako NOUN; ethereal, splendid jako VERB; prettiest,
sunnier, cosiest jako NOUN z lematem = forma) — w słowniku książki 45 kilkanaście takich wpisów.

Zasada: część mowy ze spaCy zostaje, jeśli WordNet zna słowo (formę albo lemat) w tej części mowy. Jeśli NIE zna, a zna je
jako przymiotnik (a dla VERB/ADJ także jako przysłówek) — przyjmujemy część mowy i formę podstawową z WordNet. Słowa, których
WordNet nie zna wcale, zostają bez zmian (poza naprawą uciętego lematu stopniowania: -iest/-ier → -y).
"""

from __future__ import annotations

import re

_WN_POS = {"NOUN": "noun", "VERB": "verb", "ADJ": "adj", "ADV": "adv"}
# kolejność prób: na co przestawić słowo, którego WordNet nie zna w części mowy ze spaCy
_TARGETS = {"NOUN": ("ADJ",), "VERB": ("ADJ", "ADV"), "ADJ": ("ADV",), "ADV": ()}
_ALPHA = re.compile(r"^[a-z]+(?:-[a-z]+)*$")


def _wn():
    try:
        from .validators import wordnet

        return wordnet()
    except Exception:  # noqa: BLE001 - brak indeksu WordNet: bez poprawek
        return None


def _known(wn, form: str, lem: str, pos: str) -> list[str]:
    out = []
    for w in (lem, form):
        for b in wn.bases(w, pos):
            if b not in out:
                out.append(b)
    return out


def _graded_stem(form: str, lem: str) -> str | None:
    """Przymiotnik/przysłówek stopniowany na -iest/-ier z lematem uciętym do „-i” (bloomiest → bloomi) albo równym formie:
    forma podstawowa na -y (bloomy). None = nie dotyczy."""
    for suf in ("iest", "ier"):
        if form.endswith(suf) and len(form) > len(suf) + 2:
            base = form[: -len(suf)] + "y"
            if lem in (form, form[: -len(suf)] + "i", form[: -len(suf) + 1]):
                return base
    return None


def fix_pos_lemma(form: str, lem: str, upos: str, wn=None) -> tuple[str, str]:
    """(lemat, UPOS) po poprawkach. `form` = rdzeń tokenu małymi literami, `lem` = lemat spaCy małymi literami."""
    if upos not in _WN_POS or not _ALPHA.match(form or ""):
        return lem, upos
    wn = wn if wn is not None else _wn()
    if wn is None:
        if upos in ("ADJ", "ADV"):
            g = _graded_stem(form, lem)
            if g:
                return g, upos
        return lem, upos
    if not _known(wn, form, lem, _WN_POS[upos]):
        for target in _TARGETS[upos]:
            bases = wn.bases(form, _WN_POS[target])
            if bases:
                return bases[0], target
    if upos in ("ADJ", "ADV"):
        # lemat równy formie stopniowanej, a WordNet zna formę podstawową (prettiest → pretty)
        bases = wn.bases(form, _WN_POS[upos])
        if lem == form and bases and bases[0] != form:
            return bases[0], upos
        if lem not in bases and not wn.bases(lem, _WN_POS[upos]):
            g = _graded_stem(form, lem)
            if g:
                return g, upos
    return lem, upos
