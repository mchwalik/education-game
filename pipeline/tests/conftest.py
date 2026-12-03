import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


@pytest.fixture(autouse=True)
def _llm_thinking_env_isolated(monkeypatch):
    """Testy zakładają domyślne ustawienia myślenia (LLMConfig czyta EG_LLM_THINKING/EG_LLM_EFFORT ze środowiska);
    zmienne z CI (wejście workflow, zmienne repo) ani z powłoki nie mogą zmieniać ich wyniku. Testy, które ich
    potrzebują, ustawiają je same przez monkeypatch.setenv."""
    monkeypatch.delenv("EG_LLM_THINKING", raising=False)
    monkeypatch.delenv("EG_LLM_EFFORT", raising=False)


SYNTH = """The Project Gutenberg EBook of Tiny Tale, by A. Writer\r
\r
Title: Tiny Tale\r
\r
Author: A. Writer\r
\r
*** START OF THIS PROJECT GUTENBERG EBOOK TINY TALE ***\r
\r
\r
TINY TALE\r
\r
Table of Contents\r
\r
     CHAPTER I          The Beginning\r
     CHAPTER II         The Middle\r
     CHAPTER III        The End\r
\r
\r
CHAPTER I. The Beginning\r
\r
\r
|MRS. Lynde sat by her window, knitting "cotton" quilts--she had knitted\r
sixteen of them. She was _never_ idle.\r
\r
"Marilla!" she cried. "Come here."\r
\r
\r
CHAPTER II. The Middle\r
\r
Anne’s “dreams” were bright; the æsthetic hall gave up the ghost.\r
\r
He did not give up. — Then he left.\r
\r
\r
CHAPTER III\r
\r
The End\r
\r
|It was over at last. Matthew looked on and ferreted it out.\r
\r
End of Project Gutenberg's Tiny Tale, by A. Writer\r
\r
*** END OF THIS PROJECT GUTENBERG EBOOK TINY TALE ***\r
\r
license text that must not appear\r
"""


@pytest.fixture(scope="session")
def synth_bytes() -> bytes:
    return SYNTH.encode("utf-8")


@pytest.fixture(scope="session")
def synth_file(tmp_path_factory, synth_bytes) -> Path:
    p = tmp_path_factory.mktemp("src") / "999.txt"
    p.write_bytes(synth_bytes)
    return p


@pytest.fixture(scope="session")
def segmenter():
    from eg_pipeline.segment import StanzaSegmenter

    return StanzaSegmenter()


@pytest.fixture(scope="session")
def nlp():
    from eg_pipeline.annotate import load_spacy

    return load_spacy()


@pytest.fixture(autouse=True)
def _bez_cen_z_otoczenia(monkeypatch):
    """Testy nie dziedziczą cen EG_PRICE_* ze zmiennych repozytorium ustawionych w workflow."""
    for n in ("EG_PRICE_INPUT_PER_MTOK", "EG_PRICE_OUTPUT_PER_MTOK", "EG_PRICE_CACHE_READ_PER_MTOK", "EG_PRICE_CACHE_WRITE_PER_MTOK"):
        monkeypatch.delenv(n, raising=False)


@pytest.fixture(autouse=True)
def _tryb_wzbogacenia_z_testu(monkeypatch):
    """Workflow ustawia EG_ENRICH_MODE / EG_LEXICON_* z formularza (np. lite) — testy wybierają tryb same
    (EG_LLM_THINKING / EG_LLM_EFFORT czyści _llm_thinking_env_isolated)."""
    for n in ("EG_LEXICON_PATH", "EG_LEXICON_PER_REQUEST"):
        monkeypatch.delenv(n, raising=False)
    # Domyślny tryb produkcji to lite (decyzja Marcina 03.12.2026), ale większość testów (enrich/resume/upload) sprawdza
    # format odpowiedzi trybu full — dlatego w testach domyślnie full; testy trybu lite ustawiają go jawnie (test_lite.py),
    # a test_config_mode sprawdza prawdziwą wartość domyślną (bez zmiennej).
    monkeypatch.setenv("EG_ENRICH_MODE", "full")
