"""phrase-filter@1 (uwagi Marcina U035/U036, 04.12.2026): fraza = utrwalone wyrażenie w minimalnej formie.

Wspólne przypadki z danymi książek 11 i 45 (`artifact-kokoro/test/fixtures/phrase-cases.json`) sprawdza też Playwright
(`artifact-kokoro/test/phrase.spec.cjs`) na porcie w `eg-core.js` — obie implementacje muszą dać ten sam wynik."""

import json
from pathlib import Path

import pytest

from eg_pipeline.annotate import annotate_sentences
from eg_pipeline.enrich import BookState, _apply_sentence
from eg_pipeline.phrase_filter import FILTER_VERSION, glossed, judge
from eg_pipeline.prompts import PROMPT_VERSION, PROMPT_VERSION_LITE, SYSTEM_SENTENCES, SYSTEM_SENTENCES_LITE
from eg_pipeline.segment import SentenceRec

CASES = json.loads((Path(__file__).resolve().parents[2] / "artifact-kokoro/test/fixtures/phrase-cases.json").read_text("utf-8"))


def _t(t, lem, upos, gl=""):
    return {"t": t, "lem": lem, "upos": upos, "gl": gl}


@pytest.mark.parametrize("c", CASES["cases"], ids=lambda c: f"{c['book']}:{c['key']}")
def test_shared_cases(c):
    assert CASES["version"] == FILTER_VERSION
    r = judge(c["key"], c["toks"], c["gl"], c["ctx"])
    assert r == c["expect"]


def test_u035_span_trimmed_to_key():
    toks = [_t("change", "change", "VERB", "zmieniać"), _t("the", "the", "DET"), _t("subject", "subject", "NOUN", "temat; przedmiot"),
            _t("of", "of", "ADP"), _t("conversation.", "conversation", "NOUN", "rozmowa")]
    r = judge("change the subject", toks, "zmienić temat", "zmienić temat")
    assert r == {"keep": True, "a": 0, "b": 2, "reason": "trim"}  # idiom zostaje, „of conversation” poza frazą


def test_u036_manner_group_rejected():
    toks = [_t("in", "in", "ADP"), _t("a", "a", "DET"), _t("low", "low", "ADJ", "niski; cichy"),
            _t("trembling", "tremble", "VERB", "drżeć"), _t("voice,", "voice", "NOUN", "głos")]
    r = judge("in a low voice", toks, "cichym głosem", "cichym głosem")
    assert not r["keep"] and r["reason"] == "manner"


@pytest.mark.parametrize("key,toks,gl", [
    ("at once", [_t("at", "at", "ADP"), _t("once", "once", "ADV", "raz")], "od razu"),
    ("look about", [_t("look", "look", "VERB", "patrzeć"), _t("about", "about", "ADP")], "rozglądać się"),
    ("make up one's mind", [_t("made", "make", "VERB", "robić"), _t("up", "up", "ADP"), _t("my", "my", "PRON"),
                            _t("mind", "mind", "NOUN", "umysł")], "postanowić"),
    ("high time", [_t("high", "high", "ADJ", "wysoki"), _t("time", "time", "NOUN", "czas")], "najwyższy czas"),
    ("as red as a beet", [_t("as", "as", "ADV"), _t("red", "red", "ADJ", "czerwony"), _t("as", "as", "ADP"),
                          _t("a", "a", "DET"), _t("beet", "beet", "NOUN", "burak")], "czerwony jak burak"),
])
def test_idioms_and_phrasal_verbs_stay(key, toks, gl):
    r = judge(key, toks, gl)
    assert r["keep"] and r["reason"] == ""


@pytest.mark.parametrize("key,toks,gl,why", [
    ("poor child", [_t("poor", "poor", "ADJ", "biedny"), _t("child;", "child", "NOUN", "dziecko")], "biedne dziecko", "free"),
    ("saucer of milk", [_t("saucer", "saucer", "NOUN", "spodek"), _t("of", "of", "ADP"), _t("milk", "milk", "NOUN", "mleko")],
     "spodek mleka", "free"),
    ("like a candle", [_t("like", "like", "ADP"), _t("a", "a", "DET"), _t("candle.", "candle", "NOUN", "świeca")], "jak świeca", "simile"),
    ("as she spoke", [_t("as", "as", "SCONJ"), _t("she", "she", "PRON"), _t("spoke.", "speak", "VERB", "mówić")], "gdy mówiła", "pron"),
    ("in a soothing tone", [_t("in", "in", "ADP"), _t("a", "a", "DET"), _t("soothing", "soothe", "VERB", "koić"),
                            _t("tone", "tone", "NOUN", "ton")], "łagodnym tonem", "manner"),
])
def test_free_groups_rejected(key, toks, gl, why):
    r = judge(key, toks, gl)
    assert not r["keep"] and r["reason"] == why


def test_polish_stem_matching():
    assert glossed("niski; cichy", "cichym głosem") and glossed("głos", "cichym głosem")
    assert glossed("dobry", "dobre maniery") and glossed("pośpiech", "w wielkim pośpiechu")
    assert not glossed("wielki; świetny", "bardzo dużo")       # kwantyfikatory nie liczą się jako przekład słów
    assert not glossed("transakcja; umowa; wiele", "mnóstwo")  # „a great deal/many” zostaje wyrażeniem


@pytest.fixture()
def sents(nlp):
    return annotate_sentences([SentenceRec(1, 0, 1, "She would never give up the old fight.")], 45, nlp)


def test_apply_sentence_trims_and_rejects(sents):
    """Etap enrich: wynik modelu przechodzi przez filtr — przycięty zakres, odrzucona grupa trafia do ostrzeżeń."""
    s = sents[0]
    gi = next(i for i, t in enumerate(s.tokens) if t.t == "give")
    for t, gl in zip(s.tokens, ["ona", "", "nigdy", "dawać", "w górę", "", "stary", "walka"]):
        t.gl = gl
    st = BookState()
    e = {"id": s.sentence_id, "pl": "Nigdy nie porzuciłaby starej walki.", "words": [], "pairs": [],
         "phrases": [{"a": gi, "b": gi + 4, "label": "give up", "gl": "poddać się", "ctx": "porzuciłaby"},     # za szeroki zakres
                     {"a": gi + 3, "b": gi + 4, "label": "old fight", "gl": "stara walka", "ctx": "starej walki"}]}  # wolna grupa
    _apply_sentence(s, e, st)
    assert [p["label"] for p in st.phrases] == ["give up"]
    occ = st.phrases[0]["occurrences"][0]
    assert (occ["a"], occ["b"], occ["label"]) == (gi, gi + 1, "give up")
    assert [t.ph for t in s.tokens[gi + 2:]] == [None, None, None]
    assert any("old fight" in w and "free" in w for w in st.warnings)


def test_prompt_minimal_form_and_no_free_groups():
    assert PROMPT_VERSION == "enrich-v3.5" and PROMPT_VERSION_LITE == "enrich-lite-v5"
    for p in (SYSTEM_SENTENCES, SYSTEM_SENTENCES_LITE):
        flat = " ".join(p.split())
        assert "MINIMAL form" in flat and '"change the subject"' in flat
        assert '"in a low trembling voice"' in flat and "NEVER return ordinary word groups" in flat
