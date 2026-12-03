"""Dowolne książki Gutenberga (od 03.12.2026, tor G): detektor rozdziałów, sekcje, prefiks segmentacji."""

import os
import random
from pathlib import Path

import pytest

from eg_pipeline.batch_run import _chapters_for, _prefix_enough
from eg_pipeline.batches import paragraph_units, plan_batches
from eg_pipeline.clean import SECTION_WORDS, clean_book, smart_title
from eg_pipeline.segment import SentenceRec

PROSE = ("The morning was grey and quiet, and the road ran down between the hedges towards the river, where "
         "the old mill stood with its wheel turning slowly in the brown water. ")


def book(body: str, language: str = "English") -> str:
    return (f"Title: Test Book\nAuthor: Someone\nLanguage: {language}\n\n*** START OF THE PROJECT GUTENBERG EBOOK TEST ***\n\n"
            f"{body}\n\n*** END OF THE PROJECT GUTENBERG EBOOK TEST ***\nlicense\n")


def para(k: int = 3) -> str:
    return "\n".join([PROSE] * k)


def chapters_text(heads: list[str], with_title_par: bool = False) -> str:
    parts = []
    for h in heads:
        parts.append(f"\n\n{h}\n\n" + ("The Title Line\n\n" if with_title_par else "") + "\n\n".join(para() for _ in range(4)))
    return "".join(parts)


@pytest.mark.parametrize("heads,titles", [
    (["Chapter 1", "Chapter 2", "Chapter 3"], ["Chapter 1", "Chapter 2", "Chapter 3"]),          # Pride and Prejudice (1342)
    (["Chapter One", "Chapter Two", "Chapter Three"], ["Chapter 1", "Chapter 2", "Chapter 3"]),
    (["LETTER I", "LETTER II", "CHAPTER I"], ["Letter 1", "Letter 2", "Chapter 1"]),           # Frankenstein (84)
    (["STAVE I. MARLEY'S GHOST", "STAVE II. THE FIRST OF THE THREE SPIRITS", "STAVE III. THE SECOND"],
     ["Marley's Ghost", "The First of the Three Spirits", "The Second"]),                      # Christmas Carol (46)
    (["I. The Period", "II. The Mail", "III. The Night Shadows"], ["The Period", "The Mail", "The Night Shadows"]),  # 98
    (["I", "II", "III"], ["Chapter 1", "Chapter 2", "Chapter 3"]),                               # Gatsby (64317)
])
def test_heading_formats(heads, titles):
    b = clean_book(book("A Book\n\nby Someone" + chapters_text(heads)))
    assert [c.title for c in b.chapters] == titles
    assert all(len(c.paragraphs) == 4 for c in b.chapters)
    assert b.language == "English"


def test_bare_numbers_take_title_from_next_paragraph():  # Treasure Island (120): „1” + tytuł w osobnym akapicie
    b = clean_book(book(chapters_text(["1", "2", "3"], with_title_par=True)))
    assert [c.title for c in b.chapters] == ["The Title Line"] * 3 and all(len(c.paragraphs) == 4 for c in b.chapters)


def test_toc_with_restart_is_skipped():  # Dracula (345): spis treści z „CHAPTER I … Page”
    toc = "CONTENTS\n\n\n" + "\n\n".join(f"CHAPTER {r}\n                Page\n\nSome Journal    {k}" for k, r in enumerate(["I", "II", "III"], 1))
    b = clean_book(book(toc + chapters_text(["CHAPTER I", "CHAPTER II", "CHAPTER III"])))
    assert len(b.chapters) == 3 and b.chapters[0].paragraphs[0].text.startswith("The morning")


def test_books_parts_are_boundaries_not_text():  # Tale of Two Cities (98): „Book the First” + rozdziały od I w każdej księdze
    body = ("Book the First--Recalled to Life" + chapters_text(["I. One", "II. Two"]) + "\n\n\nBook the Second--The Thread"
            + chapters_text(["I. Three", "II. Four"]))
    b = clean_book(book(body))
    assert [c.title for c in b.chapters] == ["One", "Two", "Three", "Four"]
    assert not any("Book the" in p.text for c in b.chapters for p in c.paragraphs)


def test_caps_titles_collection():  # baśnie Grimmów (2591)
    body = "".join(f"\n\n\n\n{t}\n\n" + "\n\n".join(para() for _ in range(3)) for t in ["THE GOLDEN BIRD", "HANS IN LUCK", "BRIAR ROSE"])
    b = clean_book(book(body))
    assert [c.title for c in b.chapters] == ["The Golden Bird", "Hans in Luck", "Briar Rose"]


def test_no_headings_split_into_sections():
    n = 3 * SECTION_WORDS // len(PROSE.split()) + 5
    b = clean_book(book("Produced by Someone\n\nA TITLE\n\n" + "\n\n".join(PROSE.strip() for _ in range(n))))
    assert len(b.chapters) == 3 and [c.title for c in b.chapters] == ["Part 1", "Part 2", "Part 3"]
    assert b.chapters[0].paragraphs[0].text.startswith("The morning")
    assert "sekcji" in b.warnings[-1]


def test_illustrations_removed_and_heading_inside_kept():  # gutenberg.org 1342: „[Illustration: … Chapter I.]”
    body = "".join(f"\n\n[Illustration:\n\n\nChapter {r}.]\n\n\n" + "\n\n".join(para() for _ in range(3)) + "\n\n[Illustration]"
                   for r in ["I", "II", "III"])
    b = clean_book(book(body))
    assert [c.title for c in b.chapters] == ["Chapter 1", "Chapter 2", "Chapter 3"]
    assert not any("Illustration" in p.text for c in b.chapters for p in c.paragraphs)


def test_language_field():
    assert clean_book(book(chapters_text(["Chapter 1", "Chapter 2"]), "French")).language == "French"


def test_smart_title():
    assert smart_title("THE ADVENTURE OF THE BLUE CARBUNCLE") == "The Adventure of the Blue Carbuncle"
    assert smart_title("JONATHAN HARKER'S JOURNAL--_continued_") == "Jonathan Harker's Journal--_continued_"
    assert smart_title("Mrs. Rachel Lynde is Surprised") == "Mrs. Rachel Lynde is Surprised"
    assert smart_title("BOOK IV") == "Book IV"


# --- prefiks segmentacji: granice zleconych batchy z prefiksu == z całej książki ------------------------------------------------
def _fake_book(rng: random.Random, chapters: int) -> dict[int, list]:
    out = {}
    for ch in range(1, chapters + 1):
        recs, n = [], 0
        for p in range(rng.randint(3, 40)):
            for _ in range(rng.choice([1, 1, 2, 3, 5, 8, 20])):
                n += 1
                recs.append(SentenceRec(ch, p, n, "x"))
        out[ch] = recs
    return out


@pytest.mark.parametrize("seed", range(40))
def test_prefix_plan_equals_full_plan(seed):
    rng = random.Random(seed)
    full = _fake_book(rng, rng.randint(2, 30))
    full_plan = plan_batches(paragraph_units(full, 7), 250, 60)
    for want in sorted({1, 2, min(3, len(full_plan)), len(full_plan)}):
        part = {}
        for ch in sorted(full):
            part[ch] = full[ch]
            if _prefix_enough(part, 7, str(want), 250, 60):
                break
        pplan = plan_batches(paragraph_units(part, 7), 250, 60)
        assert pplan[:want] == full_plan[:want], (seed, want, len(part), len(full))


def test_chapters_for_includes_previous_chapter():
    plan = [{"n": 1, "chapters": [1]}, {"n": 2, "chapters": [1, 2]}, {"n": 3, "chapters": [4, 5]}]
    assert _chapters_for(plan, [3], 9) == {3, 4, 5}
    assert _chapters_for(plan, [1], 9) == {1}


# --- prawdziwe książki (sieć; EG_REAL_TESTS=1) ---------------------------------------------------------------------------------
REAL = {  # numer: (rozdziały, pierwszy tytuł) — edycje GITenberg, sprawdzone 03.12.2026
    11: (12, "Down the Rabbit-Hole"), 84: (28, "Letter 1"), 98: (45, "The Period"), 1342: (61, "Chapter 1"),
    1661: (12, "A Scandal in Bohemia"), 2701: (135, "Loomings"), 345: (27, "Jonathan Harker's Journal"),
    64317: (9, "Chapter 1"), 120: (34, "The Old Sea-dog at the Admiral Benbow"), 2591: (61, "The Golden Bird"),
}


@pytest.mark.skipif(os.environ.get("EG_REAL_TESTS") != "1", reason="ustaw EG_REAL_TESTS=1")
@pytest.mark.parametrize("num", sorted(REAL))
def test_real_books_chapters(num):
    from eg_pipeline.fetch import fetch_book

    b = clean_book(fetch_book(num).content)
    assert (len(b.chapters), b.chapters[0].title) == REAL[num]
    assert all(c.paragraphs for c in b.chapters)


@pytest.mark.skipif(os.environ.get("EG_REAL_TESTS") != "1", reason="ustaw EG_REAL_TESTS=1")
def test_real_45_hash_unchanged():
    from eg_pipeline.fetch import fetch_book

    b = clean_book(fetch_book(45).content)
    assert b.text_hash == "e7bb984cf38d18f044ff74f7575dea4466f8aa874854d082b5ad6833a036cf6e" and not b.warnings
