"""Uwagi Marcina z aplikacji (03.12.2026): U007 (Podstawienie months -> weeks), U008 (lemat „bloomi”), U009 („triangular”
z glosą „trójkąt”) oraz puste Luki (wszystkie odrzucone przez gap-ambiguity@2 w batchach 1–2 książki 45)."""

import json
import types

import pytest

from eg_pipeline import enrich as enrich_mod
from eg_pipeline.annotate import annotate_sentences
from eg_pipeline.config import LLMConfig
from eg_pipeline.ghbranch import merge_lexicon
from eg_pipeline.lexicon import Lexicon, clean_gloss, gloss_issue
from eg_pipeline.llm import LLMResponse
from eg_pipeline.posfix import fix_pos_lemma
from eg_pipeline.segment import SentenceRec


# --- U008 / U009: część mowy i lemat ---------------------------------------------------------------------------
@pytest.mark.parametrize("form,lem,upos,want", [
    ("bloomiest", "bloomi", "ADJ", ("bloomy", "ADJ")),  # U008: lemat ucięty przez spaCy
    ("triangular", "triangular", "NOUN", ("triangular", "ADJ")),  # U009: przymiotnik otagowany jako rzeczownik
    ("prettiest", "prettiest", "NOUN", ("pretty", "ADJ")),
    ("splendid", "splendid", "VERB", ("splendid", "ADJ")),
    ("perforce", "perforce", "VERB", ("perforce", "ADV")),
    ("happiest", "happy", "ADJ", ("happy", "ADJ")),
    ("brook", "brook", "NOUN", ("brook", "NOUN")),
    ("walked", "walk", "VERB", ("walk", "VERB")),
    ("soldier", "soldier", "NOUN", ("soldier", "NOUN")),  # -ier rzeczownika nie jest stopniowaniem
])
def test_fix_pos_lemma(form, lem, upos, want):
    assert fix_pos_lemma(form, lem, upos) == want


def test_annotate_applies_posfix(nlp):
    recs = [SentenceRec(1, 0, 1, "This Island is the bloomiest place."),
            SentenceRec(1, 0, 2, "Avonlea occupied a little triangular peninsula.")]
    a, b = annotate_sentences(recs, 45, nlp)
    bl = next(t for t in a.tokens if t.k == "bloomiest")
    tr = next(t for t in b.tokens if t.k == "triangular")
    assert (bl.lem, bl.upos, bl.pos_label) == ("bloomy", "ADJ", "przymiotnik")
    assert (tr.lem, tr.upos, tr.pos_label) == ("triangular", "ADJ", "przymiotnik")


# --- U009: forma glosy względem części mowy ----------------------------------------------------------------------
def test_gloss_form_check():
    assert gloss_issue("trójkąt", "ADJ", "triangular")  # U009
    assert gloss_issue("trójkątny", "ADJ", "triangular") is None
    assert gloss_issue("w kształcie trójkąta", "ADJ", "triangular") is None  # sens opisowy
    assert gloss_issue("rad; zadowolony", "ADJ", "glad") is None and gloss_issue("kilka", "ADJ", "few") is None
    assert gloss_issue("eteryczny; zwiewny", "VERB", "ethereal")
    assert gloss_issue("patrzeć; wyglądać", "VERB", "look") is None and gloss_issue("móc", "VERB", "can") is None
    assert gloss_issue("mdłości", "ADJ", "sickening")  # -ości to rzeczownik
    assert gloss_issue("koronkowy", "NOUN", "lacy") and gloss_issue("włosy; włos", "NOUN", "hair") is None
    assert gloss_issue("drzwi", "NOUN", "door") is None and gloss_issue("szybko", "ADV", "fast") is None
    # pojedyncze sensy innej części mowy są zdejmowane, reszta zostaje
    assert clean_gloss("prosty; zwyczajny; równina", "ADJ", "plain") == ("prosty; zwyczajny", None)
    assert clean_gloss("ubierać; sukienka", "VERB", "dress") == ("ubierać", None)
    assert clean_gloss("trójkąt", "ADJ", "triangular")[0] == ""


def test_lexicon_stale_entries_are_replaced_and_merged():
    lx = Lexicon({"merry|ADJ": {"gl": "karuzela"}, "run|VERB": {"gl": "biec"}})
    assert lx.stale("merry|ADJ") and not lx.stale("run|VERB")
    lx.add("run|VERB", "uciekać", replace=True)  # zgodny wpis zostaje
    lx.add("merry|ADJ", "wesoły", replace=True)
    assert lx.gl("run|VERB") == "biec" and lx.gl("merry|ADJ") == "wesoły" and lx.added == 0
    # wpis po naprawie zaakceptowany mimo heurystyki nie jest pytany drugi raz
    lx2 = Lexicon({"dunno|VERB": {"gl": "nie wiem", "checked": True}})
    assert not lx2.stale("dunno|VERB")
    # gałąź: poprawiona glosa zastępuje złą, dobra zostaje
    remote = {"version": 1, "entries": {"merry|ADJ": {"gl": "karuzela"}, "run|VERB": {"gl": "biec"}}}
    mine = {"entries": {"merry|ADJ": {"gl": "wesoły"}, "run|VERB": {"gl": "uciekać"}}}
    out = merge_lexicon(remote, mine)
    assert out["entries"]["merry|ADJ"]["gl"] == "wesoły" and out["entries"]["run|VERB"]["gl"] == "biec"
    assert merge_lexicon(remote, {"entries": {"run|VERB": {"gl": "x"}}}) is None


def test_lexicon_items_requeries_stale(nlp):
    s = annotate_sentences([SentenceRec(1, 0, 1, "It was a merry day.")], 45, nlp)[0]
    lx = Lexicon({"merry|ADJ": {"gl": "karuzela"}, "day|NOUN": {"gl": "dzień"}, "be|AUX": {"gl": "być"}})
    keys = {(lem, upos) for lem, upos, _ in enrich_mod.lexicon_items([s], lx)}
    assert ("merry", "ADJ") in keys and ("day", "NOUN") not in keys


class _FakeLLM:
    """Odpowiada na żądania słownika: najpierw glosa rzeczownikowa dla przymiotnika, w żądaniu naprawczym — poprawna."""

    model_version = "fake"

    def __init__(self):
        self.calls = []

    def complete(self, reqs):
        out = []
        for rq in reqs:
            p = json.loads(rq.user)
            self.calls.append(p)
            ans = {}
            for n, lem, upos, _ex in p["entries"]:
                if "rejected" in p:
                    ans[str(n)] = "trójkątny"
                else:
                    ans[str(n)] = {"triangular": "trójkąt", "peninsula": "półwysep"}.get(lem, "być")
            out.append(LLMResponse(rq.custom_id, json.dumps(ans, ensure_ascii=False)))
        return out


def test_lexicon_repair_request(nlp):
    items = [("triangular", "ADJ", "triangular"), ("peninsula", "NOUN", "peninsula")]
    rejected: dict = {}
    cfg = LLMConfig()
    reqs, parsers = enrich_mod.build_lexicon_requests(items, "c01", cfg, {}, rejected)
    llm = _FakeLLM()
    res = enrich_mod.run_json(llm, reqs, lambda rq, d: parsers[rq.custom_id](rq, d))
    assert res[reqs[0].custom_id] == {"peninsula|NOUN": "półwysep"} and rejected == {"triangular|ADJ": "trójkąt"}
    fixed, warns = enrich_mod.repair_lexicon(llm, cfg, items, rejected, "c01")
    assert fixed == {"triangular|ADJ": ("trójkątny", False)} and not warns
    assert llm.calls[-1]["rejected"] == {"0": "trójkąt"} and "WRONG part of speech" in llm.calls[-1]["note"]


# --- Luka: wybór 3 z 5 dystraktorów ---------------------------------------------------------------------------
class _Fit:
    def lift(self, so, ss, orig, sub):
        return 2.0 if sub in ("bedroom", "garden") else -5.0


def test_gap_picks_three_valid_distractors(nlp, monkeypatch):
    monkeypatch.setattr(enrich_mod, "default_fit_scorer", lambda: _Fit())
    import eg_pipeline.validators as V

    monkeypatch.setattr(V, "default_fit_scorer", lambda: _Fit())
    s = annotate_sentences([SentenceRec(1, 0, 1, "It looked like an unused parlor in the old house.")], 45, nlp)[0]
    i = next(k for k, t in enumerate(s.tokens) if t.k == "parlor")
    st = enrich_mod.BookState()
    data = {"gap": [{"sentence_id": s.sentence_id, "token_index": i,
                     "distractors": ["bedroom", "parlors", "kettle", "cloud", "spoon"]}]}
    enrich_mod.apply_games(data, [s], 1, st, {s.sentence_id: s}, nlp)
    g = st.games["gap"][0]
    assert [o["w"] for o in g["opts"]] == ["parlor", "kettle", "cloud", "spoon"]  # bedroom (pasuje), parlors (ta sama forma) odpadły
    assert g["validated"] is True and g["validator"] == "gap-ambiguity@2"


def test_prompt_gap_rule():
    from eg_pipeline import prompts

    g = prompts.SYSTEM_GAMES
    assert "give 5 distractors" in g and 'NOT "met"' in g
    assert enrich_mod.GAP_DISTRACTORS_ASKED == 5
