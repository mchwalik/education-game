"""Walidatory materiałów gier (wersja @1 dla gier 3 i 4).

Pole `validator` w paczce ma postać `nazwa@wersja` (kontrakt: ^[a-z][a-z0-9-]*@[0-9]+$). Do losowania trafia tylko `validated=true`.

Gra 3 — `definition-leak@1`: wyciek odpowiedzi w definicji (forma dokładna / fleksyjna / derywacyjna) + dystraktory tej samej
części mowy, nie z pola synonimów celu.
Gra 4 — `substitution-check@2`: odrzuca zadania, w których podstawione słowo nie czyni zdania wyraźnie niedorzecznym (ta sama
kategoria znaczeniowa / wąska klasa, antonim, zdanie nadal poprawne) — uwaga Marcina U007, 03.12.2026; @1 odrzucał tylko
zdania „równie poprawne” wg modelu językowego i przepuścił months -> weeks.

Zasoby lokalne (bez sieci w czasie walidacji gry 3; gra 4 potrzebuje jeszcze modelu dopasowania kontekstu, patrz niżej):
- WordNet 3.0 w zwartym indeksie `data/validators/wordnet_index.json.gz` (licencja Princeton: `WORDNET-LICENSE.txt`; kopie wolno
  dystrybuować z notą; indeks zbudowany przez `data/validators/build_wordnet_index.py`);
- nltk: Porter i Snowball (tylko jako stemmery derywacyjne — fleksję robi lematyzacja spaCy i reguły morphy WordNet);
- opcjonalnie `transformers` + mały model językowy (domyślnie distilgpt2, Apache-2.0) do oceny dopasowania podstawienia do kontekstu.
Bez modelu walidator podstawienia odrzuca zadania „bliskie znaczeniowo” (nie ma jak ich ocenić) — nigdy nie zatwierdza na ślepo.

Progi oznaczone „DO KALIBRACJI” wyznaczono na zbiorze 8 zadań z mockupu (patrz tests/test_validators.py): to zbiór zbyt mały,
by mówić o ogólnej trafności; po pierwszym prawdziwym przebiegu trzeba je sprawdzić na kilkudziesięciu ocenionych ręcznie przykładach.
"""

from __future__ import annotations

import gzip
import json
import os
import re
from dataclasses import dataclass, field
import threading
from functools import lru_cache
from pathlib import Path
from typing import Protocol

DATA_DIR = Path(__file__).resolve().parent / "data" / "validators"


@dataclass
class ValidationContext:
    sentences: dict  # sentence_id -> ASentence
    nlp: object | None = None  # spaCy (lematyzacja definicji); brak = ładowany leniwie, a bez modelu reguły WordNet
    fit_scorer: object | None = None  # ocena dopasowania podstawienia (metoda `lift`); brak = domyślny model językowy
    pos_index: dict | None = None  # cache: lemat → części mowy w puli rozdziału


@dataclass
class ValidationResult:
    ok: bool
    reasons: list[str] = field(default_factory=list)
    detail: dict = field(default_factory=dict)  # np. {"leak": {...}} albo {"bad": True, "lift": 0.07}


class GameValidator(Protocol):
    name: str
    version: int

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult: ...


class StubValidator:
    """Atrapa: odrzuca wszystko z powodem „nie zaimplementowano” (zadanie nie trafi do puli)."""

    def __init__(self, name: str, version: int = 0) -> None:
        self.name, self.version = name, version

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        return ValidationResult(False, ["walidator nie zaimplementowany"])


class GapStructureValidator:
    """Tylko strukturalne sprawdzenie Luki: indeks tokenu istnieje, odpowiedź jest wśród opcji, opcje unikalne."""

    name, version = "gap-structure", 1

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        s = ctx.sentences.get(item["sentence_id"])
        reasons = []
        if s is None or not 0 <= item["token_index"] < len(s.tokens):
            return ValidationResult(False, ["brak zdania lub tokenu"])
        words = [o["w"].lower() for o in item["opts"]]
        if item["answer"].lower() not in words:
            reasons.append("odpowiedź nie występuje wśród opcji")
        if len(set(words)) != len(words):
            reasons.append("opcje się powtarzają")
        return ValidationResult(not reasons, reasons)


class GapAmbiguityValidator(GapStructureValidator):
    """Luka: struktura (jak gap-structure) + niejednoznaczność — w luce może pasować DOKŁADNIE jedna opcja.
    Dystraktor jest niejednoznaczny, gdy (a) jest synonimem odpowiedzi w WordNet (wspólny synset w pierwszych sensach) albo
    (b) model językowy ocenia zdanie z dystraktorem co najmniej tak dobrze jak z odpowiedzią (lift > LIFT_MIN, jak w Podstawieniu).
    Bez modelu (EG_FIT_MODEL=off / brak transformers) działa tylko test (a)."""

    name, version = "gap-ambiguity", 2

    def option_issue(self, s, token_index: int, ans: str, lemma: str, pos: str, w: str, ctx: ValidationContext,
                     scorer=None) -> str | None:
        """Powód, dla którego opcja `w` jest złym dystraktorem luki (None = dobry). Używane też przy wyborze 3 z 5
        dystraktorów modelu (enrich.apply_games), zanim walidator oceni całe zadanie."""
        if w.lower() == ans.lower():
            return "to odpowiedź"
        wn = wordnet()
        if wn.covers(pos):
            bases = wn.bases(w, pos) or [w.lower()]
            if lemma.lower() in bases:
                return "inna forma tego samego słowa"
            if any(wn.relation(lemma, b, pos, SENSES_K)[0] >= 3 for b in bases):
                return "synonim odpowiedzi (WordNet)"
        if scorer is not None and s is not None:
            pair = substituted_texts(s, token_index, ans, w)
            if pair is not None:
                lift = scorer.lift(pair[0], pair[1], ans, w)
                if lift > LIFT_MIN:
                    return f"pasuje w kontekście (lift {lift:.2f} > {LIFT_MIN})"
        return None

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        base = super().validate(item, ctx)
        if not base.ok:
            return base
        s = ctx.sentences.get(item["sentence_id"])
        ans, lemma, pos = item["answer"], str(item.get("lemma") or item["answer"]).lower(), item.get("pos", "")
        scorer = ctx.fit_scorer if ctx.fit_scorer is not None else default_fit_scorer()
        amb = []
        for o in item["opts"]:
            w = o["w"]
            if w.lower() == ans.lower():
                continue
            why = self.option_issue(s, item["token_index"], ans, lemma, pos, w, ctx, scorer)
            if why:
                amb.append({"w": w, "why": why})
        if amb:
            return ValidationResult(False, [f"luka niejednoznaczna: {a['w']} — {a['why']}" for a in amb], {"ambiguous": amb})
        return ValidationResult(True, [])


class ScrambleStructureValidator:
    name, version = "scramble-structure", 1

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        ok = item["sentence_id"] in ctx.sentences
        return ValidationResult(ok, [] if ok else ["brak zdania"])


# ---------------------------------------------------------------------------------------------
# WordNet (zwarty indeks) + morfologia
# ---------------------------------------------------------------------------------------------
POS_NAMES = ("noun", "verb", "adj", "adv")
UPOS_TO_POS = {"NOUN": "noun", "VERB": "verb", "ADJ": "adj", "ADV": "adv"}
# reguły „morphy” WordNet (sufiks → zamiennik), plus podwojona spółgłoska (sitting → sit), której morphy nie obsługuje
_MORPHY = {
    "noun": [("s", ""), ("ses", "s"), ("ves", "f"), ("xes", "x"), ("zes", "z"), ("ches", "ch"), ("shes", "sh"), ("men", "man"), ("ies", "y")],
    "verb": [("s", ""), ("ies", "y"), ("es", "e"), ("es", ""), ("ed", "e"), ("ed", ""), ("ing", "e"), ("ing", "")],
    "adj": [("er", ""), ("est", ""), ("er", "e"), ("est", "e")],
    "adv": [],
}
_WORD = re.compile(r"[A-Za-z]+(?:'[a-z]+)?")
_STOP = frozenset(
    "a an the of to in on at by for with from up down out off over under into onto as and or but nor so if is are was were be been being "
    "it its he she they we you i me him her them us my your his their our this that these those not no do does did have has had".split()
)


class WordNet:
    def __init__(self, data: dict) -> None:
        self.ss: list = data["ss"]
        self.order: dict[str, list[int]] = data["order"]
        self.exc: dict[str, dict[str, list[str]]] = data["exc"]
        # wyrażenia wielowyrazowe: słowo → krotki pozostałych składników (do wykrywania idiomów w zdaniu)
        self.mwe: dict[str, list[tuple[str, ...]]] = {}
        seen = set()
        for key in self.order:
            lemma = key.split(":", 1)[1]
            if "_" not in lemma or lemma in seen:
                continue
            seen.add(lemma)
            parts = tuple(lemma.lower().split("_"))
            for k, w in enumerate(parts):
                if w not in _STOP:
                    self.mwe.setdefault(w, []).append(parts[:k] + parts[k + 1 :])

    def bases(self, form: str, pos: str) -> list[str]:
        """Formy podstawowe `form` w danej części mowy, które istnieją w WordNet (morphy + wyjątki + podwojona spółgłoska)."""
        f = form.lower()
        out: list[str] = []
        if pos not in _MORPHY:  # num/pron/intj: WordNet ich nie pokrywa
            return out

        def add(c: str) -> None:
            if f"{pos}:{c}" in self.order and c not in out:
                out.append(c)

        add(f)
        for b in self.exc.get(pos, {}).get(f, []):
            add(b)
        for suf, rep in _MORPHY[pos]:
            if f.endswith(suf) and len(f) > len(suf):
                stem = f[: len(f) - len(suf)] + rep
                add(stem)
                if len(stem) > 2 and stem[-1] == stem[-2] and stem[-1] not in "aeiou" and rep == "":
                    add(stem[:-1])
        return out

    def known_pos(self, form: str) -> set[str]:
        return {pos for pos in POS_NAMES if self.bases(form, pos)}

    def covers(self, pos: str) -> bool:
        return pos in _MORPHY

    def senses(self, lemma: str, pos: str, k: int | None = None) -> list[int]:
        ids = self.order.get(f"{pos}:{lemma.lower()}", [])
        return ids[:k] if k else ids

    def synonyms(self, lemma: str, pos: str) -> set[str]:
        return {w.lower().replace("_", " ") for i in self.senses(lemma, pos) for w in self.ss[i][1]}

    def relation(self, a: str, b: str, pos: str, k: int = 3) -> tuple[int, str]:
        """Bliskość znaczeniowa a↔b wśród pierwszych `k` sensów (kolejność wg częstości w SemCor).
        3 = wspólny synset (synonimy), 2 = bezpośrednie nad-/podrzędne (lub „podobne do” przymiotników),
        1 = rodzeństwo (wspólny nadrzędny) albo dziadek, 0 = brak."""
        sa, sb = set(self.senses(a, pos, k)), set(self.senses(b, pos, k))
        if sa & sb:
            return 3, "wspólny synset"
        hyp = lambda i: set(self.ss[i][2])  # noqa: E731
        sim = lambda i: set(self.ss[i][3]) if len(self.ss[i]) > 3 else set()  # noqa: E731
        for x in sa:
            for y in sb:
                if y in hyp(x) or x in hyp(y):
                    return 2, "bezpośrednie nad-/podrzędne"
                if y in sim(x) or x in sim(y) or sim(x) & sim(y):
                    return 2, "podobne do (przymiotniki)"
        for x in sa:
            for y in sb:
                if hyp(x) & hyp(y):
                    return 1, "rodzeństwo (wspólny nadrzędny)"
                if any(y in hyp(h) for h in hyp(x)) or any(x in hyp(h) for h in hyp(y)):
                    return 1, "nad-/podrzędne drugiego stopnia"
        return 0, "brak związku"


@lru_cache(maxsize=1)
def wordnet() -> WordNet:
    with gzip.open(DATA_DIR / "wordnet_index.json.gz", "rt", encoding="utf8") as f:
        return WordNet(json.load(f))


def _core(token: str) -> str:
    return re.sub(r"^[^A-Za-z0-9]+|[^A-Za-z0-9]+$", "", token.replace("_", "")).lower()


# ---------------------------------------------------------------------------------------------
# Gra 3: Definicja
# ---------------------------------------------------------------------------------------------
_stemmers: dict = {}


def _stem(kind: str, w: str) -> str:
    if not _stemmers:
        from nltk.stem import PorterStemmer, SnowballStemmer  # tylko stemmery — bez danych nltk

        _stemmers["porter"], _stemmers["snowball"] = PorterStemmer(), SnowballStemmer("english")
    return _stemmers[kind].stem(w)


# Końcówki derywacyjne (rzeczownik/przymiotnik/przysłówek od tego samego rdzenia). Porter i Snowball ich NIE obcinają
# (splendid i splendor mają różne rdzenie w obu), więc to osobna, jawna reguła, uzupełniająca stemmery.
_DERIV_SUFFIXES = sorted(
    "ization ation ition ousness iveness ness ment ity ities ious eous ous ive ative ful less able ible ial ical al ic ly ily ish "
    "ent ant ence ance er or our ar id ion ist ism en y e".split(),
    key=len,
    reverse=True,
)
MIN_STEM = 4  # DO KALIBRACJI: krótsze rdzenie dają zbyt wiele fałszywych trafień


def _deriv_key(w: str) -> str:
    w = w.lower()
    for suf in _DERIV_SUFFIXES:
        if w.endswith(suf) and len(w) - len(suf) >= MIN_STEM:
            return w[: -len(suf)]
    return w


_nlp_cache: dict = {}


def _default_nlp():
    if "nlp" not in _nlp_cache:
        try:
            import spacy

            _nlp_cache["nlp"] = spacy.load("en_core_web_sm", disable=["ner", "parser"])
        except Exception:  # noqa: BLE001 — brak spaCy/modelu: reguły WordNet
            _nlp_cache["nlp"] = None
    return _nlp_cache["nlp"]


def _pool_pos(ctx: ValidationContext) -> dict[str, set[str]]:
    """lemat → części mowy, w jakich występuje w zdaniach rozdziału (źródło dystraktorów to pula rozdziału)."""
    if ctx.pos_index is None:
        idx: dict[str, set[str]] = {}
        for s in ctx.sentences.values():
            for t in s.tokens:
                pos = UPOS_TO_POS.get(t.upos)
                if pos:
                    idx.setdefault(t.lem.lower(), set()).add(pos)
        ctx.pos_index = idx
    return ctx.pos_index


class DefinitionLeakValidator:
    """Gra 3. Odrzuca definicję, w której jest odpowiedź: (1) forma dokładna, (2) fleksyjna (lematyzacja spaCy + morphy WordNet,
    BEZ stemmera), (3) derywacyjna (Porter / Snowball / reguła końcówek — osobno od fleksji). Sprawdza też dystraktory:
    ta sama część mowy, różne od lematu, nie z pola synonimów celu (wspólny synset w WordNet), bez wycieku względem celu."""

    name, version = "definition-leak", 1

    def leak(self, definition: str, lemma: str, pos: str, surface_forms: set[str], nlp=None) -> dict | None:
        wn, target = wordnet(), lemma.lower()
        doc = nlp(definition) if nlp is not None else None
        toks = [(t.text.lower(), (t.lemma_ or "").lower()) for t in doc if t.is_alpha] if doc is not None else [(w.lower(), "") for w in _WORD.findall(definition)]
        for w, spacy_lemma in toks:  # 1) forma dokładna
            if w == target or w in surface_forms:
                return {"type": "exact", "word": w, "by": "porównanie form powierzchniowych"}
        for w, spacy_lemma in toks:  # 2) forma fleksyjna: tylko lematyzacja
            cands = {spacy_lemma} | {b for p in POS_NAMES for b in wn.bases(w, p)}
            if target in cands:
                how = f"lematyzacja spaCy: {w} → {spacy_lemma}" if spacy_lemma == target else f"reguły fleksji WordNet: {w} → {target}"
                return {"type": "inflectional", "word": w, "by": how}
        for w, spacy_lemma in toks:  # 3) forma derywacyjna: stemmery niezależne od fleksji
            cands = {w, spacy_lemma} | {b for p in POS_NAMES for b in wn.bases(w, p)}
            cands.discard("")
            for c in sorted(cands):
                if c == target or len(c) < MIN_STEM:
                    continue
                for kind in ("porter", "snowball"):
                    a, b = _stem(kind, c), _stem(kind, target)
                    if a == b and len(a) >= MIN_STEM:
                        return {"type": "derivational", "word": w, "by": f"stemmer {kind.capitalize()}: {c} → {a}, {target} → {b}"}
                a, b = _deriv_key(c), _deriv_key(target)
                if a == b and len(a) >= MIN_STEM:
                    return {"type": "derivational", "word": w, "by": f"końcówki derywacyjne: {c} → {a}, {target} → {b}"}
        return None

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        wn = wordnet()
        lemma, pos = str(item["lemma"]).lower(), item["pos"]
        if not str(item.get("def", "")).strip():
            return ValidationResult(False, ["pusta definicja"])
        s = ctx.sentences.get(item.get("sentence_id"))
        surface = set()
        if s is not None:
            surface = {_core(t.t) for t in s.tokens if t.lem.lower() == lemma}
        nlp = ctx.nlp if ctx.nlp is not None else _default_nlp()
        found = self.leak(str(item["def"]), lemma, pos, surface, nlp)
        reasons: list[str] = []
        detail: dict = {}
        if found:
            detail["leak"] = found
            reasons.append(f"wyciek ({found['type']}): „{found['word']}” — {found['by']}")
        dist = [str(d["w"]).strip().lower() for d in item.get("dist", [])]
        if len(dist) != 3 or len(set(dist)) != 3:
            reasons.append("dystraktory: potrzebne 3 różne")
        syn = wn.synonyms(lemma, pos)
        target_senses = set(wn.senses(lemma, pos))
        for w in dist:
            if w == lemma:
                reasons.append(f"dystraktor „{w}” = lemat")
                continue
            bases = wn.bases(w, pos)
            if not (bases or pos in _pool_pos(ctx).get(w, set())):
                known = wn.known_pos(w) | _pool_pos(ctx).get(w, set())
                reasons.append(f"dystraktor „{w}”: " + (f"inna część mowy ({'/'.join(sorted(known))})" if known else "nieznany — nie da się sprawdzić części mowy"))
                continue
            if w in syn or any(set(wn.senses(b, pos)) & target_senses for b in bases):
                reasons.append(f"dystraktor „{w}” jest w polu synonimów celu (wspólny synset)")
            elif self.leak(w, lemma, pos, set(), None) is not None:  # dystraktor spokrewniony słowotwórczo z celem
                reasons.append(f"dystraktor „{w}” spokrewniony z celem")
        return ValidationResult(not reasons, reasons, detail)


# ---------------------------------------------------------------------------------------------
# Gra 4: Podstawienie
# ---------------------------------------------------------------------------------------------
# Decyzja: zadanie jest dobre, gdy zdanie po podstawieniu NIE jest równie poprawne jak oryginał.
REL_MIN = 1  # DO KALIBRACJI: podstawienie pokrewne znaczeniowo (WordNet, poziom >= REL_MIN) wymaga oceny kontekstu; niepowiązane = nie pasuje
SENSES_K = 5  # DO KALIBRACJI: ile pierwszych sensów każdego słowa bierzemy pod uwagę
# Przewaga dopasowania podstawienia nad oryginałem, po odjęciu częstości samych słów: lift = [lp(zdanie_sub) − lp(zdanie_orig)] −
# [lp(sub) − lp(orig)] (log-prawdopodobieństwa modelu językowego). lift > LIFT_MIN => sub pasuje do kontekstu co najmniej tak jak orig
# => zdanie równie poprawne => odrzucamy. DO KALIBRACJI: próg leży między najbliższymi punktami złotego zbioru (0,07 oraz −1,19).
LIFT_MIN = -0.6
LIFT_MAX: float | None = None  # górny próg „sub pasuje podejrzanie lepiej” — wyłączony; patrz README/raport (dopasowanie do 2 punktów)
FIT_MODEL = "distilbert/distilgpt2"
WINDOW = 4  # okno (w tokenach) szukania składników wyrażeń wielowyrazowych WordNet wokół podmienianego słowa


class CausalLMFit:
    """Ocena dopasowania słowa do kontekstu małym modelem językowym (CPU, deterministycznie). Ładowany leniwie."""

    def __init__(self, model: str = FIT_MODEL) -> None:
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        self.model_name = model
        self.torch = torch
        self.tok = AutoTokenizer.from_pretrained(model)
        self.model = AutoModelForCausalLM.from_pretrained(model).eval()
        self._cache: dict[str, float] = {}

    def logprob(self, text: str) -> float:
        if text not in self._cache:
            ids = self.tok(self.tok.bos_token + text, return_tensors="pt").input_ids
            with self.torch.no_grad():
                loss = self.model(ids, labels=ids).loss.item()
            self._cache[text] = -loss * (ids.shape[1] - 1)
        return self._cache[text]

    def lift(self, sentence_orig: str, sentence_sub: str, orig: str, sub: str) -> float:
        lp = self.logprob
        return (lp(sentence_sub) - lp(sentence_orig)) - (lp(" " + sub.lower()) - lp(" " + orig.lower()))


_scorer_cache: dict = {}
_scorer_lock = threading.Lock()  # wstępne ładowanie w wątku tła (batch_run) + pierwsze użycie = jedno ładowanie


def default_fit_scorer():
    """Domyślny skaler dopasowania albo None (brak transformers/modelu lub EG_FIT_MODEL=off)."""
    with _scorer_lock:
        return _default_fit_scorer_unlocked()


def _default_fit_scorer_unlocked():
    if "s" not in _scorer_cache:
        name = os.environ.get("EG_FIT_MODEL", FIT_MODEL)
        try:
            _scorer_cache["s"] = None if name.lower() == "off" else CausalLMFit(name)
        except Exception:  # noqa: BLE001 — brak biblioteki, sieci albo modelu
            _scorer_cache["s"] = None
    return _scorer_cache["s"]


def substituted_texts(sentence, token_index: int, orig: str, sub: str) -> tuple[str, str] | None:
    """(zdanie oryginalne, zdanie z podstawieniem) jako czysty tekst; podmienia dokładnie ten token (n-te wystąpienie)."""
    text = sentence.text.replace("_", "")
    n = sum(1 for t in sentence.tokens[:token_index] if _core(t.t) == orig.lower())
    matches = list(re.finditer(r"(?<![A-Za-z'])" + re.escape(orig) + r"(?![A-Za-z'])", text, re.IGNORECASE))
    if n >= len(matches):
        return None
    m = matches[n]
    new = sub[0].upper() + sub[1:] if m.group()[0].isupper() else sub
    return text, text[: m.start()] + new + text[m.end() :]


def idiom_break(sentence, token_index: int, lemma: str, sub_lemma: str) -> str | None:
    """Wyrażenie wielowyrazowe z WordNet, którego składnikiem jest podmieniane słowo, a pozostałe składniki (co najmniej jeden
    treściowy) stoją w oknie wokół niego (np. „strike … dumb” → strike_dumb): podstawienie rozbija utartą kolokację."""
    wn = wordnet()
    toks = sentence.tokens
    around = set()
    for k in range(max(0, token_index - WINDOW), min(len(toks), token_index + WINDOW + 1)):
        if k != token_index:
            around |= {_core(toks[k].t), toks[k].lem.lower()}
    for rest in wn.mwe.get(lemma.lower(), []):
        if all(r in around for r in rest) and any(r not in _STOP for r in rest):
            expr = " ".join((lemma.lower(), *rest))
            if sub_lemma.lower() not in rest:
                return expr
    return None


# --- Podstawienie @2 (03.12.2026, uwaga Marcina U007: „months” -> „weeks” przeszło, choć zdanie dalej było poprawne) ---------
# Zasada: podstawione słowo ma czynić zdanie WYRAŹNIE niespójnym / niedorzecznym (zła kategoria znaczeniowa), a nie tylko
# zmieniać szczegół. Odrzucamy więc (niezależnie od oceny modelu): słowa pokrewne w WordNet (synonimy, nad-/podrzędne,
# rodzeństwo — poziom >= REL_SAME), wspólną wąską klasę (jednostki czasu i miary, dni, miesiące, pory roku, kolory, liczby,
# kierunki, krewni, części ciała, posiłki), antonimy i pary z przeczeniem (happy/unhappy), oraz zadania, w których model sam
# pisze w „why”, że zdanie jest nadal poprawne. Słowa niepowiązane przechodzą, chyba że model językowy oceni, że pasują do
# kontekstu co najmniej tak jak oryginał (lift > LIFT_MIN) — wtedy zdanie nie jest „wyraźnie niedorzeczne”.
REL_SAME = 1  # poziom relation(): 1 = rodzeństwo / drugi stopień, 2 = bezpośrednie nad-/podrzędne, 3 = synonimy
_NARROW_ANCHORS = (  # (lemat WordNet, numer sensu od 0) — wspólny przodek z tej listy = ta sama wąska klasa
    ("time_unit", 0), ("time_period", 0), ("calendar_month", 0), ("day_of_the_week", 0), ("calendar_day", 0),
    ("unit_of_measurement", 0), ("chromatic_color", 0), ("color", 0), ("season", 0), ("season", 1), ("compass_point", 0),
    ("relative", 0), ("body_part", 0), ("meal", 0), ("digit", 0), ("integer", 0), ("number", 0), ("number", 1),
)
# szersze kategorie (zamiana w obrębie kategorii zwykle zostawia sensowne zdanie: horse -> cow, doctor -> farmer, tea -> milk);
# sprawdzane tylko dla PIERWSZEGO (dominującego) sensu obu słów, żeby rzadkie sensy nie łączyły słów z różnych kategorii
_CATEGORY_ANCHORS = (
    ("animal", 0), ("person", 0), ("food", 0), ("food", 1), ("beverage", 0), ("furniture", 0), ("conveyance", 0),
    ("building", 0), ("dwelling", 0), ("plant", 1), ("tree", 0), ("flower", 0), ("clothing", 0), ("body_of_water", 0),
    ("feeling", 0), ("tableware", 0), ("tool", 0),
)
_NARROW_WORDS = {  # przymiotniki/liczebniki (WordNet nie ma dla nich hierarchii) i słowa spoza hierarchii rzeczowników
    "liczba": set("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen "
                  "seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million "
                  "first second third fourth fifth sixth seventh eighth ninth tenth last dozen score couple".split()),
    "kolor": set("red blue green yellow white black brown grey gray pink purple orange golden silver scarlet crimson violet "
                 "auburn ginger".split()),
    "czas": set("second minute hour day week fortnight month year decade century morning afternoon evening night noon "
                "midnight dawn dusk today tomorrow yesterday spring summer autumn fall winter".split()),
    "dzień/miesiąc": set("monday tuesday wednesday thursday friday saturday sunday january february march april may june july "
                         "august september october november december".split()),
    "kierunek": set("north south east west northern southern eastern western left right up down".split()),
}
_ANTONYMS = [tuple(p.split("/")) for p in (
    "big/small large/small big/little large/little long/short tall/short high/low old/young old/new good/bad hot/cold "
    "warm/cool warm/cold early/late happy/sad fast/slow quick/slow rich/poor light/dark light/heavy open/closed open/shut "
    "first/last wet/dry clean/dirty easy/hard easy/difficult strong/weak full/empty thick/thin fat/thin wide/narrow "
    "deep/shallow loud/quiet loud/soft hard/soft right/wrong true/false alive/dead love/hate always/never often/seldom "
    "come/go give/take buy/sell push/pull begin/end start/finish win/lose laugh/cry remember/forget ask/answer "
    "before/after above/below inside/outside more/less most/least many/few much/little near/far beautiful/ugly "
    "pretty/plain kind/cruel brave/cowardly clever/stupid wise/foolish polite/rude day/night man/woman boy/girl "
    "husband/wife brother/sister mother/father son/daughter aunt/uncle morning/evening sunrise/sunset summer/winter"
).split()]
_NEG_PREFIX = ("un", "in", "im", "il", "ir", "dis", "non", "mis")
_WHY_STILL_OK = re.compile(
    r"(nadal|wciąż|dalej|również|też|także|równie|pozostaje|pozostanie|byłoby|jest)\W+(?:\w+\W+){0,3}?"
    r"(poprawn|sensown|naturaln|logiczn|gramatyczn|prawdopodobn|możliw)"
    r"|zmienia\W+(?:\w+\W+){0,2}?(liczb|szczeg|ilo|czas|okres|dług)"
    r"|still\W+(?:\w+\W+){0,3}?(correct|natural|grammatical|plausible|makes sense|sensible|fine)",
    re.IGNORECASE,
)


def _anchor_ids(wn, anchors=_NARROW_ANCHORS) -> set[int]:
    out = set()
    for lem, k in anchors:
        ids = wn.senses(lem, "noun")
        if k < len(ids):
            out.add(ids[k])
    return out


def _ancestors(wn, i: int, depth: int = 12) -> set[int]:
    acc, frontier = {i}, [i]
    for _ in range(depth):
        frontier = [h for x in frontier for h in wn.ss[x][2] if h not in acc]
        if not frontier:
            break
        acc.update(frontier)
    return acc


def narrow_class(wn, a: str, b: str, pos: str, k: int = 3) -> str | None:
    """Wspólna wąska klasa obu słów (np. „jednostka czasu”, „kolor”) albo None."""
    a, b = a.lower(), b.lower()
    for name, words in _NARROW_WORDS.items():
        if a in words and b in words:
            return name
    if pos != "noun":
        return None
    def closure(w: str, kk: int) -> set[int]:
        return set().union(set(), *(_ancestors(wn, i) for i in wn.senses(w, pos, kk)))

    common = closure(a, k) & closure(b, k) & _anchor_ids(wn)
    if not common:
        common = closure(a, 1) & closure(b, 1) & _anchor_ids(wn, _CATEGORY_ANCHORS)
    if common:
        return wn.ss[min(common)][1][0].replace("_", " ")
    return None


def antonym_like(a: str, b: str) -> str | None:
    a, b = a.lower(), b.lower()
    for x, y in _ANTONYMS:
        if {a, b} == {x, y}:
            return f"antonimy ({x}/{y})"
    for p in _NEG_PREFIX:
        if a == p + b or b == p + a:
            return f"przeczenie przedrostkiem ({a}/{b})"
    return None


class SubstitutionCheckValidator:
    """Gra 4 (@2). Warstwy: (0) struktura i oznaczenie `bad` od modelu, „why” modelu mówiące, że zdanie jest nadal poprawne;
    (1) sub musi być słowem znanym WordNet-owi, tej samej części mowy, innym lematem niż orig; (2) ta sama wąska klasa
    (czas, miara, kolor, liczba, dzień, krewni…), antonim albo przeczenie => odrzucone; (3) związek znaczeniowy w WordNet
    (poziom >= REL_SAME: rodzeństwo, nad-/podrzędne, synonimy) => ta sama kategoria => odrzucone; (4) niepowiązane: ocena
    dopasowania do kontekstu modelem językowym — sub pasuje co najmniej tak jak orig (lift > LIFT_MIN) => zdanie nie jest
    wyraźnie niedorzeczne => odrzucone. Bez modelu niepowiązane przechodzą (WordNet: inna kategoria znaczeniowa)."""

    name, version = "substitution-check", 2

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        wn = wordnet()
        pos, orig, sub = item["pos"], str(item["orig"]), str(item["sub"]).strip()
        lemma = str(item["lemma"]).lower()
        if not wn.covers(pos):
            return ValidationResult(False, [f"część mowy „{pos}” poza zakresem walidatora (noun/verb/adj/adv)"])
        if item.get("bad"):
            return ValidationResult(False, ["model oznaczył podstawienie jako poprawne (bad=true)"], {"bad": True})
        why = str(item.get("why", ""))
        if _WHY_STILL_OK.search(why):
            return ValidationResult(False, [f"model w „why” stwierdza, że zdanie jest nadal poprawne: {why[:120]!r}"], {"bad": True})
        if not sub or " " in sub:
            return ValidationResult(False, ["sub: oczekiwane jedno słowo"])
        s = ctx.sentences.get(item["sentence_id"])
        ti = item["token_index"]
        if s is None or not 0 <= ti < len(s.tokens) or _core(s.tokens[ti].t) != orig.lower():
            return ValidationResult(False, ["token_index nie wskazuje słowa orig"])
        sub_bases = wn.bases(sub, pos)
        if not sub_bases:
            known = wn.known_pos(sub)
            why = f"sub „{sub}” ma inną część mowy ({'/'.join(sorted(known))})" if known else f"sub „{sub}” nieznany w WordNet"
            return ValidationResult(False, [why])
        if lemma in sub_bases or sub.lower() == orig.lower():
            return ValidationResult(False, ["sub to ta sama forma/lemat co orig"])
        for b in [sub.lower(), *sub_bases]:
            cls = narrow_class(wn, lemma, b, pos) or narrow_class(wn, orig, sub, pos) or antonym_like(lemma, b)
            if cls:
                return ValidationResult(False, [f"ta sama wąska klasa / zmiana szczegółu: {cls} ({orig} → {sub})"],
                                        {"bad": True, "narrow_class": cls})
        level, why_rel = max((wn.relation(lemma, b, pos, SENSES_K) for b in sub_bases), key=lambda r: r[0])
        detail = {"relation": why_rel, "relation_level": level}
        idiom = idiom_break(s, ti, lemma, sub_bases[0])
        if idiom:
            detail["idiom"] = idiom
        if level >= REL_SAME:
            return ValidationResult(False, [f"sub z tej samej kategorii znaczeniowej co orig ({why_rel}) — zdanie może być nadal sensowne"],
                                    {**detail, "bad": True})
        scorer = ctx.fit_scorer if ctx.fit_scorer is not None else default_fit_scorer()
        if scorer is None:
            return ValidationResult(True, [], detail)  # brak związku znaczeniowego: inna kategoria, zdanie traci sens
        pair = substituted_texts(s, ti, orig, sub)
        if pair is None:
            return ValidationResult(False, ["nie znaleziono tokenu w tekście zdania"], detail)
        lift = scorer.lift(pair[0], pair[1], orig, sub)
        detail["lift"] = round(lift, 2)
        if lift > LIFT_MIN:
            return ValidationResult(False, [f"sub pasuje do kontekstu (lift {lift:.2f} > {LIFT_MIN}) — zdanie nie jest wyraźnie niedorzeczne"],
                                    {**detail, "bad": True})
        return ValidationResult(True, [], detail)


REGISTRY: dict[str, GameValidator] = {
    "gap": GapAmbiguityValidator(),
    "scramble": ScrambleStructureValidator(),
    "definition": DefinitionLeakValidator(),
    "substitution": SubstitutionCheckValidator(),
}


def apply(game: str, item: dict, ctx: ValidationContext, registry: dict | None = None) -> dict:
    v = (registry or REGISTRY)[game]
    res = v.validate(item, ctx)
    item["validated"] = res.ok
    item["validator"] = f"{v.name}@{v.version}"
    if "leak" in res.detail:  # kontrakt: leak = {type, word, by} albo null
        item["leak"] = res.detail["leak"]
    if res.detail.get("bad"):  # walidator stwierdził, że zdanie po podstawieniu jest nadal poprawne
        item["bad"] = True
    return item
