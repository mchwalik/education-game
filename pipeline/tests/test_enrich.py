import json

import pytest

from eg_pipeline.annotate import annotate_sentences
from eg_pipeline.config import LLMConfig
from eg_pipeline.enrich import BookState, EnrichError, enrich_chapter, enrich_sentences, is_content
from eg_pipeline.llm import LLMResponse, MockLLM
from eg_pipeline.segment import SentenceRec

TEXTS = [
    "Mrs. Rachel lived near a quiet brook.",
    "She would never give up the old fight.",
    "Matthew looked on and saw nothing at all.",
    "The orchard was in a bridal flush of bloom.",
    "Anne ferreted out the secret of the garden.",
    "Marilla said nothing about the great plan.",
    "Diana ran quickly down the long hill road.",
]


@pytest.fixture()
def sents(nlp):
    recs = [SentenceRec(1, 0, i + 1, t) for i, t in enumerate(TEXTS)]
    return annotate_sentences(recs, 45, nlp)


def run(sents, llm=None, cfg=None):
    st = BookState()
    llm = llm or MockLLM()
    cfg = cfg or LLMConfig(sentences_per_request=3, games_per_chapter=3)
    enrich_chapter(sents, 1, llm, cfg, st, {s.sentence_id: s for s in sents})
    return st, llm


def test_mock_fills_translation_gloss_and_ctx(sents):
    st, llm = run(sents)
    assert all(s.pl.startswith("[PL] ") for s in sents)
    for s in sents:
        for t in s.tokens:
            assert (t.gl is not None) == is_content(t)
    assert llm.usage.by_stage["enrich_sentences"]["requests"] == 3  # 7 zdań po 3


def test_phrase_from_seventh_sentence_and_token_ph(sents):
    st, _ = run(sents)
    assert len(st.phrases) == 1
    p = st.phrases[0]
    assert p["key"] == p["label"] and not p["key"].startswith("en:")
    assert p["occurrences"][0]["sentence_id"] == "g45:c01:s0007"
    assert [t.ph for t in sents[6].tokens[:4]] == [0, 0, 0, None]


def test_phrasal_pair_gets_gloss_on_both_tokens(sents):
    run(sents)
    s = sents[4]
    verb = next(t for t in s.tokens if t.prt)
    assert verb.prt["gl"].startswith("gl(") and all(t.prt is verb.prt for t in s.tokens if t.prt)


def test_games_items_and_validator_state(sents):
    st, _ = run(sents)
    g = st.games
    assert len(g["gap"]) == len(g["definition"]) == len(g["substitution"]) == len(g["scramble"]) == 3
    assert all(it["validated"] for it in g["gap"]) and {it["validator"] for it in g["gap"]} == {"gap-structure@1"}
    # gry 3 i 4: prawdziwe walidatory @1; atrapa modelu daje podstawienie `lemat-sub` (nieistniejące słowo) — walidator je odrzuca
    assert {it["validator"] for it in g["definition"]} == {"definition-leak@1"}
    assert {it["validator"] for it in g["substitution"]} == {"substitution-check@1"}
    assert not any(it["validated"] for it in g["substitution"])
    assert all(isinstance(it["validated"], bool) for it in g["definition"])
    gap = g["gap"][0]
    assert gap["opts"][0]["w"] == gap["answer"] and len(gap["opts"]) == 4 and len({o["w"] for o in gap["opts"]}) == 4
    assert all(len(d["dist"]) == 3 for d in g["definition"])


def test_gap_pre_post_with_italics_and_punctuation(nlp):
    recs = [SentenceRec(1, 0, 1, '"Come here," she said--and left it.', [(6, 10)])]
    ss = annotate_sentences(recs, 45, nlp)
    assert "_here_," in ss[0].text
    i = next(k for k, t in enumerate(ss[0].tokens) if t.k == "here")
    from eg_pipeline.enrich import _core, _pre_post

    pre, post = _pre_post(ss[0], i)
    assert _core(ss[0].tokens[i].t) == "here"
    assert pre + "here" + post == ss[0].text.replace("_", "") and pre == '"Come ' and post.startswith('," she')


def test_gap_pre_post_reconstruct_sentence(sents):
    st, _ = run(sents)
    by = {s.sentence_id: s for s in sents}
    assert st.games["gap"]
    for it in st.games["gap"]:
        s = by[it["sentence_id"]]
        assert it["pre"] + it["answer"] + it["post"] == s.text.replace("_", "")


class Flaky(MockLLM):
    """Pierwsza odpowiedź to śmieci, kolejne poprawne -> jedno powtórzenie ratuje przebieg."""

    def __init__(self, bad_first=1):
        super().__init__()
        self.n = 0
        self.bad_first = bad_first

    def complete(self, requests):
        out = super().complete(requests)
        self.n += 1
        if self.n <= self.bad_first:
            out[0] = LLMResponse(out[0].custom_id, "to nie jest JSON")
        return out


def test_one_retry_recovers(sents):
    st, llm = run(sents, Flaky(1))
    assert all(s.pl for s in sents)
    assert llm.usage.requests > 3  # powtórzone żądanie


def test_persistent_garbage_raises_enrich_error(sents):
    with pytest.raises(EnrichError, match="s-c01-0000"):
        run(sents, Flaky(99))


def test_model_returning_unknown_sentence_id_is_rejected(sents):
    class Liar(MockLLM):
        def complete(self, requests):
            out = super().complete(requests)
            d = json.loads(out[0].text)
            d["sentences"][0]["id"] = "g45:c09:s9999"
            out[0] = LLMResponse(out[0].custom_id, json.dumps(d))
            return out

    with pytest.raises(EnrichError):
        run(sents, Liar())


def test_word_index_pointing_at_function_word_is_rejected(sents):
    class Bad(MockLLM):
        def complete(self, requests):
            out = super().complete(requests)
            d = json.loads(out[0].text)
            d["sentences"][0]["words"].append({"i": 0, "gl": "x", "ctx": "y"})  # „Mrs.” to PROPN -> nietreściowy
            out[0] = LLMResponse(out[0].custom_id, json.dumps(d))
            return out

    with pytest.raises(EnrichError):
        run(sents, Bad())


def test_same_phrase_in_two_sentences_merges_occurrences(sents):
    class SamePhrase(MockLLM):
        def complete(self, requests):
            out = super().complete(requests)
            for i, r in enumerate(out):
                d = json.loads(r.text)
                for s in d.get("sentences", []):
                    s["phrases"] = [{"a": 0, "b": 1, "label": "Same  Phrase", "gl": "g", "ctx": "c"}]
                out[i] = LLMResponse(r.custom_id, json.dumps(d))
            return out

    st, _ = run(sents, SamePhrase())
    assert len(st.phrases) == 1 and st.phrases[0]["key"] == "same phrase" and len(st.phrases[0]["occurrences"]) == 7


def test_bad_phrase_label_is_dropped_with_warning(sents):
    class ColonPhrase(MockLLM):
        def complete(self, requests):
            out = super().complete(requests)
            d = json.loads(out[0].text)
            if "sentences" in d:
                d["sentences"][0]["phrases"] = [{"a": 0, "b": 1, "label": "a:b", "gl": "g", "ctx": "c"}]
            out[0] = LLMResponse(out[0].custom_id, json.dumps(d))
            return out

    st, _ = run(sents, ColonPhrase())
    assert any("odrzucona fraza" in w for w in st.warnings)
