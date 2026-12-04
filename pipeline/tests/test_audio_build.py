"""Audio Kokoro (KONTRAKT-AUDIO 04.12.2026): normalizacja, dopasowanie fonemów do tokenów, MP3 (ramki, niezależne
dekodowanie wycinków), metadane zgodne z kontraktem, status w manifeście, workflow. Bez modelu Kokoro: syntezator-atrapa
(sinusy); prawdziwy model tylko w teście oznaczonym, gdy modele są lokalnie (EG_AUDIO_MODELS)."""

import json
import re
import shutil
import sys
from pathlib import Path

import pytest
import yaml

from eg_pipeline import audio_build as ab

ROOT = Path(__file__).resolve().parents[2]
WF = ROOT / ".github" / "workflows"
from eg_pipeline import mp3codec  # noqa: E402

HAS_LIBS = mp3codec.available()
HAS_FFMPEG = shutil.which("ffmpeg") is not None
# „needs_ffmpeg” = jest JAKIKOLWIEK koder MP3 (ffmpeg albo libmp3lame+libmpg123 przez ctypes)
needs_mp3 = pytest.mark.skipif(not (HAS_FFMPEG or HAS_LIBS), reason="brak ffmpeg i bibliotek MP3")
needs_ffmpeg = pytest.mark.skipif(not HAS_FFMPEG, reason="brak ffmpeg")


# --- tekst --------------------------------------------------------------------------------------------------------------
def test_speech_text_matches_app_normalisation():
    assert ab.speech_text("She was _never_ idle--or so--they said.") == "She was never idle — or so — they said."
    assert ab.speech_text("Mrs. Rachel and Mr. Cuthbert") == "Mrs Rachel and Mr Cuthbert"
    assert ab.speech_text('  "Well,"  said  Anne. ') == '"Well," said Anne.'
    assert ab.speech_text("End of the road.") == "End of the road."  # zwykła kropka zostaje


def test_token_word():
    assert ab.token_word({"t": "housewife;"}) == "housewife"
    assert ab.token_word({"t": '"ran"'}) == "ran"
    assert ab.token_word({"t": "_never_"}) == "never"
    assert ab.token_word({"t": "neighbor's"}) == "neighbor's"
    assert ab.token_word({"t": "Sunday-school,"}) == "Sunday-school"
    assert ab.token_word({"t": "—"}) == ""


def _toks(words, upos=None):
    return [{"t": w, "sep": " ", "upos": (upos or {}).get(i, "VERB" if w.strip(".,").lower() == "read" else "X")}
            for i, w in enumerate(words)]


def test_homograph_read_past_in_narration():
    assert ab.homograph_overrides(_toks("She read the letter.".split())) == {1: "ɹˈɛd"}
    assert ab.homograph_overrides(_toks("He had read it".split())) == {2: "ɹˈɛd"}
    assert ab.homograph_overrides(_toks("I want to read it".split())) == {}
    assert ab.homograph_overrides(_toks("You can read it".split())) == {}
    assert ab.homograph_overrides(_toks("I read every day".split())) == {}  # 1. osoba: zostaje decyzja espeak
    assert ab.homograph_overrides(_toks(["the", "read"], {1: "NOUN"})) == {}


# --- dopasowanie fonemów ------------------------------------------------------------------------------------------------
def test_label_phonemes_merged_words():
    # espeak skleja „was a” -> wʌzɐ; „There are” -> ðɛɹˌɑːɹ
    sent = "ðɛɹˌɑːɹ wʌzɐ kˈæt."
    words = ["ðˈɛɹ", "ɑːɹ", "wʌz", "ɐ", "kˈæt"]
    labels, ratio = ab.label_phonemes(sent, words)
    assert ratio > 0.9
    got = {}
    for c, lab in zip(sent, labels):
        if lab is not None:
            got.setdefault(lab, "")
            got[lab] += c
    assert got == {0: "ðɛɹ", 1: "ˌɑːɹ", 2: "wʌz", 3: "ɐ", 4: "kˈæt"}
    assert labels[sent.index(".")] is None and labels[sent.index(" ")] is None


def test_label_phonemes_is_monotonic_and_total():
    sent = "hiː hæd ɹˈɛd ðə bˈʊk; ɹˈiːdɪŋ ɪz fˈʌn."
    words = ["hˈiː", "hˈæd", "ɹˈiːd", "ðə", "bˈʊk", "ɹˈiːdɪŋ", "ˈɪz", "fˈʌn"]
    labels, ratio = ab.label_phonemes(sent, words)
    seq = [lab for c, lab in zip(sent, labels) if ab._is_phone(c)]
    assert None not in seq and seq == sorted(seq) and set(seq) == set(range(8)) and ratio > 0.8


def test_apply_overrides_replaces_only_that_word():
    sent = "ʃiː ɹˈiːd ðə lˈɛɾɚ."
    labels, _ = ab.label_phonemes(sent, ["ʃˈiː", "ɹˈiːd", "ðə", "lˈɛɾɚ"])
    new, nl = ab.apply_overrides(sent, labels, {1: "ɹˈɛd"})
    assert new == "ʃiː ɹˈɛd ðə lˈɛɾɚ." and len(nl) == len(new)
    assert "".join(c for c, lab in zip(new, nl) if lab == 1) == "ɹˈɛd"


def test_match_timings_and_word_times_cover_every_token():
    chars = "ab cd, ef."
    labels = [0, 0, None, 1, 1, None, None, 3, 3, None]  # token 2 (np. „—”) bez fonemów
    timed = [(c, i * 0.1, i * 0.1 + 0.1) for i, c in enumerate(chars) if c != " "]  # spacje zgubione jak w kokoro-onnx
    times = ab.match_timings(chars, timed)
    assert times[2] is None and times[0] == (0.0, 0.1)
    words, missing = ab.word_times(labels, times, 4)
    assert [w[0] for w in words] == [0, 1, 2, 3] and missing == 1
    assert words[0][1:] == [0.0, 0.2] and words[2][1] == words[2][2] == words[1][2]  # odcinek zerowy na granicy
    assert all(w[1] <= w[2] for w in words)


def test_tighten_trims_trailing_pause():
    np = pytest.importorskip("numpy")
    sr = ab.SAMPLE_RATE
    audio = np.concatenate([np.sin(np.arange(sr // 2) * 0.3).astype("f4") * 0.5, np.zeros(sr // 2, "f4")])
    out = ab.tighten([[0, 0.0, 0.95]], audio)
    assert out[0][1] == 0.0 and 0.49 <= out[0][2] <= 0.52
    # pierwszy wyraz zaczyna się od początku mowy, gdy czasy z durations się spóźniają
    audio2 = np.concatenate([np.zeros(sr // 20, "f4"), audio])
    out2 = ab.tighten([[0, 0.12, 0.5], [1, 0.5, 0.9]], audio2)
    assert abs(out2[0][1] - 0.05) < 0.011 and out2[1][1] == 0.5


# --- MP3 ----------------------------------------------------------------------------------------------------------------
def _tone(sec, freq=440.0, amp=0.4):
    np = pytest.importorskip("numpy")
    t = np.arange(int(sec * ab.SAMPLE_RATE)) / ab.SAMPLE_RATE
    return (np.sin(2 * np.pi * freq * t) * amp).astype("f4")


@needs_mp3
def test_encode_frames_and_independent_slices():
    np = pytest.importorskip("numpy")
    parts = [ab.encode_mp3(_tone(d, f)) for d, f in ((0.7, 300), (1.3, 500), (0.25, 800))]
    for p in parts:
        assert p[:3] != b"ID3" and len(p) % ab.FRAME_BYTES == 0
        assert ab.check_frames(p) == len(p) // ab.FRAME_BYTES
    whole = b"".join(parts)
    pos = 0
    for p, f in zip(parts, (300, 500, 800)):
        sl = whole[pos:pos + len(p)]
        y = ab.decode_mp3(sl)  # wycinek bajtów dekodowany samodzielnie
        assert len(y) == len(p) // ab.FRAME_BYTES * ab.FRAME_SAMPLES
        spec = np.abs(np.fft.rfft(y))
        peak_hz = np.argmax(spec) * ab.SAMPLE_RATE / len(y)
        assert abs(peak_hz - f) < 15
        pos += len(p)
    assert len(ab.decode_mp3(whole)) == len(whole) // ab.FRAME_BYTES * ab.FRAME_SAMPLES


@needs_mp3
def test_encoder_delay_is_lame_default():
    assert ab.measure_encoder_delay() == 1105  # 576 (koder) + 529 (dekoder), 46 ms przy 24 kHz


@needs_ffmpeg
@pytest.mark.skipif(not HAS_LIBS, reason="brak libmp3lame/libmpg123")
def test_lame_ctypes_bytes_identical_to_ffmpeg(monkeypatch):
    """Kodowanie bez ffmpeg (ctypes libmp3lame) = bajt w bajt ffmpeg -c:a libmp3lame; dekoder mpg123 ≈ ffmpeg."""
    np = pytest.importorskip("numpy")
    rng = np.random.default_rng(7)
    sigs = [_tone(d, f) for d, f in ((0.0005, 300), (0.024, 500), (0.048, 700), (1.3, 220), (2.71, 180))]
    sigs.append((rng.standard_normal(40000) * 0.3).astype("f4"))
    sigs.append(np.clip(rng.standard_normal(9000) * 0.9, -1.4, 1.4).astype("f4"))  # przesterowanie > 1.0
    for x in sigs:
        monkeypatch.setenv("EG_MP3_BACKEND", "ffmpeg")
        ref = ab.encode_mp3(x)
        ref_pcm = ab.decode_mp3(ref)
        monkeypatch.setenv("EG_MP3_BACKEND", "lame")
        assert ab.encode_mp3(x) == ref, len(x)
        y = ab.decode_mp3(ref)
        assert len(y) == len(ref_pcm) == len(ref) // ab.FRAME_BYTES * ab.FRAME_SAMPLES
        assert float(np.abs(y - ref_pcm).max()) < 1e-4
    assert ab.measure_encoder_delay() == 1105
    assert mp3codec.encoder_delay() + mp3codec.DECODER_DELAY == 1105


def test_check_frames_rejects_id3_and_partial():
    with pytest.raises(ValueError):
        ab.check_frames(b"ID3" + b"\0" * 93)
    with pytest.raises(ValueError):
        ab.check_frames(b"\xff\xf3\x44\xc4" + b"\0" * 50)
    reservoir = bytearray(b"\xff\xf3\x44\xc4" + b"\0" * 92)
    reservoir[4] = 7
    with pytest.raises(ValueError):
        ab.check_frames(bytes(reservoir))


# --- batch z atrapą syntezatora -----------------------------------------------------------------------------------------
class FakeEngine:
    """Fonem = znak; synteza: 60 ms sinusa na znak (spacje/interpunkcja = cisza)."""

    vocab = None

    def __init__(self):
        self.calls = 0

    def phonemize_sentence(self, text):
        return " ".join(text.lower().split())

    def phonemize_words(self, words):
        return [w.lower() for w in words]

    def synth(self, ph):
        np = pytest.importorskip("numpy")
        self.calls += 1
        step = int(0.06 * ab.SAMPLE_RATE)
        chunks, timed = [], []
        for i, c in enumerate(ph):
            if c.isalpha():
                chunks.append(_tone(0.06, 200 + 20 * (i % 10)))
            else:
                chunks.append(np.zeros(step, "f4"))
            timed.append((c, i * 0.06, (i + 1) * 0.06))
        return np.concatenate(chunks), timed


def _batch():
    # tokeny jak w batchach: interpunkcja przy wyrazie, „--” jako separator (sep), kursywa w podkreślnikach
    spec = [("Mrs. Lynde read the book.", [("Mrs.", " "), ("Lynde", " "), ("read", " "), ("the", " "), ("book.", " ")]),
            ("She was _never_ idle--never.", [("She", " "), ("was", " "), ("_never_", " "), ("idle", " "), ("never.", "--")]),
            ('"Well," said Anne.', [('"Well,"', " "), ("said", " "), ("Anne.", " ")])]
    sents = []
    for i, (text, toks) in enumerate(spec):
        tokens = [{"t": t, "sep": sep, "k": t.strip('_".,').lower(), "upos": "VERB" if t == "read" else "X"} for t, sep in toks]
        sents.append({"sentence_id": f"g45:c01:s{i + 1:04d}", "chapter": 1, "para": 1, "text": text, "tokens": tokens})
    return {"schema_version": "2.0", "book_id": "gutenberg:45", "batch": 7, "chapters": [{"chapter": 1, "sentences": sents}]}


@needs_mp3
def test_build_batch_contract_and_cache(tmp_path):
    batch = _batch()
    eng = FakeEngine()
    data, meta, stats = ab.build_batch(batch, 45, 7, eng, "af_heart", tmp_path, delay_samples=1105)
    assert eng.calls == 3 and stats["cached"] == 0
    assert ab.validate_meta(meta, batch) == []
    assert meta["asset"] == "b007.mp3" and meta["release"] == "audio-g45" and meta["book"] == "45" and meta["n"] == 7
    assert meta["bytes"] == len(data) and meta["voice"] == "af_heart" and meta["encoder_delay"] == round(1105 / 24000, 6)
    s0 = meta["sentences"][0]
    assert s0["b0"] == 0 and len(s0["words"]) == len(batch["chapters"][0]["sentences"][0]["tokens"])
    assert s0["words"][0][1] >= meta["encoder_delay"] - 0.001  # czasy przesunięte o opóźnienie kodera
    v = ab.verify_audio(data, meta)
    assert v["errors"] == [] and v["slices_ok"] == 3 and abs(v["whole_s"] - v["sum_dur_s"]) < 1e-6
    # kontrakt JSON: dokładnie te pola zdania
    assert set(s0) == {"sid", "b0", "b1", "dur", "words"}
    json.dumps(meta)
    # ponowienie: wszystko z cache, bez syntezy
    data2, meta2, stats2 = ab.build_batch(batch, 45, 7, None, "af_heart", tmp_path, delay_samples=1105)
    assert stats2["cached"] == 3 and data2 == data and meta2["sentences"] == meta["sentences"]


@needs_mp3
def test_build_batch_deadline_keeps_done_sentences(tmp_path):
    batch = _batch()
    with pytest.raises(ab.DeadlineReached):
        ab.build_batch(batch, 45, 7, FakeEngine(), "af_heart", tmp_path, delay_samples=1105, deadline=1.0)
    eng = FakeEngine()
    ab.build_batch(batch, 45, 7, eng, "af_heart", tmp_path, delay_samples=1105)
    assert eng.calls == 3


@needs_mp3
def test_shards_then_merge_identical_to_single_job(tmp_path):
    """Synteza w shardach (osobne cache jak na osobnych runnerach) + scalenie bez silnika = te same bajty i metadane."""
    batch = _batch()
    sents = ab.sentences_of(batch)
    data1, meta1, _ = ab.build_batch(batch, 45, 7, FakeEngine(), "af_heart", tmp_path / "single", delay_samples=1105)
    assign = ab.assign_shards(sents, 2)
    assert sorted(set(assign)) == [0, 1]
    merged = tmp_path / "merged" / "af_heart"
    merged.mkdir(parents=True)
    calls = 0
    for k in (0, 1):
        eng = FakeEngine()
        d, m, st = ab.build_batch(batch, 45, 7, eng, "af_heart", tmp_path / f"s{k}",
                                  delay_samples=1105, select={i for i, x in enumerate(assign) if x == k})
        assert d == b"" and m == {} and st["sentences"] == assign.count(k)
        calls += eng.calls
        for f in (tmp_path / f"s{k}" / "af_heart").iterdir():  # download-artifact merge-multiple
            shutil.copy(f, merged / f.name)
    assert calls == len(sents)  # każde zdanie syntetyzowane dokładnie raz
    data2, meta2, st2 = ab.build_batch(batch, 45, 7, None, "af_heart", tmp_path / "merged", delay_samples=1105)
    assert st2["cached"] == len(sents) and data2 == data1
    meta1.pop("created"), meta2.pop("created")
    assert meta2 == meta1


@needs_mp3
def test_merge_without_all_shards_is_resumable(tmp_path):
    batch = _batch()
    ab.build_batch(batch, 45, 7, FakeEngine(), "af_heart", tmp_path, delay_samples=1105, select={0})
    with pytest.raises(ab.MissingSentences):
        ab.build_batch(batch, 45, 7, None, "af_heart", tmp_path, delay_samples=1105)


@needs_mp3
def test_quick_start_window_partial_meta(tmp_path):
    """Szybki start: okno K zdań od miejsca czytelnika = te same bajty zdań co w pełnym pliku, meta z partial:true."""
    batch = _batch()
    sents = ab.sentences_of(batch)
    win = ab.window_indices(sents, sents[1]["sentence_id"], 5)
    assert win == [1, 2] and ab.window_indices(sents, "g45:c09:s9999", 5) == []
    eng = FakeEngine()
    data, meta, st = ab.build_batch(batch, 45, 7, eng, "af_heart", tmp_path, delay_samples=1105, window=win)
    assert eng.calls == 2 and meta["partial"] is True and st["sentences"] == 2
    assert [s["sid"] for s in meta["sentences"]] == [sents[1]["sentence_id"], sents[2]["sentence_id"]]
    assert meta["sentences"][0]["b0"] == 0 and meta["bytes"] == len(data)
    assert ab.validate_meta(meta, batch) == []
    full, fmeta, _ = ab.build_batch(batch, 45, 7, FakeEngine(), "af_heart", tmp_path, delay_samples=1105)
    assert "partial" not in fmeta
    f1 = fmeta["sentences"][1]
    assert data == full[f1["b0"]:fmeta["sentences"][2]["b1"]]  # zdania z okna trafiają do cache i do pełnego pliku 1:1
    for a, b in zip(meta["sentences"], fmeta["sentences"][1:]):
        assert a["words"] == b["words"] and a["dur"] == b["dur"]
    bad = dict(meta, sentences=[meta["sentences"][1]] + [dict(meta["sentences"][0], b0=meta["sentences"][1]["b1"] - 0)])
    assert ab.validate_meta(bad, batch)


def _fake_engine():
    return FakeEngine()


def _batch_long(n=9):
    """_batch() powielony do `n` zdań o różnej długości (kolejność syntezy w puli ≠ kolejność batcha)."""
    base = ab.sentences_of(_batch())
    sents = []
    for i in range(n):
        s = json.loads(json.dumps(base[i % len(base)]))
        extra = ["and", "so", "on"] * (i % 4)
        s["text"] = " ".join([s["text"]] + extra)
        s["tokens"] += [{"t": w, "sep": " ", "k": w, "upos": "X"} for w in extra]
        s["sentence_id"] = f"g45:c01:s{i + 1:04d}"
        sents.append(s)
    return {"schema_version": "2.0", "book_id": "gutenberg:45", "batch": 7, "chapters": [{"chapter": 1, "sentences": sents}]}


@needs_mp3
def test_process_pool_identical_to_single_process(tmp_path):
    """N procesów roboczych (spawn) = te same bajty pliku, metadane i cache zdań co synteza w jednym procesie."""
    batch = _batch_long()
    data1, meta1, st1 = ab.build_batch(batch, 45, 7, FakeEngine(), "af_heart", tmp_path / "one", delay_samples=1105)
    with ab.SynthPool(2, _fake_engine) as pool:
        data2, meta2, st2 = ab.build_batch(batch, 45, 7, pool, "af_heart", tmp_path / "two", delay_samples=1105)
    assert data2 == data1 and st2["procs"] == 2 and st2["cached"] == 0
    assert sum(w["sentences"] for w in st2["workers"]) == len(ab.sentences_of(batch))
    meta1.pop("created"), meta2.pop("created")
    assert meta2 == meta1
    c1, c2 = tmp_path / "one" / "af_heart", tmp_path / "two" / "af_heart"
    assert sorted(f.name for f in c1.iterdir()) == sorted(f.name for f in c2.iterdir())
    assert all((c1 / f.name).read_bytes() == f.read_bytes() for f in c2.iterdir())
    # ponowienie z pulą: wszystko z cache, procesy nie startują
    pool = ab.SynthPool(2, _fake_engine)
    data3, _, st3 = ab.build_batch(batch, 45, 7, pool, "af_heart", tmp_path / "two", delay_samples=1105)
    assert data3 == data1 and st3["cached"] == len(ab.sentences_of(batch)) and pool._ex is None


@needs_mp3
def test_process_pool_window_shard_and_deadline(tmp_path):
    batch = _batch_long()
    sents = ab.sentences_of(batch)
    win = ab.window_indices(sents, sents[2]["sentence_id"], 5)
    d1, m1, _ = ab.build_batch(batch, 45, 7, FakeEngine(), "af_heart", tmp_path / "one", delay_samples=1105, window=win)
    with ab.SynthPool(2, _fake_engine) as pool:
        d2, m2, st = ab.build_batch(batch, 45, 7, pool, "af_heart", tmp_path / "two", delay_samples=1105, window=win)
        assert d2 == d1 and m2["partial"] is True and st["sentences"] == 5
        m1.pop("created"), m2.pop("created")
        assert m2 == m1
        sel = {0, 1, 7}
        d, m, st = ab.build_batch(batch, 45, 7, pool, "af_heart", tmp_path / "sh", delay_samples=1105, select=sel)
        assert d == b"" and m == {} and st["sentences"] == 3 and len(list((tmp_path / "sh" / "af_heart").glob("*.mp3"))) == 3
        with pytest.raises(ab.DeadlineReached):
            ab.build_batch(batch, 45, 7, pool, "af_heart", tmp_path / "dl", delay_samples=1105, deadline=1.0)


class CrashingEngine(FakeEngine):
    """W procesie roboczym ginie (jak po OOM) na zdaniu z „anne”; w procesie głównym działa normalnie."""

    def synth(self, ph):
        import multiprocessing
        import os

        if "anne" in ph and multiprocessing.parent_process() is not None:
            os._exit(9)
        return super().synth(ph)


def _crashing_engine():
    return CrashingEngine()


@needs_mp3
def test_process_pool_broken_falls_back_to_single_process(tmp_path):
    batch = _batch_long()
    data1, meta1, _ = ab.build_batch(batch, 45, 7, FakeEngine(), "af_heart", tmp_path / "one", delay_samples=1105)
    with ab.SynthPool(2, _crashing_engine) as pool:
        data2, meta2, st = ab.build_batch(batch, 45, 7, pool, "af_heart", tmp_path / "two", delay_samples=1105)
    assert st["pool_broken"] is True and data2 == data1
    meta1.pop("created"), meta2.pop("created")
    assert meta2 == meta1


def test_audio_procs_env(monkeypatch):
    monkeypatch.delenv("EG_AUDIO_PROCS", raising=False)
    assert ab.audio_procs() == ab.cpu_count() >= 1
    monkeypatch.setenv("EG_AUDIO_PROCS", "3")
    assert ab.audio_procs() == 3
    monkeypatch.setenv("EG_AUDIO_PROCS", "0")
    assert ab.audio_procs() == 1
    monkeypatch.delenv("EG_AUDIO_ORT_THREADS", raising=False)
    assert ab.ort_threads() == 1


def test_assign_shards_balanced_and_deterministic():
    sents = [{"text": "x" * n} for n in (300, 20, 250, 40, 180, 90, 60, 120, 10, 200)]
    a = ab.assign_shards(sents, 3)
    assert a == ab.assign_shards(sents, 3) and sorted(set(a)) == [0, 1, 2]
    load = [sum(len(s["text"]) + 20 for s, k in zip(sents, a) if k == j) for j in range(3)]
    assert max(load) - min(load) <= 320  # LPT: różnica najwyżej ~najdłuższe zdanie
    assert ab.assign_shards(sents, 1) == [0] * len(sents)
    big = {"chapters": [{"sentences": [{"text": "y" * 100}] * 250}]}
    assert ab.shard_count(big) == 5 and ab.shard_count(big, max_shards=3) == 3 and ab.shard_count(_batch()) == 1


def test_validate_meta_catches_errors():
    meta = {"v": 1, "book": "45", "n": 1, "voice": "af_heart", "format": "mp3", "bitrate": 32000, "sample_rate": 24000,
            "bytes": 192, "asset": "b001.mp3", "release": "audio-g45", "created": "2026-12-04T10:00:00Z",
            "sentences": [{"sid": "g45:c01:s0001", "b0": 0, "b1": 192, "dur": 0.048, "words": [[0, 0.0, 0.04]]}]}
    assert ab.validate_meta(meta) == []
    bad = json.loads(json.dumps(meta))
    bad["sentences"][0]["b1"] = 150
    assert any("ramki" in e for e in ab.validate_meta(bad))
    bad = json.loads(json.dumps(meta))
    bad["sentences"][0]["words"] = [[1, 0.0, 0.04]]
    assert ab.validate_meta(bad)
    bad = json.loads(json.dumps(meta))
    bad["asset"] = "b1.mp3"
    assert ab.validate_meta(bad)


# --- manifest -----------------------------------------------------------------------------------------------------------
def _manifest():
    return {"book": {"text_hash": "h"}, "batches": [{"n": 1, "status": "ready"}, {"n": 2, "status": "ready"}]}


def test_audio_updater():
    m = ab.audio_updater([1], "processing")(_manifest())
    assert m["batches"][0]["audio"] == "processing" and "audio" not in m["batches"][1]
    m = ab.audio_updater([1], "ready", nbytes=1234)(m)
    assert m["batches"][0] == {"n": 1, "status": "ready", "audio": "ready", "audio_bytes": 1234}
    assert ab.audio_updater([1], "failed", only_from=("processing",))(json.loads(json.dumps(m))) is None  # ready ≠ processing
    m2 = ab.audio_updater([1], "processing")(json.loads(json.dumps(m)))
    assert "audio_bytes" not in m2["batches"][0]
    assert ab.audio_updater([1], "ready", nbytes=1234)(json.loads(json.dumps(m))) is None  # bez zmian
    assert ab.audio_updater([1], "ready")(None) is None
    with pytest.raises(ValueError):
        ab.audio_updater([1], "done")


def test_manifest_contract_accepts_audio_fields():
    sys.path.insert(0, str(ROOT / "packages" / "contracts" / "python"))
    import eg_contracts as c

    fx = json.loads((ROOT / "packages/contracts/fixtures/valid/book-manifest.batches.json").read_text(encoding="utf-8"))
    assert c.check_batch_manifest(fx) == []
    fx["batches"][0]["audio"] = "ready"
    fx["batches"][0]["audio_bytes"] = 123
    assert c.check_batch_manifest(fx) == []
    fx["batches"][0]["audio"] = "done"
    assert c.check_batch_manifest(fx)
    fx["batches"][0]["audio"] = "failed"
    fx["batches"][0]["extra"] = 1
    assert c.check_batch_manifest(fx)


def test_cmd_check(monkeypatch, capsys, tmp_path):
    out = tmp_path / "out.txt"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))

    class Br:
        def __init__(self, m):
            self.m = m

        def get_json(self, path):
            return self.m, "sha"

    m = {"book": {"text_hash": "h"}, "batches": [{"n": 1, "status": "ready", "audio": "ready"}, {"n": 2, "status": "pending"},
                                                 {"n": 3, "status": "ready"}]}
    for n, force, exp in ((1, False, "skip=true"), (1, True, "skip=false"), (2, False, "skip=true"), (3, False, "skip=false")):
        out.write_text("")
        ab.cmd_check(Br(m), 45, n, force)
        assert exp in out.read_text(), (n, force)


# --- workflow -----------------------------------------------------------------------------------------------------------
def test_audio_workflow():
    wf = yaml.safe_load((WF / "audio.yml").read_text(encoding="utf-8"))
    on = wf[True]
    for trig in ("workflow_dispatch", "workflow_call"):
        assert {"book", "batches", "voice"} <= set(on[trig]["inputs"])
    job = wf["jobs"]["audio"]
    assert job["uses"] == "./.github/workflows/audio-batch.yml" and job["permissions"]["contents"] == "write"
    assert "fromJSON(needs.params.outputs.list)" in job["strategy"]["matrix"]["batch"]
    assert "matrix.batch" in job["concurrency"]["group"] and {"book", "batch", "voice", "force", "target_branch"} <= set(job["with"])

    text = (WF / "audio-batch.yml").read_text(encoding="utf-8")
    bw = yaml.safe_load(text)
    assert set(bw[True]) == {"workflow_call"}
    guard, shard, merge = bw["jobs"]["guard"], bw["jobs"]["shard"], bw["jobs"]["merge"]
    # strażnik: po check wszystko warunkowe; plan -> lista shardów
    names = [s.get("name", "") for s in guard["steps"]]
    g = names.index("Audio do zrobienia? (strażnik)")
    for st in guard["steps"][g + 1:]:
        assert "steps.guard.outputs.skip != 'true'" in st.get("if", ""), st.get("name")
    assert "audio_build plan" in text and "--to processing" in text
    assert shard["if"] == "needs.guard.outputs.skip != 'true'" and "fromJSON(needs.guard.outputs.shards)" in shard["strategy"]["matrix"]["shard"]
    assert shard["timeout-minutes"] == 60 and "--shard \"$SHARD\" --shards \"$SHARDS\"" in text
    # cache: modele po wersji, zdania (restore + save always, klucz per shard), artefakt dla scalania
    keys = [str(st.get("with", {}).get("key", "")) for st in shard["steps"]]
    assert any(k.startswith("kokoro-v1.0-timestamped-fp32-") for k in keys)
    assert sum(1 for k in keys if k.startswith("audio-sent-") and "matrix.shard" in k) == 2
    assert any("upload-artifact" in st.get("uses", "") for st in shard["steps"])
    # scalanie: bez modelu, kolejność asset -> meta -> manifest, statusy failed/pending
    # scalanie NIE zależy od szybkiego startu (błąd quick nie psuje pełnego batcha); quick tylko w audio.yml
    assert "always()" in merge["if"] and merge["permissions"]["contents"] == "write" and merge["needs"] == ["guard", "shard"]
    assert "quick" not in bw["jobs"] and "needs.quick" not in text
    # bez apt-get install ffmpeg w zwykłej ścieżce: biblioteki MP3 (sha256) w shardzie i scalaniu; apt tylko awaryjnie
    for job in (shard, merge):
        st = next(st for st in job["steps"] if st.get("name", "").startswith("Biblioteki MP3"))
        assert st["run"].lstrip().startswith("python -m eg_pipeline.audio_build mp3libs ||")
    mnames = [st.get("name", "") for st in merge["steps"]]
    assert mnames.index("Pełny plik jako artefakt runu (naprawa po szybkim starcie)") < mnames.index("Plik audio do release audio-g<num>")
    assert mnames.index("Metadane i status audio -> ready") < mnames.index("Kontrola, że w release jest pełny plik")
    mtext = yaml.safe_dump(merge, allow_unicode=True)
    assert "--merge" in mtext and "--verify" in mtext and "eg_pipeline.audio_build models" not in mtext
    order = [st.get("name", "") for st in merge["steps"]]
    assert order.index("Zdania wszystkich shardów") < order.index("Scalanie (bez modelu) i weryfikacja wycinków") \
        < order.index("Plik audio do release audio-g<num>") < order.index("Metadane i status audio -> ready")
    assert "gh release upload" in text and "--clobber" in text and 'tag="audio-g$NUM"' in text
    assert "audio_build publish" in text and "--to failed" in text and "--to pending" in text
    assert ab.MODEL["id"].endswith("dd4401a9") and "dd4401a9" in text
    for t in (text, (WF / "audio.yml").read_text(encoding="utf-8")):
        for line in t.splitlines():
            if "uses: actions/" in line:
                assert re.search(r"@[0-9a-f]{40} # v", line), line  # akcje przypięte do SHA


def test_audio_quick_job_without_params():
    wf = yaml.safe_load((WF / "audio.yml").read_text(encoding="utf-8"))
    q = wf["jobs"]["quick"]
    assert "needs" not in q and q["if"] == "inputs.from_sid != ''" and q["permissions"]["contents"] == "write"
    assert q["continue-on-error"] is True  # błąd szybkiego startu nie daje failure całego runu
    names = [st.get("name", "") for st in q["steps"]]
    runs = "\n".join(st.get("run", "") for st in q["steps"])
    assert "quick-target" in runs and "apt-get install" in runs.split("mp3libs ||", 1)[1].split("}", 1)[0]
    assert runs.count("apt-get install") == 2 and "mp3libs ||" in runs  # apt tylko w gałęzi awaryjnej
    order = [names.index(n) for n in ("Batch czytelnika i strażnik", "Biblioteki MP3 (libmp3lame + libmpg123, sha256)",
                                      "Synteza okna od miejsca czytelnika", "Pełne audio jeszcze nie opublikowane?",
                                      "Tymczasowy plik audio do release audio-g<num>", "Kontrola po wysłaniu (pełne audio w międzyczasie?)",
                                      "Przywróć pełny plik w release", "Metadane szybkiego startu (partial)")]
    assert order == sorted(order)
    pub = q["steps"][names.index("Metadane szybkiego startu (partial)")]
    assert pub["if"] == "steps.after.outputs.partial == 'true'" and "--partial" in pub["run"]
    # matryca batchy nie dostaje już from_sid (scalanie nie czeka na quick)
    assert "from_sid" not in wf["jobs"]["audio"]["with"] and wf["jobs"]["audio"]["needs"] == "params"


def test_partial_ok_and_quick_target_cli(monkeypatch, tmp_path):
    """Regresja run 47320436399: partial-ok nie ma --out (AttributeError 'out'); quick-target znajduje batch czytelnika."""
    out = tmp_path / "out.txt"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    monkeypatch.setenv("REPO", "o/r")
    monkeypatch.setenv("GH_TOKEN", "t")
    from eg_pipeline import ghbranch

    m = {"batches": [{"n": 1, "first_sid": "g45:c01:s0001", "last_sid": "g45:c02:s0040", "status": "ready", "audio": "ready"},
                     {"n": 2, "first_sid": "g45:c02:s0041", "last_sid": "g45:c04:s0010", "status": "ready", "audio": "processing"},
                     {"n": 3, "first_sid": "g45:c04:s0011", "last_sid": "g45:c05:s0090", "status": "pending"}]}
    files = {"books/45/manifest.json": m, "books/45/audio/002.json": {"partial": True, "bytes": 96},
             "books/45/audio/001.json": {"bytes": 960}}
    monkeypatch.setattr(ghbranch.GitHubBranch, "get_json", lambda self, path: (files.get(path), "sha"))

    def run(*args):
        out.write_text("")
        assert ab.main(list(args)) == 0
        return dict(line.split("=", 1) for line in out.read_text().splitlines())

    assert run("partial-ok", "--book", "45", "--batch", "2")["partial"] == "true"
    r = run("partial-ok", "--book", "45", "--batch", "1")
    assert r["partial"] == "false" and r["full_bytes"] == "960"
    assert run("partial-ok", "--book", "45", "--batch", "3")["partial"] == "true"  # brak metadanych
    r = run("quick-target", "--book", "gutenberg:45", "--batches", "1-3", "--from-sid", "g45:c03:s0005")
    assert r == {"num": "45", "voice": "af_heart", "target": "books", "skip": "false", "reason": "todo", "batch": "2"}
    assert run("quick-target", "--book", "45", "--batches", "2", "--from-sid", "g45:c02:s0041")["batch"] == "2"
    assert run("quick-target", "--book", "45", "--batches", "1-3", "--from-sid", "g45:c01:s0003")["reason"] == "audio-ready"
    assert run("quick-target", "--book", "45", "--batches", "1-3", "--from-sid", "g45:c04:s0011")["reason"] == "text-not-ready"
    assert run("quick-target", "--book", "45", "--batches", "3", "--from-sid", "g45:c03:s0001")["reason"] == "not-in-range"
    assert run("quick-target", "--book", "45", "--batches", "1-3", "--from-sid", "g45:c09:s0001")["reason"] == "sid-not-found"
    assert ab.main(["quick-target", "--book", "x45", "--batches", "1", "--from-sid", "g45:c01:s0001"]) == 2
    assert ab.main(["quick-target", "--book", "45", "--batches", "1", "--from-sid", "g45:c01:s0001", "--voice", "Bad"]) == 2


def test_book_workflow_calls_audio():
    wf = yaml.safe_load((WF / "book.yml").read_text(encoding="utf-8"))
    inp = wf[True]["workflow_dispatch"]["inputs"]
    assert inp["audio"].get("type", "string") == "string" and inp["audio"]["default"] == "true"  # Worker wysyła 'true'/'false'
    job = wf["jobs"]["audio"]
    assert job["uses"] == "./.github/workflows/audio.yml" and job["needs"] == ["params", "build"]
    assert "always()" in job["if"] and "outputs.audio == 'true'" in job["if"] and job["permissions"]["contents"] == "write"
    assert wf["jobs"]["params"]["outputs"]["audio"]
    assert inp["from_sid"]["default"] == "" and "inputs.from_sid" in job["with"]["from_sid"]  # przeskok -> szybki start


# --- prawdziwy model (opcjonalnie) --------------------------------------------------------------------------------------
def _models_present():
    try:
        import kokoro_onnx  # noqa: F401
    except ImportError:
        return False
    d = ab.models_dir()
    return all((d / s["file"]).exists() for s in (ab.MODEL, ab.VOICES))


@needs_mp3
@pytest.mark.skipif(not _models_present(), reason="brak kokoro-onnx albo modeli w EG_AUDIO_MODELS")
def test_real_kokoro_sentence(tmp_path):
    mp, vp = ab.ensure_models(verify=False)
    eng = ab.Engine(mp, vp, "af_heart")
    s = {"sentence_id": "g45:c01:s0001", "text": "She read the letter twice--then smiled.",
         "tokens": _toks(["She", "read", "the", "letter", "twice--then", "smiled."])}
    audio, words, ph, q = ab.synth_sentence(eng, s)
    assert "ɹˈɛd" in ph and words is not None and len(words) == 6 and q["ratio"] > 0.7
    assert all(words[i][1] <= words[i + 1][1] for i in range(5))


@needs_mp3
@pytest.mark.skipif(not _models_present(), reason="brak kokoro-onnx albo modeli w EG_AUDIO_MODELS")
def test_real_kokoro_pool_identical(tmp_path):
    """Prawdziwy model: 2 procesy × 1 wątek ORT = bajty i metadane jak 1 proces × 1 wątek."""
    mp, vp = ab.ensure_models(verify=False)
    batch = {"chapters": [{"chapter": 1, "sentences": [
        {"sentence_id": f"g45:c01:s{i + 1:04d}", "text": t, "tokens": _toks(t.split())}
        for i, t in enumerate(["She read the letter twice--then smiled.", "Mrs. Lynde was at home.", "It rained."])]}]}
    d1, m1, _ = ab.build_batch(batch, 45, 1, ab.Engine(mp, vp, "af_heart", threads=1), "af_heart", tmp_path / "a")
    with ab.SynthPool.for_models(2, mp, vp, "af_heart", threads=1) as pool:
        d2, m2, _ = ab.build_batch(batch, 45, 1, pool, "af_heart", tmp_path / "b")
    m1.pop("created"), m2.pop("created")
    assert d1 == d2 and m1 == m2
