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


def test_timing_mode(monkeypatch):
    monkeypatch.delenv("EG_PHONON_TIMING", raising=False)
    assert fa.timing_mode() == fa.TIMING_DEFAULT == "ctc-int8"
    assert fa.timing_mode("CTC") == "ctc" and fa.timing_model("ctc") is fa.FA_MODEL
    monkeypatch.setenv("EG_PHONON_TIMING", "ctc")
    assert fa.timing_mode() == "ctc"
    with pytest.raises(ValueError):
        fa.timing_mode("attn")  # ptts nie wystawia uwagi modelu
    assert fa.FA_MODEL_INT8["from"] == fa.FA_MODEL["file"] and fa.FA_MODEL_INT8["quant"]["reduce_range"] is True


def test_sentence_key_depends_on_timing(monkeypatch):
    s = {"text": "Mrs. Rachel.", "tokens": toks("Mrs.", "Rachel.")}
    monkeypatch.setenv("EG_PHONON_TIMING", "ctc")
    k_fp32 = ab.sentence_key(s, "Easton", "phonon-31m")
    k_kok = ab.sentence_key(s, "af_heart", "kokoro")
    monkeypatch.setenv("EG_PHONON_TIMING", "ctc-int8")
    assert ab.sentence_key(s, "Easton", "phonon-31m") != k_fp32
    assert ab.sentence_key(s, "af_heart", "kokoro") == k_kok  # Kokoro bez zmian


def test_ensure_timing_model(monkeypatch, tmp_path):
    fp32 = tmp_path / fa.FA_MODEL["file"]
    fp32.write_bytes(b"fp32")
    monkeypatch.setenv("EG_PHONON_TIMING", "ctc")
    assert ab.ensure_timing_model(tmp_path, fp32) == fp32
    calls = []

    def fake_quant(src, dst):
        calls.append((src, dst))
        open(dst, "wb").write(b"int8")

    monkeypatch.setattr(fa, "quantize_int8", fake_quant)
    monkeypatch.setenv("EG_PHONON_TIMING", "ctc-int8")
    p = ab.ensure_timing_model(tmp_path, fp32, verify=False)
    assert p == tmp_path / fa.FA_MODEL_INT8["file"] and p.read_bytes() == b"int8" and len(calls) == 1
    assert not list(tmp_path.glob("*.part*"))
    ab.ensure_timing_model(tmp_path, fp32, verify=False)
    assert len(calls) == 1  # plik pochodny z cache — bez ponownej kwantyzacji
    with pytest.raises(RuntimeError, match="sha256"):
        ab.ensure_timing_model(tmp_path, fp32, verify=True)  # zły plik -> usunięty
    assert not p.exists()


def _fp32_model():
    import os
    from pathlib import Path

    d = Path(os.environ.get("EG_AUDIO_MODELS") or Path.home() / ".cache" / "eg-phonon").expanduser()
    p = d / fa.FA_MODEL["file"]
    return p if p.exists() and p.stat().st_size == fa.FA_MODEL["bytes"] else None


@pytest.mark.skipif(_fp32_model() is None, reason="brak modelu wav2vec2 fp32 w EG_AUDIO_MODELS")
def test_real_int8_matches_fp32(tmp_path, monkeypatch):
    pytest.importorskip("onnx")
    monkeypatch.setenv("EG_PHONON_TIMING", "ctc-int8")
    p = ab.ensure_timing_model(tmp_path, _fp32_model(), verify=True)  # te same bajty co na runnerach (sha256)
    rng = np.random.default_rng(0)
    t = np.arange(24000 * 2) / 24000
    x = (0.3 * np.sin(2 * np.pi * 220 * t) * (1 + np.sin(2 * np.pi * 3 * t)) + 0.01 * rng.standard_normal(len(t))).astype(np.float32)
    a, b = fa.Aligner(_fp32_model()).logprobs(x), fa.Aligner(p).logprobs(x)
    assert a.shape == b.shape and (a.argmax(1) == b.argmax(1)).mean() > 0.95
