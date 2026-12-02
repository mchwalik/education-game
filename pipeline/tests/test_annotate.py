from eg_pipeline.annotate import annotate_sentences, chunk_text
from eg_pipeline.labels import is_func
from eg_pipeline.segment import SentenceRec


def ann(nlp, text, italics=None, chapter=1, number=1):
    return annotate_sentences([SentenceRec(chapter, 0, number, text, italics or [])], 45, nlp)[0]


def test_chunking_double_hyphen_and_roundtrip():
    text = 'knitting "cotton warp" quilts--she had knitted, "once--"Where".'
    ch = chunk_text(text)
    assert [(text[c.start:c.end], c.sep) for c in ch][3:6] == [("quilts", " "), ("she", "--"), ("had", " ")]
    assert ("--" in [c.sep for c in ch])


def test_trailing_dash_not_split():
    ch = chunk_text('"But--" he said')
    assert [c.sep for c in ch] == [" ", " ", " "] and len(ch) == 3


def test_text_equals_joined_tokens(nlp):
    s = ann(nlp, "Mrs. Rachel was sitting, keeping a sharp eye--and then left.")
    r = s.tokens[0].t + "".join(("--" if t.sep == "--" else " ") + t.t for t in s.tokens[1:])
    assert s.text == r == "Mrs. Rachel was sitting, keeping a sharp eye--and then left."
    assert s.tokens[8].sep == "--"


def test_sentence_id_format(nlp):
    assert ann(nlp, "Hello there.", chapter=4, number=72).sentence_id == "g45:c04:s0072"


def test_func_flags_and_labels(nlp):
    s = ann(nlp, "She gave the old brook to him.")
    by = {t.k: t for t in s.tokens}
    assert by["the"].func and by["the"].blk == "przedimek / określnik"
    assert by["to"].func and by["to"].blk == "przyimek"
    assert by["she"].func and by["she"].blk == "zaimek osobowy"
    assert not by["brook"].func and by["brook"].pos_label == "rzeczownik"
    assert not by["gave"].func and by["gave"].lem == "give"


def test_proper_noun_flag(nlp):
    s = ann(nlp, "Rachel lived in Avonlea.")
    assert [t.pn for t in s.tokens] == [True, False, False, True]
    assert s.tokens[0].pos_label == "nazwa własna" and not s.tokens[0].func


def test_func_rule_pure():
    assert is_func("DET", None, None) and is_func("ADP", None, None) and is_func("AUX", None, None)
    assert is_func("CCONJ", None, None) and is_func("SCONJ", None, None) and is_func("PART", None, None)
    assert is_func("PRON", "Prs", None) and is_func("PRON", "Dem", None)
    assert not is_func("PRON", "Ind", None) and not is_func("PRON", None, None)
    assert not is_func("NOUN", None, None) and not is_func("ADV", None, None)
    # wyjątek: cząstka czasownika frazowego jest treściowa
    assert not is_func("ADP", None, "prt") and not is_func("PART", None, "prt")


def test_phrasal_verb_particle_is_content(nlp):
    s = ann(nlp, "She would never give up the fight.")
    up = next(t for t in s.tokens if t.k == "up")
    assert up.dep == "prt" and not up.func
    give = next(t for t in s.tokens if t.k == "give")
    assert give.prt == {"a": 3, "b": 4, "key": "give up", "gl": ""} and up.prt is give.prt
    assert up.pos_label == "czasownik frazowy"


def test_italics_markers_per_token(nlp):
    text = "She was never idle."
    a = text.index("never")
    s = ann(nlp, text, [(a, a + 5)])
    assert s.text == "She was _never_ idle." and s.tokens[2].t == "_never_" and s.tokens[2].k == "never"
    assert s.tokens[2].italic


def test_italic_inside_punctuation(nlp):
    text = '"It\'s just staying, that\'s what."'
    a = text.index("staying")
    s = ann(nlp, text, [(a, a + 7)])
    assert "_staying_," in s.text


def test_contraction_core_is_first_word(nlp):
    s = ann(nlp, "He doesn't go.")
    t = s.tokens[1]
    assert t.t == "doesn't" and t.k == "doesn't" and t.func  # rdzeń „does” = AUX


def test_lowercase_words_are_never_proper_nouns(nlp):
    # kontrola jakości 02.12.2026: spaCy sm oznaczał zwykłe słowa jako PROPN (headlong, brook, red, alarm, earl…)
    from eg_pipeline.annotate import annotate_sentences
    from eg_pipeline.segment import SentenceRec
    texts = ["Rachel Lynde lived where the brook ran headlong down the red hill.", "The earl raised the alarm."]
    ss = annotate_sentences([SentenceRec(1, 0, i + 1, t) for i, t in enumerate(texts)], 45, nlp)
    for s in ss:
        for t in s.tokens:
            if t.t[:1].islower():
                assert not t.pn and t.upos != "PROPN", t.t
    assert any(t.pn for t in ss[0].tokens if t.t in ("Rachel", "Lynde"))
