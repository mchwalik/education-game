"""Weryfikacja metody: pobranie -> czyszczenie -> segmentacja całej książki i porównanie z liczbami kanonicznymi."""

from __future__ import annotations

import json
import time
from pathlib import Path

from .clean import clean_book
from .fetch import fetch_book
from .segment import StanzaSegmenter, segment_chapter

CANON = json.loads((Path(__file__).parent / "canonical.json").read_text(encoding="utf-8"))


def verify(book_num: int, source_file: Path | None = None, segmenter=None, http=None) -> dict:
    t0 = time.perf_counter()
    raw = Path(source_file).read_bytes() if source_file else fetch_book(book_num, http).content
    t1 = time.perf_counter()
    book = clean_book(raw)
    t2 = time.perf_counter()
    seg = segmenter or StanzaSegmenter()
    t3 = time.perf_counter()
    per_chapter = []
    total = 0
    for ch in book.chapters:
        n = len(segment_chapter(ch, seg))
        per_chapter.append(n)
        total += n
    t4 = time.perf_counter()
    got = {"sentences": total, "paragraphs": book.paragraph_count, "chapters": len(book.chapters)}
    exp = CANON.get(str(book_num))
    return {
        "book": book_num,
        "got": got,
        "canonical": exp,
        "match": (got == exp) if exp else None,
        "sentences_per_chapter": per_chapter,
        "timing_s": {"fetch": round(t1 - t0, 2), "clean": round(t2 - t1, 3), "load_segmenter": round(t3 - t2, 2), "segment": round(t4 - t3, 2)},
        "warnings": book.warnings,
    }
