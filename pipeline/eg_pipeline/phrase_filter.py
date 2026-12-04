"""Filtr fraz: frazą (jedną jednostką do nauki) może być tylko UTRWALONE wyrażenie w minimalnej formie.

Uwagi Marcina z aplikacji (04.12.2026, książka 11, okno słówka):
- U035: „change the subject of conversation” jako jedna fraza — klucz „change the subject” był dobry, ale zakres
  wystąpienia w zdaniu obejmował jeszcze „of conversation” (model podał indeksy szersze niż wyrażenie);
- U036: „in a low trembling voice” („cichym głosem”) — zwykła grupa przyimkowa (przyimek + przymiotniki + rzeczownik),
  nie wyrażenie; ma się rozpaść na pojedyncze słowa.

Ten sam algorytm jest w aplikacji (`artifact-kokoro/eg-core.js`, `EG.phraseJudge`) — działa tam na JUŻ przetworzonych
książkach bez ponownego płatnego przetwarzania. Obie implementacje sprawdza wspólny zestaw przypadków
`artifact-kokoro/test/fixtures/phrase-cases.json` (pytest i Playwright). ZMIANA REGUŁ = zmiana w obu miejscach.

Wejście: klucz frazy (forma słownikowa), tokeny wystąpienia a..b (`t`, `lem`, `upos`, `gl`), glosa i ctx frazy.
Wyjście: {"keep": bool, "a": int, "b": int, "reason": str} — a/b względem przekazanych tokenów (po przycięciu).

Kroki:
1. Przycięcie zakresu do minimalnej formy: słowa klucza dopasowane po kolei do tokenów (forma, lemat, „one's”/„someone”
   = zaimek/nazwa, „be” = formy „be”, skróty it'll/don't/I'm); tokeny na brzegach, które nie odpowiadają żadnemu słowu
   klucza, odpadają („change the subject of conversation” -> „change the subject”). Wtrącenia w środku zostają
   („to her great disappointment” = „to one's disappointment”).
2. Odrzucenie (powód w `reason`):
   - pron: klucz z zaimkiem he/she/him/his/her/they/them/their/we/us/our — fragment zdania, nie forma słownikowa;
   - long: klucz z ≥ 7 słów i ≥ 3 słowami treściowymi — opis, nie wyrażenie;
   - edge: klucz kończy się rodzajnikiem (a/an/the);
   - simile: luźne porównanie („like a candle”, „very like a mouse”, „go away like the wind” — rzeczownik dosłownie
     w glosie); stałe porównania „as … as …” zostają;
   - manner: grupa przyimkowa opisująca sposób mówienia z określeniem („in a low voice”, „in a shrill voice”,
     „in a soothing tone”, „in a tone of bewilderment”, „in a dreamy sort of way”); „in a whisper”, „in a way” zostają;
   - free: grupa bez czasownika (przyimki, rodzajniki, przymiotniki, imiesłowy, rzeczowniki), bez „one's/someone”,
     z ≥ 2 różnymi słowami treściowymi, z których KAŻDE ma swoje słownikowe znaczenie w polskiej glosie frazy —
     przekład składa się ze znaczeń słów, więc grupa niczego nie dodaje do nauki pojedynczych słów
     („in a great hurry” = „w wielkim pośpiechu”, „poor child”, „saucer of milk”, „for the rest of the week”).
     Wyrażenia nieprzezroczyste zostają („at once” = „od razu”, „high time” = „najwyższy czas”, „kindred spirit”,
     „in the nick of time”, „on the other hand”).
   Czasowniki frazowe, idiomy z czasownikiem („change the subject”, „make up one's mind”, „take pains”) i krótkie
   wyrażenia funkcyjne („at all”, „as if”, „of course”) nie podlegają regułom free/manner.
"""

from __future__ import annotations

import re

FILTER_VERSION = "phrase-filter@1"

PLACEHOLDERS = {"one", "one's", "oneself", "someone", "someone's", "something", "somebody", "somebody's", "anyone",
                "anything", "sb", "sth"}
_PRON_BAD = {"he", "she", "him", "his", "her", "hers", "they", "them", "their", "theirs", "we", "us", "our", "ours"}
_ARTICLES = {"a", "an", "the"}
_LIGHT = {"be", "have", "do", "make", "take", "get", "give", "go", "come", "put", "keep", "set", "let", "say", "see"}
_BE = {"be", "is", "am", "are", "was", "were", "been", "being", "'s", "'re", "'m"}
_CONTR = {"ll": "will", "s": "is", "re": "are", "ve": "have", "d": "would", "m": "am", "t": "not"}
_MODAL = {"could": "can", "would": "will", "might": "may", "should": "shall", "'d": "had"}
_PLACE_UPOS = {"PRON", "PROPN", "DET", "NOUN"}
_CONTENT = {"NOUN", "ADJ", "PROPN", "NUM"}
# przymiotniki o roli określnika — z nimi grupa bywa stałym wyrażeniem („at the same time”, „on the other hand”,
# „for the first time”, „most of the time”): reguła „free” ich nie rusza
_IDIOM_ADJ = {"same", "other", "first", "last", "most", "least", "whole", "own", "very", "such", "mere", "only", "best",
              "worst"}
_GREET = {"morning", "afternoon", "evening", "night", "day", "bye", "gracious", "heavens", "grief", "lord"}
_MANNER = re.compile(r"\b(in|with)\s+(a|an|the)\s+(?:(\S+\s+)+(voice|tone|whisper|manner|accent|sort of way|kind of way)"
                     r"|(voice|tone|whisper|manner|accent)\s+of)\b")
_PL_WORD = re.compile(r"[a-ząćęłńóśźż]+")
_PL_STOP = {"się", "coś", "ktoś", "czegoś", "kogoś", "czymś", "komuś", "być", "albo", "lub", "jak", "też", "tak", "nie",
            "przez", "przy", "pod", "nad", "dla", "bez", "czy", "który", "która", "które",
            # kwantyfikatory: „a great deal” = „bardzo dużo”, „a great many” = „mnóstwo” to wyrażenia, nie suma słów
            "wiele", "wielu", "dużo", "bardzo", "mało", "trochę", "sporo", "mnóstwo"}
_PL_END = sorted(["ami", "ach", "owi", "ego", "emu", "ymi", "imi", "iej", "ej", "ym", "im", "om", "ów", "em", "ie",
                  "ą", "ę", "a", "e", "i", "o", "u", "y"], key=len, reverse=True)


def _core(t: str) -> str:
    return re.sub(r"^[^a-z0-9]+|[^a-z0-9]+$", "", (t or "").replace("_", "").lower().replace("’", "'"))


def _forms(tok: dict) -> set[str]:
    """Postaci tokenu do porównania ze słowem klucza: rdzeń, lemat, części skrótu (it'll -> it, will)."""
    c = _core(tok.get("t", ""))
    out = {c, (tok.get("lem") or "").lower()}
    if c in _MODAL:
        out.add(_MODAL[c])
    if "'" in c:
        head, _, tail = c.partition("'")
        if head.endswith("n") and tail == "t":  # don't, can't, won't
            out |= {head[:-1], "not", head}
            if head == "won":
                out.add("will")
            if head == "can":
                out.add("can")
        else:
            out.add(head)
            out.add(_CONTR.get(tail, tail))
            out.add("'" + tail)
            if tail == "d":
                out.add("had")
    return out


def _match(word: str, tok: dict) -> bool:
    if word in PLACEHOLDERS and word not in _forms(tok):
        return tok.get("upos") in _PLACE_UPOS or _core(tok.get("t", "")) in _PRON_BAD | {"my", "your", "its", "me", "you", "i"}
    f = _forms(tok)
    if word in f:
        return True
    if word == "be" and f & _BE:
        return True
    if "'" in word:  # słowo klucza ze skrótem: "i'm", "don't" — dopasuj po rdzeniu
        return word.replace("’", "'") == _core(tok.get("t", ""))
    return False


_FUNC_WORDS = _ARTICLES | PLACEHOLDERS | {"of", "to", "in", "on", "at", "by", "for", "with", "from", "as", "and", "or",
                                         "be", "it", "not", "no", "that", "this", "my", "your", "its"}


def align(words: list[str], toks: list[dict]) -> dict[int, int]:
    """Słowo klucza -> indeks tokenu: najdłuższe wspólne dopasowanie w szyku (wtrącone tokeny pomijane); potem słowa
    treściowe bez pary szukane wśród pozostałych tokenów (szyk przestawny: „away went Alice” dla „go away”)."""
    W, T = len(words), len(toks)
    hit = [[_match(words[i], toks[j]) for j in range(T)] for i in range(W)]
    L = [[0] * (T + 1) for _ in range(W + 1)]
    for i in range(W - 1, -1, -1):
        for j in range(T - 1, -1, -1):
            L[i][j] = L[i + 1][j + 1] + 1 if hit[i][j] else max(L[i + 1][j], L[i][j + 1])
    m: dict[int, int] = {}
    i = j = 0
    while i < W and j < T:
        if hit[i][j] and L[i][j] == L[i + 1][j + 1] + 1:
            m[i] = j
            i += 1
            j += 1
        elif L[i + 1][j] >= L[i][j + 1]:
            i += 1
        else:
            j += 1
    used = set(m.values())
    for i in range(W):
        if i in m or words[i] in _FUNC_WORDS:
            continue
        for j in range(T):
            if j not in used and hit[i][j]:
                m[i] = j
                used.add(j)
                break
    return m


def _pl_words(s: str) -> list[str]:
    return [w for w in _PL_WORD.findall((s or "").lower()) if len(w) >= 3 and w not in _PL_STOP]


def _stem(w: str) -> str:
    for e in _PL_END:
        if w.endswith(e) and len(w) - len(e) >= 3:
            return w[: -len(e)]
    return w


def _stem_hit(a: str, b: str) -> bool:
    """Wspólny rdzeń dwóch polskich słów (bez końcówek fleksyjnych): ten sam, jeden przedłużeniem drugiego o ≤ 2 znaki
    albo wspólny początek ≥ 5 znaków („cichy”/„cichym”, „głos”/„głosem”, „dobry”/„dobre”, „pośpiech”/„pośpiechu”)."""
    a, b = _stem(a), _stem(b)
    if a == b:
        return True
    s, l = (a, b) if len(a) <= len(b) else (b, a)
    if len(s) >= 3 and l.startswith(s) and len(l) - len(s) <= 2:
        return True
    n = 0
    while n < len(s) and a[n] == b[n]:
        n += 1
    return n >= 5


def glossed(tok_gl: str, phrase_pl: str) -> bool:
    """Czy któreś słownikowe znaczenie słowa (glosa tokenu) występuje w polskim przekładzie frazy (wspólny rdzeń)."""
    pw = _pl_words(phrase_pl)
    return any(_stem_hit(g, p) for g in _pl_words(tok_gl) for p in pw)


def judge(key: str, toks: list[dict], gl: str = "", ctx: str = "") -> dict:
    words = re.sub(r"\s+", " ", (key or "").lower().replace("’", "'")).strip().split(" ")
    n = len(toks)
    res = {"keep": True, "a": 0, "b": n - 1, "reason": ""}
    if not words or not n:
        return res
    m = align(words, toks)
    if m:
        # brzeg przycinamy tylko wtedy, gdy skrajne słowo klucza po tej stronie ma parę w zdaniu (inaczej tekst może mieć
        # inną postać niż klucz: „as a last resource” dla „as a last resort” — wtedy zakres zostaje)
        if 0 in m:
            res["a"] = min(m.values())
        if len(words) - 1 in m:
            res["b"] = max(m.values())
        if (res["a"], res["b"]) != (0, n - 1):
            res["reason"] = "trim"
    wset = set(words)
    kind = {}  # indeks słowa -> rodzaj: verb | content | other
    for wi, ti in m.items():
        t, w = toks[ti], words[wi]
        up = t.get("upos")
        lem = (t.get("lem") or "").lower()
        if up == "AUX" and (w == lem or w in _BE):
            kind[wi] = "verb"
        elif up == "VERB":
            kind[wi] = "verb" if (w == lem or (w in _BE and lem == "be")) else "content"  # imiesłów przed rzeczownikiem („trembling voice”) = przymiotnik
        elif up in _CONTENT and w not in PLACEHOLDERS:
            kind[wi] = "content"
        else:
            kind[wi] = "other"
    content = {(toks[m[wi]].get("lem") or words[wi]).lower(): m[wi] for wi, k in kind.items() if k == "content"}
    has_verb = any(k == "verb" for k in kind.values()) or "be" in wset or any(
        t.get("upos") in ("VERB", "AUX") and (t.get("lem") or "").lower() in wset for t in toks[res["a"]:res["b"] + 1])
    has_place = bool(wset & PLACEHOLDERS)
    pl = gl or ctx or ""  # znaczenie słownikowe frazy (stałe dla klucza); ctx tylko gdy glosy brak

    def reject(why: str) -> dict:
        res["keep"] = False
        res["reason"] = why
        return res

    if {w.split("'")[0] for w in words} & _PRON_BAD:
        return reject("pron")
    n_content = sum(1 for wi, k in kind.items() if k == "content" or (k == "verb" and words[wi] not in _LIGHT))
    if len(words) >= 7 and n_content >= 3:
        return reject("long")
    if words[-1] in _ARTICLES:
        return reject("edge")
    li0 = 1 if words[:2] == ["very", "like"] else 0
    if words[li0] == "like" and len(words) > li0 + 1 and words[li0 + 1] in _ARTICLES and \
            (li0 not in m or toks[m[li0]].get("upos") != "VERB"):
        return reject("simile")
    if "like" in words and words[0] != "as":
        li = words.index("like")
        nouns = [wi for wi in range(li + 1, len(words)) if kind.get(wi) == "content"]
        if nouns and all(glossed(toks[m[wi]].get("gl", ""), pl) for wi in nouns):
            return reject("simile")
    if _MANNER.search(" ".join(words)):
        return reject("manner")
    simile_as = words[0] == "as" and "as" in words[2:]  # stałe porównanie „as poor as a church mouse”
    binomial = bool(wset & {"and", "or", "nor", "till", "until"})  # pary stałe: „from dawn till dusk”, „flesh and blood”
    greeting = len(words) == 2 and words[0] == "good" and words[1] in _GREET
    if not has_verb and not has_place and not simile_as and not binomial and not greeting and not (wset & _IDIOM_ADJ) \
            and len(content) >= 2:
        if all(glossed(toks[ti].get("gl", ""), pl) for ti in content.values()):
            return reject("free")
    return res
