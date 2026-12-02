"""Buduje zwarty indeks WordNet 3.0 (`wordnet_index.json.gz`) dla walidatorów gier 3 i 4.

Źródło: `wordnet.zip` z nltk_data (WordNet 3.0, licencja Princeton w `WORDNET-LICENSE.txt` — dopuszcza kopiowanie,
modyfikację i dystrybucję pod warunkiem dołączenia noty; indeks jest zmodyfikowaną, skróconą kopią).
Użycie (jednorazowo, wynik jest w repozytorium):  python build_wordnet_index.py <katalog nltk_data, w którym jest corpora/wordnet/> <wyjście.json.gz>
Uwaga: nltk 3.10 ostrzega przy katalogach zapisywalnych przez innych użytkowników (tylko ostrzeżenie).
"""

from __future__ import annotations

import gzip
import json
import sys

import nltk.data

POS = {"n": "noun", "v": "verb", "a": "adj", "s": "adj", "r": "adv"}


def build(wn_dir: str) -> dict:
    nltk.data.path.insert(0, wn_dir)  # katalog nltk_data z podkatalogiem corpora/wordnet
    from nltk.corpus import wordnet as wn

    keys: dict[str, int] = {}
    ss: list = []
    for s in wn.all_synsets():
        keys[s.name()] = len(ss)
        ss.append(None)
    for s in wn.all_synsets():
        ss[keys[s.name()]] = [
            POS[s.pos()][0],
            [lem.name() for lem in s.lemmas()],
            sorted(keys[h.name()] for h in s.hypernyms() + s.instance_hypernyms()),
            sorted(keys[h.name()] for h in s.similar_tos()),  # przymiotniki: „podobne do” (głowa <-> satelity)
        ]
    # kolejność sensów: jak zwraca `synsets(lemat, pos)` (częstość z SemCor, potem numer sensu)
    order: dict[str, list[int]] = {}
    for pos_letter, pos in (("n", "noun"), ("v", "verb"), ("a", "adj"), ("r", "adv")):
        for lemma in wn.all_lemma_names(pos=pos_letter):
            order[f"{pos}:{lemma}"] = [keys[s.name()] for s in wn.synsets(lemma, pos=pos_letter)]
    exc = {}
    for pos_letter, pos in (("n", "noun"), ("v", "verb"), ("a", "adj"), ("r", "adv")):
        fn = f"{wn_dir}/corpora/wordnet/{pos}.exc"
        for line in open(fn, encoding="utf8"):
            parts = line.split()
            if len(parts) >= 2:
                exc.setdefault(pos, {})[parts[0]] = parts[1:]
    return {"wordnet": "3.0", "ss": ss, "order": order, "exc": exc}


if __name__ == "__main__":
    data = build(sys.argv[1])
    with gzip.open(sys.argv[2], "wt", encoding="utf8", compresslevel=9) as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
