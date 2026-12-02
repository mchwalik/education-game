"""Test na prawdziwym tekście #45 (sieć + ok. minuty–kilku minut CPU). Domyślnie pomijany: EG_REAL_TESTS=1."""

import os

import pytest

from eg_pipeline.verify import verify

pytestmark = pytest.mark.skipif(os.environ.get("EG_REAL_TESTS") != "1", reason="ustaw EG_REAL_TESTS=1")


def test_canonical_counts_book_45(segmenter):
    res = verify(45, segmenter=segmenter)
    assert res["got"] == {"sentences": 6751, "paragraphs": 1787, "chapters": 38}
    assert res["match"] is True
