"""Silnik Phonon 31m: normalizacja tekstu, transkrypt wyrównania, Viterbi CTC, klucze cache, release testowy (bez modeli)."""

import numpy as np
import pytest

from eg_pipeline import audio_build as ab
from eg_pipeline import forced_align as fa


def toks(*words):
    return [{"t": w} for w in words]


def test_phonon_text_abbreviations_and_caps():
    assert ab.phonon_text("MRS. RACHEL LYNDE IS SURPRISED") == "Missus Rachel Lynde Is Surprised"
    assert ab.phonon_text("Mrs. Thomas said _so_ -- and Mr. Barry went") == "Missus Thomas said so — and Mister Barry went"
    assert ab.phonon_text("up the St. Lawrence to Baker St. and Dr. Spencer") == \
        "up the Saint Lawrence to Baker Street and Doctor Spencer"
    assert ab.phonon_text("CHAPTER XII. I said") == "Chapter XII. I said"  # liczby rzymskie bez zmian
    assert ab.phonon_text("first. Then") == "first. Then"  # „st.” wewnątrz wyrazu to nie skrót


def test_phonon_spoken_keeps_token_count():
    t = toks("Mrs.", "Rachel", "went", "to", "St.", "John's", ",", "Mr", "said", "MRS.")
    sp = ab.phonon_spoken(t)
    assert len(sp) == len(t)
    assert sp[0] == "Missus" and sp[4] == "Saint" and sp[6] == "" and sp[7] == "Mr" and sp[9] == "Missus"
    assert [fa.transcript_word(w) for w in sp][:2] == ["MISSUS", "RACHEL"]


def test_transcript_word():
    assert fa.transcript_word("John's,") == "JOHN'S"
    assert fa.transcript_word("sharp-eyed") == "SHARP|EYED"
    assert fa.transcript_word("fiancé") == "FIANCE"
    assert fa.transcript_word("1860") == "ONE|THOUSAND|EIGHT|HUNDRED|SIXTY"
    assert fa.transcript_word("—") == ""


def test_ctc_viterbi_synthetic():
    # „AB” „C”: ramki A A blank B | C C blank  -> A: 0-1, B: 3, C: 5-6
    V = fa.VOCAB
    seq = [V["A"], V["A"], fa.BLANK, V["B"], V["|"], V["C"], V["C"], fa.BLANK]
    lp = np.full((len(seq), 32), -10.0)
    for t, k in enumerate(seq):
        lp[t, k] = -0.01
    assert fa.ctc_viterbi(lp, [V["A"], V["B"], V["|"], V["C"]]) == [(0, 1), (3, 3), (4, 4), (5, 6)]
    spans = fa.align_logprobs(lp, ["AB", "", "C"])
    assert spans[1] is None
    assert spans[0] == pytest.approx((0 + fa.FA_START_SHIFT_S, 0.08 + fa.FA_END_SHIFT_S))
    assert spans[2][0] == pytest.approx(0.10 + fa.FA_START_SHIFT_S)
    assert fa.ctc_viterbi(lp[:2], [V["A"], V["B"], V["C"]]) is None  # za mało ramek


def test_resample_length_and_tone():
    x = np.sin(2 * np.pi * 440 * np.arange(24000) / 24000).astype(np.float32)
    y = fa.resample_24k_to_16k(x)
    assert len(y) == 16000
    spec = np.abs(np.fft.rfft(y[2000:14000]))
    assert abs(np.argmax(spec) * 16000 / 12000 - 440) < 3


def test_engine_voice_release(monkeypatch):
    monkeypatch.delenv("EG_TTS_ENGINE", raising=False)
    assert ab.engine_name() == "phonon-31m" == ab.DEFAULT_ENGINE  # produkcja od 04.12.2026
    assert ab.engine_name("kokoro") == "kokoro" and ab.engine_name("phonon-31m") == "phonon-31m"
    with pytest.raises(ValueError):
        ab.engine_name("piper")
    assert ab.resolve_voice("af_heart", "phonon-31m") == "Easton"
    assert ab.resolve_voice("", "kokoro") == "af_heart"
    assert ab.voice_valid("Easton", "phonon-31m") and not ab.voice_valid("Bad", "phonon-31m")
    assert ab.release_tag(45, "books") == "audio-g45"
    assert ab.release_tag(45, "books-phonon-test") == "audio-g45-books-phonon-test"
    s = {"text": "Mrs. Rachel.", "tokens": toks("Mrs.", "Rachel.")}
    k1, k2 = ab.sentence_key(s, "af_heart"), ab.sentence_key(s, "Easton", "phonon-31m")
    assert k1 != k2 and k1 == ab.sentence_key(s, "af_heart", "kokoro")
