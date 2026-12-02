import pytest

from eg_pipeline.clean import (
    CleanError, clean_book, decode_bytes, normalize_newlines, normalize_typography, roman_to_int,
    strip_boilerplate, strip_emphasis,
)


# (1) znaczniki bez wymagania tytułu, warianty THIS/THE i spacji
@pytest.mark.parametrize("start", ["*** START OF THIS PROJECT GUTENBERG EBOOK X ***", "***START OF THE PROJECT GUTENBERG EBOOK ***"])
def test_req1_markers_without_title(start):
    t = f"head\n{start}\nBODY\n*** END OF THE PROJECT GUTENBERG EBOOK X ***\nlicense"
    header, body = strip_boilerplate(t)
    assert header == "head\n" and body.strip() == "BODY"


def test_req1_missing_start_is_error():
    with pytest.raises(CleanError):
        strip_boilerplate("nothing here")


# (2) linia „End of Project Gutenberg's” przed znacznikiem END
def test_req2_end_line_cut(synth_bytes):
    b = clean_book(synth_bytes)
    last = b.chapters[-1].paragraphs[-1].text
    assert "End of Project" not in last and "license" not in last


# (3) CRLF -> LF, kodowanie bez założeń
def test_req3_crlf_and_encodings():
    assert normalize_newlines("a\r\nb\rc") == "a\nb\nc"
    assert decode_bytes("zażółć".encode("utf-8")) == "zażółć"
    assert decode_bytes("caf\xe9 \x93x\x94".encode("latin-1")) == "café “x”"  # cp1252
    assert decode_bytes(b"\xef\xbb\xbfabc") == "abc"  # BOM
    assert decode_bytes(b"\x81\x8d") == "\x81\x8d"  # nieokreślone w cp1252 -> latin-1


# (4) dwie konwencje nagłówka
def test_req4_both_heading_conventions(synth_bytes):
    b = clean_book(synth_bytes)
    assert [(c.n, c.title) for c in b.chapters] == [(1, "The Beginning"), (2, "The Middle"), (3, "The End")]


# (5) spis treści odrzucony: wcięty i zwarty
def test_req5_toc_indented_not_a_chapter(synth_bytes):
    assert len(clean_book(synth_bytes).chapters) == 3


def test_req5_toc_compact_block():
    t = (
        "*** START OF THIS PROJECT GUTENBERG EBOOK X ***\n\nCONTENTS\n\nCHAPTER I. One\nCHAPTER II. Two\n\n\n"
        "CHAPTER I. One\n\nFirst text here.\n\nCHAPTER II. Two\n\nSecond text.\n*** END OF THIS PROJECT GUTENBERG EBOOK X ***"
    )
    b = clean_book(t)
    assert [c.title for c in b.chapters] == ["One", "Two"]
    assert b.chapters[0].paragraphs[0].text == "First text here."


def test_req5_toc_compact_convention_b():
    t = (
        "*** START OF THIS PROJECT GUTENBERG EBOOK X ***\n\nCHAPTER I\nOne\nCHAPTER II\nTwo\n\n\n"
        "CHAPTER I\n\nOne\n\nFirst text here.\n\nCHAPTER II\n\nTwo\n\nSecond text.\n*** END OF THIS PROJECT GUTENBERG EBOOK X ***"
    )
    b = clean_book(t)
    assert [(c.n, c.title, len(c.paragraphs)) for c in b.chapters] == [(1, "One", 1), (2, "Two", 1)]


# (6) inicjał `|`
def test_req6_pipe_initial_removed(synth_bytes):
    b = clean_book(synth_bytes)
    assert b.chapters[0].paragraphs[0].text.startswith("Mrs. Lynde")  # wersaliki otwarcia rozdziału -> zwykła pisownia (kontrola jakości 02.12)
    assert all("|" not in p.text for c in b.chapters for p in c.paragraphs)


# (7) emfaza zdjęta, informacja o kursywie zachowana
def test_req7_emphasis_spans():
    text, spans = strip_emphasis("He _never_ goes; it is _living_ at all, snake_case stays.")
    assert text == "He never goes; it is living at all, snake_case stays."
    assert [text[a:b] for a, b in spans] == ["never", "living"]


def test_req7_in_book(synth_bytes):
    p = clean_book(synth_bytes).chapters[0].paragraphs[0]
    assert "_" not in p.text and [p.text[a:b] for a, b in p.italics] == ["never"]


# (8) cudzysłowy, apostrofy, ligatury
def test_req8_typography():
    assert normalize_typography("“Hi,” ‘said’ Anne’s æon Æneid œuvre") == "\"Hi,\" 'said' Anne's aeon Aeneid oeuvre"


def test_req8_in_book(synth_bytes):
    t = clean_book(synth_bytes).chapters[1].paragraphs[0].text
    assert t.startswith("Anne's \"dreams\" were bright; the aesthetic hall")


def test_em_dash_becomes_double_hyphen(synth_bytes):
    assert "--" in clean_book(synth_bytes).chapters[1].paragraphs[1].text


def test_hash_stable_and_sensitive(synth_bytes):
    a, b = clean_book(synth_bytes), clean_book(synth_bytes)
    assert a.text_hash == b.text_hash and len(a.text_hash) == 64
    assert clean_book(synth_bytes.replace(b"over at last", b"over at lasT")).text_hash != a.text_hash


def test_meta_and_counts(synth_bytes):
    b = clean_book(synth_bytes)
    assert (b.title, b.author) == ("Tiny Tale", "A. Writer")
    assert b.paragraph_count == 5 and b.warnings == []


def test_roman():
    assert [roman_to_int(x) for x in ("I", "IV", "XXXVIII", "12")] == [1, 4, 38, 12]


# kontrola jakości 02.12.2026: wersaliki otwarcia rozdziału i wiersz cytowany w środku zdania
@pytest.mark.parametrize("raw,fixed", [
    ("MRS. Rachel Lynde lived", "Mrs. Rachel Lynde lived"),
    ("DEAR ME, there is nothing", "Dear me, there is nothing"),
    ("IT'S time Anne was in", "It's time Anne was in"),
    ("MATTHEW--Matthew--what", "Matthew--Matthew--what"),
    ("WELL, how do you", "Well, how do you"),
    ("A quiet day", "A quiet day"),
    ("Marilla, walking home", "Marilla, walking home"),
])
def test_decap_opening(raw, fixed):
    from eg_pipeline.clean import decap_opening
    assert decap_opening(raw) == fixed and len(decap_opening(raw)) == len(raw)


def test_verse_inside_sentence_joins_previous_paragraph():
    from eg_pipeline.clean import _make_paragraphs
    lines = ["It was pearl and purple; while", "", "  \"The little birds sang as if it were",
             "  The one day of summer in all the year.\"", "", "  When twilight drops her curtain down", "",
             "Next paragraph."]
    paras = _make_paragraphs(lines)
    assert paras[0].text.endswith('while "The little birds sang as if it were The one day of summer in all the year."')
    assert len(paras) == 3  # wiersz po pełnym zdaniu zostaje osobnym akapitem
