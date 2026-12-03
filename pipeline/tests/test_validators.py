"""Testy walidatorów gier 3 i 4 (definition-leak@1, substitution-check@2) na złotym zbiorze z zamrożonego mockupu
(docs/mockup/utrwalanie.html: G3 — 12 definicji, G4 — 8 podstawień), plus testy jednostkowe warstw.

Złoty zbiór jest MAŁY (12 i 8 przykładów, wszystkie z jednej książki): liczby precyzji/trafności niżej opisują zgodność z
mockupem, nie jakość ogólną. Progi walidatora podstawienia leżą między najbliższymi punktami tego zbioru (DO KALIBRACJI).
"""

from __future__ import annotations

import json
import re
import types
from pathlib import Path

import pytest

import eg_pipeline.validators as V

MOCKUP = Path(__file__).resolve().parents[2] / "docs" / "mockup" / "utrwalanie.html"


def _js_to_json(s: str) -> str:
    """Literał obiektu JS (klucze bez cudzysłowów) → JSON; cudzysłowy w napisach są respektowane."""
    out, i, n = [], 0, len(s)
    while i < n:
        c = s[i]
        if c == '"':
            j = i + 1
            while s[j] != '"':
                j += 2 if s[j] == "\\" else 1
            out.append(s[i : j + 1])
            i = j + 1
        elif c.isalpha() or c == "_":
            j = i
            while j < n and (s[j].isalnum() or s[j] == "_"):
                j += 1
            k = j
            while k < n and s[k] == " ":
                k += 1
            out.append(f'"{s[i:j]}"' if k < n and s[k] == ":" else s[i:j])
            i = j
        else:
            out.append(c)
            i += 1
    return "".join(out)


def _grab(name: str) -> list[dict]:
    html = MOCKUP.read_text(encoding="utf8")
    return json.loads(_js_to_json(re.search(r"const %s = (\[.*?\n\]);" % name, html, re.S).group(1)))


@pytest.fixture(scope="module")
def G3():
    return _grab("G3")


@pytest.fixture(scope="module")
def G4():
    return _grab("G4")


def make_sentence(nlp, text: str):
    doc = nlp(text)
    toks = [types.SimpleNamespace(t=t.text, lem=t.lemma_.lower(), upos=t.pos_) for t in doc]
    return types.SimpleNamespace(text=text, tokens=toks)


def make_item(sent, sid: str, orig: str, lemma: str, pos: str, sub: str, bad: bool = False) -> dict:
    ti = next(i for i, t in enumerate(sent.tokens) if t.t.lower() == orig.lower())
    return {"sentence_id": sid, "token_index": ti, "lemma": lemma, "pos": pos, "orig": orig, "sub": sub, "bad": bad}


class FakeFit:
    def __init__(self, lift: float) -> None:
        self._lift, self.calls = lift, 0

    def lift(self, *a) -> float:
        self.calls += 1
        return self._lift


@pytest.fixture(scope="module")
def fit():
    s = V.default_fit_scorer()
    if s is None:
        pytest.skip("brak transformers/modelu dopasowania kontekstu (EG_FIT_MODEL) — testy z modelem pominięte")
    return s


# --- gra 3: Definicja ----------------------------------------------------------------------------
LEAK_KIND = {"forma dokładna": "exact", "forma fleksyjna": "inflectional", "forma derywacyjna": "derivational"}


def _run_g3(G3, nlp, pool_pos=None):
    out = []
    for it in G3:
        ctx = V.ValidationContext({}, nlp=nlp, pos_index=pool_pos)
        item = {"sentence_id": "x", "lemma": it["lemma"], "pos": it["pos"], "def": it["def"], "dist": it["dist"], "leak": None}
        out.append((it, V.apply("definition", item, ctx)))
    return out


def test_g3_gold_leaks_detected_with_correct_type(G3, nlp):
    leaks = [(it, r) for it, r in _run_g3(G3, nlp) if it["leak"]]
    assert {it["lemma"] for it, _ in leaks} == {"gaze", "imagine", "splendor"}
    for it, r in leaks:
        assert r["validated"] is False
        assert r["leak"]["type"] == LEAK_KIND[it["leak"]["type"]]
        assert r["leak"]["word"] == it["leak"]["word"]
        assert r["validator"] == "definition-leak@1"


def test_g3_gold_precision_recall_with_chapter_pool_pos(G3, nlp):
    # POS dystraktorów bierzemy jak w pipeline: z puli rozdziału (spaCy). „nodding” to w mockupie rzeczownik z rozdziału.
    pool = {"nodding": {"noun"}}
    res = _run_g3(G3, nlp, pool)
    gold_ok = [it["leak"] is None for it, _ in res]
    pred_ok = [r["validated"] for _, r in res]
    tp = sum(g and p for g, p in zip(gold_ok, pred_ok))
    precision = tp / max(1, sum(pred_ok))
    recall = tp / sum(gold_ok)
    assert (precision, recall) == (1.0, 1.0), (precision, recall)
    assert sum(1 for it, r in res if it["leak"] and not r["validated"]) == 3  # wycieki: 3/3


def test_g3_wordnet_only_pos_is_stricter_than_chapter_pool(G3, nlp):
    """Ograniczenie: sama WordNet nie zna „nodding” jako rzeczownika → bez puli rozdziału 1 z 9 poprawnych jest odrzucona."""
    res = {it["lemma"]: r for it, r in _run_g3(G3, nlp)}
    rejected = [k for k, r in res.items() if not r["validated"]]
    assert sorted(rejected) == ["bloom", "gaze", "imagine", "splendor"]


@pytest.mark.parametrize(
    "definition,lemma,kind",
    [
        ("To gaze at something.", "gaze", "exact"),
        ("To look at something that is being gazed at.", "gaze", "inflectional"),
        ("Having many imaginations.", "imagine", "derivational"),
        ("Brightness of a splendid thing.", "splendor", "derivational"),
        ("A child who has lost both parents.", "orphan", None),
        ("The state of being alone and quiet.", "silence", None),
    ],
)
def test_leak_types(nlp, definition, lemma, kind):
    got = V.DefinitionLeakValidator().leak(definition, lemma, "noun", set(), nlp)
    assert (got["type"] if got else None) == kind


def test_inflectional_detection_has_no_stemmer_false_positive(nlp):
    # „universal” i „university” mają ten sam rdzeń Portera, ale to nie fleksja; „imagining” → imagine to fleksja
    v = V.DefinitionLeakValidator()
    assert v.leak("relating to the university", "universe", "noun", set(), nlp)["type"] == "derivational"
    assert v.leak("what you are imagining now", "imagine", "verb", set(), nlp)["type"] == "inflectional"
    assert V._stem("porter", "splendid") != V._stem("porter", "splendor")  # Porter sam nie wystarcza (mockup zakładał inaczej)


def test_surface_form_from_sentence_counts_as_exact(nlp):
    s = make_sentence(nlp, "She was gorgeously dressed.")
    item = {"sentence_id": "s", "lemma": "dress", "pos": "verb", "def": "Having on gorgeously dressed clothes", "leak": None,
            "dist": [{"w": "build", "src": "current_chapter"}, {"w": "extend", "src": "current_chapter"}, {"w": "conceal", "src": "current_chapter"}]}
    r = V.DefinitionLeakValidator().validate(item, V.ValidationContext({"s": s}, nlp=nlp))
    assert not r.ok and r.detail["leak"]["word"] == "dressed"


def test_distractor_rules(nlp):
    base = {"sentence_id": "x", "lemma": "gloom", "pos": "noun", "def": "Partial darkness.", "leak": None}
    ok = [{"w": w, "src": "general_list"} for w in ("table", "river", "idea")]
    v = V.DefinitionLeakValidator()
    ctx = V.ValidationContext({}, nlp=nlp)

    def reasons(w):
        return " ".join(v.validate({**base, "dist": [{"w": w, "src": "general_list"}] + ok[1:]}, ctx).reasons)

    assert v.validate({**base, "dist": ok}, ctx).ok
    assert "synonimów" in reasons("somberness")  # wspólny synset z „gloom”
    assert "inna część mowy (adv)" in reasons("quickly")
    assert "inna część mowy (adj)" in reasons("gloomy")
    assert "nieznany" in reasons("xqzvbn")
    assert "= lemat" in reasons("gloom")
    assert not v.validate({**base, "dist": ok[:2] + ok[:1]}, ctx).ok  # powtórzony dystraktor
    # dystraktor spokrewniony słowotwórczo z celem (invention / inventor)
    inv = {"sentence_id": "x", "lemma": "invention", "pos": "noun", "def": "A new device.", "leak": None}
    r = v.validate({**inv, "dist": [{"w": "inventor", "src": "general_list"}] + ok[1:]}, ctx)
    assert not r.ok and "spokrewniony" in r.reasons[0]


def test_apply_sets_leak_and_validator_name(nlp):
    item = {"sentence_id": "x", "lemma": "gaze", "pos": "verb", "def": "to gaze far", "leak": None,
            "dist": [{"w": w, "src": "current_chapter"} for w in ("assist", "extend", "conceal")]}
    out = V.apply("definition", item, V.ValidationContext({}, nlp=nlp))
    assert out["validated"] is False and out["leak"]["type"] == "exact" and out["validator"] == "definition-leak@1"


# --- gra 4: Podstawienie -------------------------------------------------------------------------
def _g4_items(G4, nlp):
    sents, items = {}, []
    for k, g in enumerate(G4):
        s = make_sentence(nlp, g["en"])
        sents[str(k)] = s
        items.append(make_item(s, str(k), g["orig"], g["lemma"], g["pos"], g["sub"]))
    return sents, items


def test_g4_mockup_same_field_items_rejected_by_v2(G4, nlp, fit):
    """@2 (U007): złoty zbiór mockupu to podstawienia z TEJ SAMEJ kategorii (strike/knock, sitting/perching, love/adore,
    brook/river…) — zdanie po podstawieniu bywa nadal sensowne (Marcin: „nie da się zgadnąć”). Żadne nie przechodzi."""
    sents, items = _g4_items(G4, nlp)
    ctx = V.ValidationContext(sents, nlp=nlp, fit_scorer=fit)
    for g, it in zip(G4, items):
        r = V.apply("substitution", dict(it), ctx)
        assert r["validator"] == "substitution-check@2"
        assert r["validated"] is False, (g["orig"], g["sub"])


SUB_CASES = [  # (zdanie, orig, lemat, pos, sub, oczekiwane validated)
    ("I've only been in it four months, but that was enough.", "months", "month", "noun", "weeks", False),  # U007
    ("I've only been in it four months, but that was enough.", "months", "month", "noun", "years", False),
    ("I've only been in it four months, but that was enough.", "months", "month", "noun", "spoons", True),
    ("She poured the tea into the cups.", "tea", "tea", "noun", "coffee", False),
    ("She poured the tea into the cups.", "tea", "tea", "noun", "ladder", True),
    ("He had a red handkerchief.", "red", "red", "adj", "blue", False),
    ("He was a big man.", "big", "big", "adj", "small", False),
    ("He drove the horse home.", "horse", "horse", "noun", "cow", False),
    ("It was on Monday that she came.", "Monday", "monday", "noun", "Friday", False),
    ("Her mother was angry.", "mother", "mother", "noun", "aunt", False),
    ("Her mother was angry.", "mother", "mother", "noun", "teapot", True),
    ("She raised her hand slowly.", "hand", "hand", "noun", "foot", False),
    ("Matthew walked to the barn.", "walked", "walk", "verb", "melted", True),
]


@pytest.mark.parametrize("text,orig,lemma,pos,sub,ok", SUB_CASES)
def test_substitution_v2_requires_absurd_sentence(nlp, text, orig, lemma, pos, sub, ok):
    s = make_sentence(nlp, text)
    item = make_item(s, "a", orig, lemma, pos, sub)
    r = V.SubstitutionCheckValidator().validate(item, V.ValidationContext({"a": s}, nlp=nlp, fit_scorer=FakeFit(-5.0)))
    assert r.ok is ok, (orig, sub, r.reasons)


def test_substitution_v2_rejects_why_saying_still_correct(nlp):
    s = make_sentence(nlp, "Her mother was angry.")
    item = make_item(s, "a", "mother", "mother", "noun", "teapot")
    ctx = V.ValidationContext({"a": s}, nlp=nlp, fit_scorer=FakeFit(-5.0))
    for why in ("Zamiana na 'weeks' zmienia liczbę, ale zdanie nadal jest poprawne i naturalne.",
                "Zdanie z 'flowers' jest nadal poprawne gramatycznie.", "The sentence is still correct."):
        r = V.apply("substitution", {**item, "why": why}, ctx)
        assert r["validated"] is False and r["bad"] is True, why
    assert V.SubstitutionCheckValidator().validate({**item, "why": "Czajnik nie może się złościć."}, ctx).ok


def test_substitution_v2_language_model_layer(nlp, monkeypatch):
    s = make_sentence(nlp, "The dog barked at the mailman.")
    sents = {"a": s}
    base = make_item(s, "a", "dog", "dog", "noun", "idea")
    v = V.SubstitutionCheckValidator()
    # niepowiązane, model mówi „pasuje wyraźnie gorzej” → dobre
    fake = FakeFit(-4.0)
    r = v.validate(base, V.ValidationContext(sents, nlp=nlp, fit_scorer=fake))
    assert r.ok and fake.calls == 1 and r.detail["relation_level"] == 0
    # niepowiązane, ale model mówi „pasuje równie dobrze” → zdanie nie jest wyraźnie niedorzeczne → odrzucone, bad
    item = V.apply("substitution", dict(base), V.ValidationContext(sents, nlp=nlp, fit_scorer=FakeFit(5.0)))
    assert item["validated"] is False and item["bad"] is True
    # próg: dokładnie na progu przechodzi (odrzuca lift > LIFT_MIN)
    assert v.validate(base, V.ValidationContext(sents, nlp=nlp, fit_scorer=FakeFit(V.LIFT_MIN))).ok
    # pokrewne (puppy) odrzucone bez pytania modelu
    fake = FakeFit(-9.0)
    rr = v.validate({**base, "sub": "puppy"}, V.ValidationContext(sents, nlp=nlp, fit_scorer=fake))
    assert not rr.ok and rr.detail["bad"] and fake.calls == 0
    # bez modelu: niepowiązane przechodzą (inna kategoria w WordNet), pokrewne nie
    monkeypatch.setattr(V, "default_fit_scorer", lambda: None)
    ctx0 = V.ValidationContext(sents, nlp=nlp)
    assert v.validate(base, ctx0).ok and not v.validate({**base, "sub": "puppy"}, ctx0).ok


def test_substitution_structural_rejections(nlp):
    s = make_sentence(nlp, "She quickly opened the door.")
    sents = {"a": s}
    ctx = V.ValidationContext(sents, nlp=nlp, fit_scorer=FakeFit(-9.0))
    v = V.SubstitutionCheckValidator()
    base = make_item(s, "a", "opened", "open", "verb", "baked")
    assert v.validate(base, ctx).ok
    assert "bad=true" in v.validate({**base, "bad": True}, ctx).reasons[0]
    assert not v.validate({**base, "sub": "closed"}, ctx).ok  # antonim — zmienia szczegół, zdanie sensowne
    assert not v.validate({**base, "sub": "xqzvbn"}, ctx).ok  # nieznane słowo nie może być „niepasującym”
    assert "inną część mowy" in v.validate({**base, "sub": "idea"}, ctx).reasons[0]
    assert not v.validate({**base, "sub": "opens"}, ctx).ok  # ten sam lemat
    assert not v.validate({**base, "sub": "two words"}, ctx).ok
    assert not v.validate({**base, "orig": "closed"}, ctx).ok  # token_index nie wskazuje orig
    assert not v.validate({**base, "sentence_id": "zz"}, ctx).ok


def test_wordnet_index_and_morphology():
    wn = V.wordnet()
    assert wn.bases("sitting", "verb") == ["sit"] and wn.bases("children", "noun") == ["child"]
    assert wn.relation("love", "adore", "verb")[0] == 2 and wn.relation("brook", "river", "noun")[0] == 1
    assert wn.relation("dog", "idea", "noun")[0] == 0
    assert wn.relation("big", "large", "adj")[0] >= 2
    assert "strike dumb" in {" ".join(("strike", *r)) for r in wn.mwe["strike"]}
    assert (V.DATA_DIR / "WORDNET-LICENSE.txt").read_text(encoding="utf8").count("Princeton University") >= 1


def test_registry_versions():
    assert (V.REGISTRY["definition"].name, V.REGISTRY["definition"].version) == ("definition-leak", 1)
    assert (V.REGISTRY["substitution"].name, V.REGISTRY["substitution"].version) == ("substitution-check", 2)
