"""Prompty enrich-v3 (z regułami v2) i ich egzekwowanie w kodzie (kontrola jakości przebiegu rozdz. 1–2)."""

import json

import pytest

from eg_pipeline import prompts
from eg_pipeline.annotate import annotate_sentences
from eg_pipeline.config import LLMConfig
from eg_pipeline.enrich import BookState, build_sentence_requests, clean_ctx, enrich_sentences, make_splitter, _apply_sentence
from eg_pipeline.llm import LLMResponse, MockLLM
from eg_pipeline.segment import SentenceRec

TEXTS = [
    "Mrs. Rachel lived near a quiet brook.",
    "Marilla looked at Anne for a long time.",
    "Matthew looked on and saw nothing at all.",
    "The orchard was in a bridal flush of bloom.",
    "Anne ferreted out the secret of the garden.",
]


@pytest.fixture()
def sents(nlp):
    return annotate_sentences([SentenceRec(1, 0, i + 1, t) for i, t in enumerate(TEXTS)], 45, nlp)


def test_prompt_version_bumped_and_rules_present():
    assert prompts.PROMPT_VERSION == "enrich-v3.4"
    s, g = prompts.SYSTEM_SENTENCES, prompts.SYSTEM_GAMES
    for needle in ("copied EXACTLY", "DICTIONARY FORM", "No comments", "ORIGINAL English spelling", '"pan"/"pani"', "dash",
                   "Polish idiom", "WHOLE", "dictionary form", "context_before"):
        assert needle in s, needle
    for needle in ("EVERY candidate", "CLEARLY DIFFERENT semantic category", "months -> weeks", "EXACTLY ONE option",
                   "BASE (dictionary) form"):
        assert needle in g, needle
    assert "SAME semantic field" not in g  # U007: podstawienie z tej samej kategorii zostawiało sensowne zdanie
    lx = prompts.SYSTEM_LEXICON
    assert "same part of speech" in lx and "trójkątny" in lx and "bloomiest" in lx  # U009 / U008


def test_v3_compact_json_glossed_only_and_dialogue_rules():
    s, g = prompts.SYSTEM_SENTENCES, prompts.SYSTEM_GAMES
    for txt in (s, g):
        assert "COMPACT JSON on ONE line" in txt and "no indentation" in txt
    assert "ONLY for tokens marked gloss_flag = 1" in s and "NO token with\n  gloss_flag = 0" in s
    assert 'exactly the keys "i", "gl", "ctx"' in s
    assert "NEVER keep quotation marks" in s and "„...”" in s
    assert "— No cóż, Marilla — powiedział Matthew —" in s  # przykład dialogu z półpauzą
    assert 'omit "pairs" / "phrases"' not in s and "Output nothing that is not required" not in s


def test_v31_phrases_always_titles_and_address():
    s = prompts.SYSTEM_SENTENCES
    assert "ALWAYS return every idiom and fixed multi-word expression" in s
    for idiom in ("after all", "in fact", "as if", "can't help", "had better", "have no idea"):
        assert f'"{idiom}"' in s, idiom
    assert '"Mrs." -> "pani", "Mr." -> "pan"' in s and "LOWER CASE" in s and '"pani Spencer"' in s
    assert "A child (e.g. Anne) speaking to an adult" in s and "correct gender" in s


@pytest.mark.parametrize("raw,clean", [
    ("zatrzymała (się)", "zatrzymała"),
    ("dom [tu: gospodarstwo]", "dom"),
    ("spojrzała", "spojrzała"),
    ("  (komentarz) ", ""),
    ("potok,", "potok"),
])
def test_clean_ctx(raw, clean):
    assert clean_ctx(raw) == clean


def _entry(s, ctx_by_i, pl):
    return {"id": s.sentence_id, "pl": pl,
            "words": [{"i": i, "gl": "g", "ctx": c} for i, c in ctx_by_i.items()], "pairs": [], "phrases": []}


def test_apply_strips_bracket_comment_and_warns(sents):
    s = sents[1]
    i = next(k for k, t in enumerate(s.tokens) if t.lem == "look")
    st = BookState()
    _apply_sentence(s, _entry(s, {i: "patrzyła (się)"}, "Marilla długo patrzyła na Anne."), st)
    assert s.tokens[i].ctx == "patrzyła" and s.tokens[i].pl == "patrzyła"
    assert any("zdjęty komentarz w nawiasie" in w for w in st.warnings)


def test_apply_keeps_bracket_that_is_part_of_translation(sents):
    s = sents[1]
    i = next(k for k, t in enumerate(s.tokens) if t.lem == "look")
    st = BookState()
    _apply_sentence(s, _entry(s, {i: "patrzyła (długo)"}, "Marilla patrzyła (długo) na Anne."), st)
    assert s.tokens[i].ctx == "patrzyła (długo)" and not [w for w in st.warnings if "ctx" in w]


def test_apply_warns_when_ctx_not_in_translation(sents):
    s = sents[1]
    i = next(k for k, t in enumerate(s.tokens) if t.lem == "look")
    st = BookState()
    _apply_sentence(s, _entry(s, {i: "spoglądać"}, "Marilla długo patrzyła na Anne."), st)
    assert any("nie występuje dosłownie w tłumaczeniu" in w for w in st.warnings)


def test_request_carries_context_before_and_names(sents):
    reqs, _ = build_sentence_requests(sents, 1, LLMConfig(sentences_per_request=2))
    p0, p1 = (json.loads(r.user) for r in reqs[:2])
    assert p0["context_before"] == []
    assert p1["context_before"] == [TEXTS[0], TEXTS[1]]
    assert p1["names"] == ["Matthew"] and "Rachel" in p0["names"] and "Marilla" in p0["names"]
    assert all(set(p) >= {"task", "context_before", "names", "sentences"} for p in (p0, p1))


def test_split_parts_carry_their_own_context(sents):
    chunks, befores = {}, {}
    reqs, _ = build_sentence_requests(sents, 1, LLMConfig(sentences_per_request=5), chunks, befores)
    parts = make_splitter(chunks, LLMConfig(), befores)(reqs[0])
    a, b = (json.loads(q.user) for q, _ in parts)
    assert a["context_before"] == [] and b["context_before"] == [TEXTS[0], TEXTS[1]][: len(a["sentences"])][-2:]


def test_mock_ctx_is_in_translation_so_no_warnings(sents):
    st = BookState()
    enrich_sentences(sents, 1, MockLLM(), LLMConfig(sentences_per_request=2), st)
    assert not [w for w in st.warnings if "ctx" in w]


def test_v32_phrase_negatives_dash_continuation_and_gendered_address():
    s = prompts.SYSTEM_SENTENCES
    assert prompts.PROMPT_VERSION == "enrich-v3.4"
    for bad in ("a little", "a lot", "look at", "good night", "haven't you"):
        assert f'"{bad}"' in s, bad
    assert "do NOT return" in s and "ONCE per sentence" in s
    assert "EACH of them that is direct speech starts with" in s and "second and later sentences" in s
    assert '"wie pan"/"widzi pan"' in s and '"wie pani"/"widzi pani"' in s
    # dokumentacja Sonnet 5.5 (between_tools): bez poleceń „nie myśl” w prompcie
    assert "think" not in s.lower()


def test_v33_inflected_idioms_normalized_and_narrowed_negatives():
    s = prompts.SYSTEM_SENTENCES
    assert prompts.PROMPT_VERSION == "enrich-v3.4"
    for src, label in (("felt sorry", "feel sorry"), ("make much real difference", "make a difference"),
                       ("out of the kindness of his heart", "out of the kindness of one's heart"),
                       ("came out of her reverie", "come out of one's reverie"), ("I should say", "I should say")):
        assert f'"{src}" -> "{label}"' in " ".join(s.split()), src
    assert "including the inserted words" in s
    for bad in ("in this case", "just as", "a little", "a lot", "look at", "good night", "isn't it"):
        assert f'"{bad}"' in s, bad
    # zawężone: v3.2 zakazywał też „in front” i krótkich odpowiedzi
    assert '"in front"' not in s and "neither do I" not in s
    assert "think" not in s.lower()
