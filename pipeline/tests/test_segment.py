from eg_pipeline.clean import Chapter, Paragraph
from eg_pipeline.segment import segment_chapter


def test_dialogue_quote_is_one_sentence(segmenter):
    ch = Chapter(1, "t", [Paragraph('"Marilla!" she cried. "Come here."')])
    recs = segment_chapter(ch, segmenter)
    assert [r.text for r in recs] == ['"Marilla!" she cried.', '"Come here."']


def test_numbering_per_chapter_and_paragraph_index(segmenter):
    ch = Chapter(4, "t", [Paragraph("One two. Three four."), Paragraph("Five six.")])
    recs = segment_chapter(ch, segmenter)
    assert [(r.chapter, r.para, r.number) for r in recs] == [(4, 0, 1), (4, 0, 2), (4, 1, 3)]


def test_sentences_do_not_cross_paragraphs(segmenter):
    ch = Chapter(1, "t", [Paragraph("It was late and"), Paragraph("then it began.")])
    assert [r.text for r in segment_chapter(ch, segmenter)] == ["It was late and", "then it began."]


def test_italic_spans_relative_to_sentence(segmenter):
    text = "He was kind. She was _never_ idle."
    a = text.index("never") - 1
    ch = Chapter(1, "t", [Paragraph(text.replace("_", ""), [(a, a + 5)])])
    recs = segment_chapter(ch, segmenter)
    assert recs[0].italics == []
    assert [recs[1].text[x:y] for x, y in recs[1].italics] == ["never"]


def test_segment_cache_roundtrip(tmp_path):
    from eg_pipeline.segment import SentenceRec, load_segment_cache, save_segment_cache

    recs = {1: [SentenceRec(1, 0, 1, "Hello there.", [(0, 5)]), SentenceRec(1, 0, 2, "Bye.")], 2: []}
    assert load_segment_cache(tmp_path, "abc" * 10) is None
    save_segment_cache(tmp_path, "abc" * 10, recs)
    assert load_segment_cache(tmp_path, "abc" * 10) == recs
    assert load_segment_cache(tmp_path, "def" * 10) is None
