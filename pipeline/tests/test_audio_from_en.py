"""audio-from-en (04.12.2026): szybki start audio z SAMEGO angielskiego — plik częściowy EN z pipeline'u (te same sid i tokeny
co pełny batch), czekanie na tekst okna (audio_text), quick-target --wait-text, build --text-wait, workflow book.yml/audio.yml.
Atrapy modelu językowego i syntezatora; bez sieci."""

import json
import shutil
from pathlib import Path

import pytest
import yaml

from eg_pipeline import audio_build as ab
from eg_pipeline import audio_text as at
from eg_pipeline import mp3codec

ROOT = Path(__file__).resolve().parents[2]
WF = ROOT / ".github" / "workflows"
needs_mp3 = pytest.mark.skipif(not (shutil.which("ffmpeg") or mp3codec.available()), reason="brak ffmpeg i bibliotek MP3")


def _doc(sids, en_only=None, partial=True):
    sents = [{"sentence_id": s, "chapter": 6, "para": 1, "text": f"Word {i} here.",
              "tokens": [{"t": "Word"}, {"t": str(i)}, {"t": "here."}]} for i, s in enumerate(sids)]
    d = {"schema_version": "2.0", "book_id": "gutenberg:16", "batch": 6, "chapters": [{"chapter": {"n": 6}, "sentences": sents}]}
    if partial:
        d["partial"] = {"from_sid": sids[0], "last_sid": sids[-1], "sentences": len(sids)}
        if en_only:
            d["partial"]["en_only"] = True
    return d


class Br:
    """Gałąź-atrapa: `timeline` = lista (od której próby, ścieżka, dokument/bajty)."""

    def __init__(self, timeline):
        self.timeline, self.calls = timeline, []

    def get(self, path):
        self.calls.append(path)
        n = sum(1 for c in self.calls if c.endswith(".partial.json"))
        hit = None
        for k, p, d in self.timeline:
            if p == path and n >= k:
                hit = d
        if hit is None:
            return None, None
        return (hit if isinstance(hit, bytes) else json.dumps(hit).encode()), "sha"


class Clock:
    def __init__(self):
        self.t = 0.0

    def now(self):
        return self.t

    def sleep(self, s):
        self.t += s


SIDS = [f"g16:c06:s{i:04d}" for i in range(100, 112)]
PART, FULL = "books/16/batches/006.partial.json", "books/16/batches/006.json"


def test_wait_for_en_partial():
    c = Clock()
    br = Br([(3, PART, b"{niepe"), (5, PART, _doc(SIDS, en_only=True))])
    doc, kind, waited = at.wait_for_text(br, 16, 6, SIDS[2], 60, now=c.now, sleep=c.sleep, log=lambda m: None)
    assert kind == "en" and doc["partial"]["en_only"] and waited == 4.0
    # pełny batch sprawdzany rzadziej (co FULL_EVERY prób) — mniej zapytań do API
    assert br.calls.count(FULL) == 1 and br.calls.count(PART) == 5


def test_wait_prefers_whatever_comes_first_and_skips_foreign_window():
    c = Clock()
    other = _doc([f"g16:c06:s{i:04d}" for i in range(200, 212)], en_only=True)  # okno innego czytelnika (inne miejsce)
    full = _doc(SIDS + [f"g16:c06:s{i:04d}" for i in range(112, 140)], partial=False)
    br = Br([(1, PART, other), (6, FULL, full)])
    doc, kind, _ = at.wait_for_text(br, 16, 6, SIDS[0], 60, now=c.now, sleep=c.sleep, log=lambda m: None)
    assert kind == "full" and "partial" not in doc
    c = Clock()
    br = Br([(2, PART, _doc(SIDS))])
    assert at.wait_for_text(br, 16, 6, SIDS[0], 60, now=c.now, sleep=c.sleep, log=lambda m: None)[1] == "partial"


def test_wait_timeout_and_network_errors():
    class Bad:
        def get(self, path):
            raise RuntimeError("HTTP 502")

    c = Clock()
    doc, kind, waited = at.wait_for_text(Bad(), 16, 6, SIDS[0], 5, now=c.now, sleep=c.sleep, log=lambda m: None)
    assert doc is None and kind == "timeout" and waited >= 5


def test_usable_requires_text_and_tokens():
    d = _doc(SIDS, en_only=True)
    assert at.usable(d, SIDS[0]) and not at.usable(d, "g16:c06:s9999") and not at.usable(None, SIDS[0])
    d["chapters"][0]["sentences"][1].pop("tokens")
    assert not at.usable(d, SIDS[0])


def test_quick_target_wait_text(monkeypatch, tmp_path):
    out = tmp_path / "out.txt"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    monkeypatch.setenv("REPO", "o/r")
    monkeypatch.setenv("GH_TOKEN", "t")
    from eg_pipeline import ghbranch

    m = {"batches": [{"n": k, "first_sid": f"g16:c0{k}:s0001", "last_sid": f"g16:c0{k}:s0000", "status": "ready"} for k in range(1, 5)] + [{"n": 5, "first_sid": "g16:c05:s0001", "last_sid": "g16:c06:s0099", "status": "ready"},
                     {"n": 6, "first_sid": "g16:c06:s0100", "last_sid": "g16:c07:s0050", "status": "pending"},
                     {"n": 7, "first_sid": "g16:c07:s0051", "last_sid": "g16:c08:s0050", "status": "processing", "audio": "ready"},
                    {"n": 8, "first_sid": "g16:c08:s0051", "last_sid": "g16:c09:s0050", "status": "pending"}]}
    monkeypatch.setattr(ghbranch.GitHubBranch, "get_json", lambda self, path: ({"books/16/manifest.json": m}.get(path), "sha"))

    def run(*args):
        out.write_text("")
        assert ab.main(list(args)) == 0
        return dict(line.split("=", 1) for line in out.read_text().splitlines())

    base = ("quick-target", "--book", "16", "--batches", "6-8", "--from-sid", "g16:c06:s0103")
    assert run(*base)["reason"] == "text-not-ready"  # bez --wait-text: jak dotąd
    r = run(*base, "--wait-text")
    assert r["skip"] == "false" and r["batch"] == "6" and r["text"] == "wait"
    # audio już gotowe — pominięte także z --wait-text
    assert run("quick-target", "--book", "16", "--batches", "6-8", "--from-sid", "g16:c07:s0060", "--wait-text")["reason"] == "audio-ready"
    assert run("quick-target", "--book", "16", "--batches", "5-8", "--from-sid", "g16:c05:s0002", "--wait-text")["text"] == "ready"


@needs_mp3
def test_build_text_wait_uses_en_partial(monkeypatch, tmp_path):
    """build --text-wait: model najpierw, potem tekst okna z pliku EN; meta partial = okno 8 zdań od from_sid."""
    from tests.test_audio_build import FakeEngine

    out = tmp_path / "gh.txt"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    monkeypatch.setenv("REPO", "o/r")
    monkeypatch.setenv("GH_TOKEN", "t")
    order = []
    monkeypatch.setenv("EG_TTS_ENGINE", "kokoro")  # atrapa FakeEngine = ścieżka Kokoro (Phonon: test_quick_text)
    monkeypatch.setattr(ab, "ensure_models", lambda d=None, verify=True, **kw: (order.append("model"), (Path("m"), Path("v")))[1])
    monkeypatch.setattr(ab, "Engine", lambda mp, vp, voice: FakeEngine())
    doc = _doc(SIDS, en_only=True)

    def wait(br, book, n, sid, wait_s, **kw):
        order.append("text")
        assert (book, n, sid, wait_s) == (16, 6, SIDS[1], 90.0)
        return doc, "en", 3.5

    monkeypatch.setattr(at, "wait_for_text", wait)
    rc = ab.main(["build", "--book", "16", "--batch", "6", "--window-from", SIDS[1], "--window", "8", "--text-wait", "90",
                  "--out", str(tmp_path / "a"), "--cache", str(tmp_path / "c")])
    assert rc == 0 and order == ["model", "text"]
    meta = json.loads((tmp_path / "a" / "006.json").read_text())
    assert meta["partial"] is True and [s["sid"] for s in meta["sentences"]] == SIDS[1:9]
    assert all(len(s["words"] or [0, 0, 0]) == 3 for s in meta["sentences"])
    gh = dict(line.split("=", 1) for line in out.read_text().splitlines())
    assert gh["text"] == "en" and gh["text_wait_s"] == "3.5" and gh["window"] == "true"
    assert json.loads((tmp_path / "a" / "text-006.json").read_text()) == doc

    # brak tekstu w limicie -> szybki start pominięty, kod 0 (pełne audio idzie osobno)
    monkeypatch.setattr(at, "wait_for_text", lambda *a, **k: (None, "timeout", 90.0))
    out.write_text("")
    assert ab.main(["build", "--book", "16", "--batch", "6", "--window-from", SIDS[1], "--window", "8", "--text-wait", "90",
                    "--out", str(tmp_path / "b")]) == 0
    assert "window=false" in out.read_text() and not (tmp_path / "b" / "006.json").exists()


@needs_mp3
def test_en_partial_audio_matches_full_batch(tmp_path, synth_file, segmenter, nlp):
    """Koniec w koniec (atrapa modelu i syntezatora): okno audio z pliku EN = to samo okno z pełnego batcha — te same
    sid, bajty i czasy wyrazów; words[[ti,…]] mają tyle wpisów, ile tokenów w pełnym NNN.json."""
    from tests.test_audio_build import FakeEngine
    from tests.test_text_window import RecSink, _run, _sents

    sink = RecSink()
    full0 = None
    _run(tmp_path / "a", synth_file, segmenter, nlp)
    full0 = json.loads((tmp_path / "a" / "out" / "batches" / "001.json").read_text())
    sids = [s["sentence_id"] for s in _sents(full0)]
    _run(tmp_path / "b", synth_file, segmenter, nlp, sink=sink, from_sid=sids[1], window=3)
    en = json.loads(sink.versions["books/999/batches/001.partial.json"][0])
    assert en["partial"]["en_only"]
    win_en = ab.window_indices(ab.sentences_of(en), sids[1], 8)
    d1, m1, _ = ab.build_batch(en, 999, 1, FakeEngine(), "af_heart", tmp_path / "c1", delay_samples=1105, window=win_en)
    full = json.loads(sink.files["books/999/batches/001.json"])
    win_full = ab.window_indices(ab.sentences_of(full), sids[1], 8)
    d2, m2, _ = ab.build_batch(full, 999, 1, FakeEngine(), "af_heart", tmp_path / "c2", delay_samples=1105, window=win_full)
    assert d1 == d2 and m1["sentences"] == m2["sentences"]
    assert ab.validate_meta(m1, full) == []  # meta z okna EN zgodna z pełnym batchem (ciągły fragment, liczba tokenów)
    # klucz cache zdania z pliku EN = klucz z pełnego batcha (pełne audio nie syntetyzuje okna drugi raz w tym samym cache)
    by = {s["sentence_id"]: s for s in ab.sentences_of(full)}
    for s in ab.sentences_of(en):
        assert ab.sentence_key(s, "af_heart") == ab.sentence_key(by[s["sentence_id"]], "af_heart")


def test_workflows_audio_from_en():
    book = yaml.safe_load((WF / "book.yml").read_text(encoding="utf-8"))
    q = book["jobs"]["audio_quick"]
    # równolegle z build: zależy tylko od params
    assert q["needs"] == "params" and q["uses"] == "./.github/workflows/audio.yml" and q["permissions"]["contents"] == "write"
    assert q["with"]["wait_text"] is True and q["with"]["quick_only"] is True
    assert "mode == 'batches'" in q["if"] and "outputs.audio == 'true'" in q["if"]
    assert book["jobs"]["audio"]["with"]["from_sid"] == ""  # szybki start tylko raz (audio_quick)
    audio_text = (WF / "audio.yml").read_text(encoding="utf-8")
    audio = yaml.safe_load(audio_text)
    inp = audio[True]["workflow_call"]["inputs"]
    assert inp["wait_text"]["default"] is False and inp["quick_only"]["default"] is False
    assert audio["jobs"]["params"]["if"] == "inputs.quick_only != true"  # matryca pełnych batchy pomijana (needs: params)
    quick = audio["jobs"]["quick"]
    assert "needs" not in quick
    runs = "\n".join(st.get("run", "") for st in quick["steps"])
    assert "--wait-text" in runs and "--text-wait" in runs
    names = [st.get("name", "") for st in quick["steps"]]
    # model i biblioteki MP3 przed syntezą (czekanie na tekst dopiero w kroku syntezy, po załadowaniu modelu)
    assert names.index("Model i głosy (pobranie przy braku w cache, zawsze kontrola sha256)") < names.index("Synteza okna od miejsca czytelnika")
    # etap 1: pierwsze zdania (EG_AUDIO_QUICK_FIRST, domyślnie 2) publikowane przed resztą okna; etap 2 z tekstu etapu 1
    first = quick["steps"][names.index("Szybki start — pierwsze zdania (etap 1)")]
    assert names.index("Szybki start — pierwsze zdania (etap 1)") < names.index("Synteza okna od miejsca czytelnika")
    assert "steps.t.outputs.text == 'wait'" in first["if"] and "EG_AUDIO_QUICK_FIRST" in first["env"]["QUICK_FIRST"]
    for k in ("--text-wait", "partial-ok", "gh release upload", "publish --book", "--partial", "restore=true"):
        assert k in first["run"], k
    st2 = quick["steps"][names.index("Synteza okna od miejsca czytelnika")]
    assert "steps.first.outputs.stop != 'true'" in st2["if"] and "--batch-file" in st2["run"]
    restore = quick["steps"][names.index("Przywróć pełny plik w release")]
    assert "steps.first.outputs.restore == 'true'" in restore["if"]
