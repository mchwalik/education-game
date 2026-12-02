"""Polskie etykiety części mowy (dymek w czytaniu) i klas wyrazów funkcyjnych (powód odmowy zapisu).

Słownictwo wzięte z mockupu czytanie.html (pola `pos` i `blk`).
"""

from __future__ import annotations

POS_LABEL = {
    "NOUN": "rzeczownik",
    "VERB": "czasownik",
    "ADJ": "przymiotnik",
    "ADV": "przysłówek",
    "NUM": "liczebnik",
    "INTJ": "wykrzyknik",
    "PRON": "zaimek",
}
LEMMA_POS = {  # UPOS -> pos w `lemma_key` / lexicon (LEMMA_POS_VALUES w kontrakcie)
    "NOUN": "noun",
    "VERB": "verb",
    "ADJ": "adj",
    "ADV": "adv",
    "NUM": "num",
    "INTJ": "intj",
    "PRON": "pron",
}
FUNC_UPOS = {"DET", "ADP", "AUX", "CCONJ", "SCONJ", "PART"}
PRON_FUNC_TYPES = {"Prs", "Dem"}


def pos_label(upos: str, pron_type: str | None = None, is_pn: bool = False, is_pv: bool = False) -> str | None:
    if is_pn:
        return "nazwa własna"
    if is_pv:
        return "czasownik frazowy"
    if upos == "PRON":
        return {"Ind": "zaimek nieokreślony", "Int": "zaimek pytający", "Rel": "zaimek względny"}.get(
            pron_type or "", "zaimek"
        )
    return POS_LABEL.get(upos)


def blk_label(upos: str, pron_type: str | None = None, poss: bool = False, reflex: bool = False) -> str:
    if upos == "PUNCT":
        return "interpunkcja"
    if upos == "DET":
        return "przedimek / określnik"
    if upos == "ADP":
        return "przyimek"
    if upos == "AUX":
        return "czasownik pomocniczy"
    if upos == "CCONJ":
        return "spójnik współrzędny"
    if upos == "SCONJ":
        return "spójnik podrzędny"
    if upos == "PART":
        return "partykuła"
    if upos == "PRON":
        if poss:
            return "zaimek dzierżawczy"
        if reflex:
            return "zaimek zwrotny"
        if pron_type == "Dem":
            return "zaimek wskazujący"
        if pron_type == "Rel":
            return "zaimek względny"
        return "zaimek osobowy"
    return "słowo funkcyjne"


def is_func(upos: str, pron_type: str | None, dep: str | None) -> bool:
    """Reguła z BRIEF: UPOS ∈ {DET, ADP, AUX, CCONJ, SCONJ, PART} albo PRON z PronType=Prs/Dem;
    wyjątek: `dep=prt` (cząstka czasownika frazowego jest treściowa)."""
    if dep == "prt":
        return False
    if upos in FUNC_UPOS:
        return True
    return upos == "PRON" and pron_type in PRON_FUNC_TYPES
