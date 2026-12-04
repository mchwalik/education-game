"""Tor K (04.12.2026): tekst okna szybkiego startu audio liczony w jobie audio (quick_text) — bez torcha i stanzy, z cache
segmentacji joba tekstu. Gwarancja: te same sid, text i tokeny co w pliku częściowym EN i pełnym batchu joba tekstu.
Atrapa modelu językowego; bez sieci."""

import json
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from eg_pipeline import audio_build as ab
from eg_pipeline import audio_text as at
from eg_pipeline import quick_text as qt
from eg_pipeline.clean import clean_book
from eg_pipeline.segment import _segment_cache_key, save_segment_cache, segment_chapter

ROOT = Path(__file__).resolve().parents[2]
WF = ROOT / ".github" / "workflows"
PIPE = ROOT / "pipeline"


def _sents(doc):
    return [s for f in doc["chapters"] for s in f["sentences"]]


@pytest.fixture(scope="module")
def text_job(tmp_path_factory, synth_file, synth_bytes, segmenter, nlp):
    """Job tekstu (run_batches, atrapa modelu) z from_sid + cache segmentacji jak w workflow (out/book/.cache)."""
    from tests.test_text_window import RecSink, _run

    tmp = tmp_path_factory.mktemp("k")
    full0 = None
    _run(tmp / "a", synth_file, segmenter, nlp)
    full0 = json.loads((tmp / "a" / "out" / "batches" / "001.json").read_text())
    sids = [s["sentence_id"] for s in _sents(full0)]
    sink = RecSink()
    res = _run(tmp / "b", synth_file, segmenter, nlp, sink=sink, from_sid=sids[1], window=3)
    clean = clean_book(synth_bytes)
    cache = tmp / "cache"
    save_segment_cache(cache, clean.text_hash, {c.n: segment_chapter(c, segmenter) for c in clean.chapters})
    (cache / "999.txt").write_bytes(synth_bytes)
    en = json.loads(sink.versions["books/999/batches/001.partial.json"][0])
    full = json.loads(sink.files["books/999/batches/001.json"])
    return {"manifest": res.manifest, "sids": sids, "en": en, "full": full, "cache": cache, "tmp": tmp}


def test_cache_file_name_matches_text_job(text_job, synth_bytes):
    """Nazwa pliku segmentacji bez stanzy (wersja z requirements.txt) = nazwa z joba tekstu (stanza zainstalowana)."""
    import importlib.metadata as md

    th = clean_book(synth_bytes).text_hash
    assert qt.pinned_stanza_version() == md.version("stanza")
    assert qt.segment_cache_file(text_job["cache"], th).name == _segment_cache_key(th)
    assert qt.segment_cache_file(text_job["cache"], th).exists()


def test_local_window_identical_to_text_job(text_job, synth_bytes, nlp):
    sids, en, full = text_job["sids"], text_job["en"], text_job["full"]
    k = en["partial"]["sentences"]
    timing = {}
    doc = qt.local_window(999, 1, sids[1], k, text_job["manifest"], synth_bytes, cache_dir=text_job["cache"], nlp=nlp,
                          timing=timing)
    assert {"clean_s", "segments_s", "annotate_s"} <= set(timing)
    # okno przechodzi przez granicę rozdziału (batch 1 atrapy = rozdziały I–II) — paczki per rozdział jak w jobie tekstu
    assert [c["chapter"]["n"] for c in doc["chapters"]] == [c["chapter"]["n"] for c in en["chapters"]]
    assert len(doc["chapters"]) >= 2
    # ten sam zakres = identyczne zdania co plik częściowy EN joba tekstu (sid, text, pl "", WSZYSTKIE pola tokenów, z `n`)
    assert _sents(doc) == _sents(en)
    assert [c["lexicon"] for c in doc["chapters"]] == [c["lexicon"] for c in en["chapters"]]
    assert doc["partial"]["en_only"] and doc["partial"]["local"] and doc["text_hash"] == en["text_hash"]
    # względem pełnego batcha (po wzbogaceniu): sid, rozdział, akapit, text i pola anotacji tokenów identyczne
    assert qt.compare(doc, full) == [] and qt.compare(doc, en) == []
    # audio z okna lokalnego = audio z pełnego batcha (klucz cache zdania: text, t, upos)
    by = {s["sentence_id"]: s for s in _sents(full)}
    for s in _sents(doc):
        assert ab.sentence_key(s, "af_heart") == ab.sentence_key(by[s["sentence_id"]], "af_heart")
    # krótsze okno (QUICK) = prefiks tych samych zdań; `n` liczone w oknie (audio go nie używa)
    short = qt.local_window(999, 1, sids[1], 2, text_job["manifest"], synth_bytes, cache_dir=text_job["cache"], nlp=nlp)
    assert [s["sentence_id"] for s in _sents(short)] == sids[1:3] and qt.compare(short, full) == []


def test_compare_detects_differences(text_job, synth_bytes, nlp):
    sids = text_job["sids"]
    doc = qt.local_window(999, 1, sids[0], 3, text_job["manifest"], synth_bytes, cache_dir=text_job["cache"], nlp=nlp)
    bad = json.loads(json.dumps(text_job["full"]))
    _sents(bad)[1]["tokens"][0]["upos"] = "X"
    _sents(bad)[2]["text"] = "inny tekst"
    errs = qt.compare(doc, bad)
    assert any(".tokens[0]" in e for e in errs) and any(".text" in e for e in errs)
    gone = json.loads(json.dumps(text_job["full"]))
    gone["chapters"][0]["sentences"].pop(0)
    assert any("brak w dokumencie" in e for e in qt.compare(doc, gone))


def test_local_window_refuses_mismatch(text_job, synth_bytes, nlp, tmp_path):
    m = json.loads(json.dumps(text_job["manifest"]))
    sid = text_job["sids"][0]
    m["book"]["text_hash"] = "0" * 64
    with pytest.raises(qt.LocalTextError, match="text_hash"):
        qt.local_window(999, 1, sid, 8, m, synth_bytes, cache_dir=text_job["cache"], nlp=nlp)
    with pytest.raises(qt.LocalTextError, match="cache segmentacji"):
        qt.local_window(999, 1, sid, 8, text_job["manifest"], synth_bytes, cache_dir=tmp_path, nlp=nlp)
    with pytest.raises(qt.LocalTextError, match="nie należy"):
        qt.local_window(999, 1, "g999:c03:s0001", 8, text_job["manifest"], synth_bytes, cache_dir=text_job["cache"], nlp=nlp)
    with pytest.raises(qt.LocalTextError, match="brak batcha"):
        qt.local_window(999, 9, sid, 8, text_job["manifest"], synth_bytes, cache_dir=text_job["cache"], nlp=nlp)


def test_cli_local_ok_and_failed(text_job, tmp_path):
    man = tmp_path / "m.json"
    man.write_text(json.dumps(text_job["manifest"]))
    sid = text_job["sids"][1]
    out = tmp_path / "audio" / "text-local-001.json"
    assert qt.main(["local", "--book", "999", "--batch", "1", "--from-sid", sid, "--window", "8", "--manifest", str(man),
                    "--cache-dir", str(text_job["cache"]), "--out", str(out)]) == 0
    doc = json.loads(out.read_text())
    rep = json.loads((out.parent / (out.name + ".report.json")).read_text())
    assert rep["ok"] and rep["from_sid"] == sid and at.usable(doc, sid) and qt.compare(doc, text_job["full"]) == []
    assert not (out.parent / (out.name + ".failed")).exists() and not list(out.parent.glob("*.tmp"))
    # brak cache (np. pierwsza książka) -> .failed z powodem, kod 0 (build czeka na tekst z gałęzi)
    out2 = tmp_path / "b" / "text-local-001.json"
    assert qt.main(["local", "--book", "999", "--batch", "1", "--from-sid", sid, "--manifest", str(man),
                    "--cache-dir", str(tmp_path / "pusto"), "--out", str(out2)]) == 0
    assert not out2.exists() and "brak źródła" in (out2.parent / (out2.name + ".failed")).read_text()
    assert json.loads((out2.parent / (out2.name + ".report.json")).read_text())["ok"] is False


def test_local_window_without_torch_and_stanza(text_job, synth_bytes, tmp_path):
    """Lekkie środowisko joba audio: torch, stanza, transformers, anthropic, jsonschema, nltk niedostępne (requests jest
    zależnością spaCy)."""
    man = tmp_path / "m.json"
    man.write_text(json.dumps(text_job["manifest"]))
    out = tmp_path / "t.json"
    code = (
        "import sys\n"
        "for m in ('torch','stanza','transformers','anthropic','jsonschema','nltk'): sys.modules[m] = None\n"
        "from eg_pipeline import quick_text as qt\n"
        f"sys.exit(qt.main(['local','--book','999','--batch','1','--from-sid','{text_job['sids'][1]}','--manifest',r'{man}',"
        f"'--cache-dir',r'{text_job['cache']}','--out',r'{out}']))\n"
    )
    r = subprocess.run([sys.executable, "-c", code], cwd=PIPE, capture_output=True, text=True, timeout=300)
    assert r.returncode == 0, r.stderr[-2000:]
    assert out.exists(), r.stderr[-2000:]
    assert qt.compare(json.loads(out.read_text()), text_job["full"]) == []


class _Clock:
    def __init__(self):
        self.t = 0.0

    def now(self):
        return self.t

    def sleep(self, s):
        self.t += s


class _Br:
    def __init__(self, docs=None, after=0):
        self.docs, self.after, self.calls = docs or {}, after, []

    def get(self, path):
        self.calls.append(path)
        d = self.docs.get(path) if len(self.calls) > self.after else None
        return (json.dumps(d).encode(), "sha") if d is not None else (None, None)


def test_wait_prefers_local_file(text_job, tmp_path):
    sid = text_job["sids"][1]
    local = tmp_path / "text-local-001.json"
    c = _Clock()
    br = _Br()

    def sleep(s):
        c.sleep(s)
        if c.t >= 2.3 and not local.exists():
            local.write_text(json.dumps(text_job["en"]))

    doc, kind, waited = at.wait_for_text(br, 999, 1, sid, 60, now=c.now, sleep=sleep, log=lambda m: None, local=local)
    assert kind == "local" and 2.3 <= waited <= 2.6 and doc == text_job["en"]
    assert len(br.calls) <= 4  # gałąź nadal pytana co ~1 s (zapas), plik lokalny co 0,2 s


def test_wait_local_failed_falls_back_to_branch(text_job, tmp_path):
    sid = text_job["sids"][1]
    local = tmp_path / "text-local-001.json"
    (tmp_path / "text-local-001.json.failed").write_text("LocalTextError: brak cache segmentacji")
    c = _Clock()
    br = _Br({"books/999/batches/001.partial.json": text_job["en"]}, after=3)
    logs = []
    doc, kind, _ = at.wait_for_text(br, 999, 1, sid, 60, now=c.now, sleep=c.sleep, log=logs.append, local=local)
    assert kind == "en" and doc == text_job["en"] and any("tekst lokalny niedostępny" in m for m in logs)


def test_build_passes_text_local(monkeypatch, tmp_path):
    from tests.test_audio_build import FakeEngine

    monkeypatch.setenv("REPO", "o/r")
    monkeypatch.setenv("GH_TOKEN", "t")

    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "gh.txt"))
    # domyślny silnik produkcyjny (Phonon 31m): model ładowany PRZED czekaniem na tekst, przez make_engine
    monkeypatch.delenv("EG_TTS_ENGINE", raising=False)
    order = []
    monkeypatch.setattr(ab, "ensure_models", lambda d=None, verify=True, engine=None: (order.append(("model", engine)),
                                                                                        (Path("m"), Path("v")))[1])
    monkeypatch.setattr(ab, "PhononEngine", lambda mp, vp, voice: (order.append(("phonon", voice)), FakeEngine())[1])
    monkeypatch.setattr(ab, "Engine", lambda mp, vp, voice: pytest.fail("Kokoro zamiast domyślnego Phonona"))
    seen = {}

    def wait(br, book, n, sid, wait_s, **kw):
        order.append("text")
        seen.update(kw)
        return None, "timeout", 1.0

    monkeypatch.setattr(at, "wait_for_text", wait)
    loc = tmp_path / "text-local-006.json"
    assert ab.main(["build", "--book", "16", "--batch", "6", "--window-from", "g16:c06:s0103", "--window", "2",
                    "--text-wait", "30", "--text-local", str(loc), "--out", str(tmp_path / "a")]) == 0
    assert seen["local"] == loc
    assert order == [("model", "phonon-31m"), ("phonon", ab.resolve_voice(None, "phonon-31m")), "text"]


def test_quick_target_saves_manifest(monkeypatch, tmp_path):
    from eg_pipeline import ghbranch

    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "gh.txt"))
    monkeypatch.setenv("REPO", "o/r")
    monkeypatch.setenv("GH_TOKEN", "t")
    m = {"book": {"text_hash": "ab"}, "batches": [{"n": 1, "first_sid": "g16:c01:s0001", "last_sid": "g16:c01:s0050",
                                                  "status": "pending"}]}
    monkeypatch.setattr(ghbranch.GitHubBranch, "get_json", lambda self, path: (m, "sha"))
    dst = tmp_path / "r" / "manifest.json"
    assert ab.main(["quick-target", "--book", "16", "--batches", "1", "--from-sid", "g16:c01:s0003", "--wait-text",
                    "--save-manifest", str(dst)]) == 0
    assert json.loads(dst.read_text()) == m


def test_release_tag_per_branch(monkeypatch):
    monkeypatch.delenv("TARGET_BRANCH", raising=False)
    assert ab.release_tag(16) == "audio-g16" and ab.release_tag(16, "books") == "audio-g16"
    assert ab.release_tag(16, "books-test") == "audio-g16-books-test"
    monkeypatch.setenv("TARGET_BRANCH", "books-test")
    assert ab.release_tag("16") == "audio-g16-books-test"
    # metadane próbnej gałęzi wskazują jej release (validate_meta liczy tag tak samo)
    meta = {"v": 1, "book": "16", "n": 6, "voice": "af_heart", "format": "mp3", "bitrate": ab.BITRATE,
            "sample_rate": ab.SAMPLE_RATE, "bytes": 0, "asset": "b006.mp3", "release": "audio-g16-books-test", "sentences": [],
            "created": "2026-12-04T10:00:00Z"}
    assert ab.validate_meta(meta) == []
    monkeypatch.setenv("TARGET_BRANCH", "books")
    assert any("release" in e for e in ab.validate_meta(meta))


def test_workflow_quick_local_text():
    text = (WF / "audio.yml").read_text(encoding="utf-8")
    quick = yaml.safe_load(text)["jobs"]["quick"]
    names = [st.get("name", "") for st in quick["steps"]]
    by = {st.get("name", ""): st for st in quick["steps"]}
    i_act = names.index("Aktywuj środowisko")
    i_seg = names.index("Cache segmentacji książki (tekst okna w jobie audio)")
    i_loc = names.index("Tekst okna w tle (bez torcha)")
    i_model = names.index("Cache modelu TTS i głosów")
    i_first = names.index("Szybki start — pierwsze zdania (etap 1)")
    # tekst liczony w tle PRZED przywracaniem modelu (równolegle z nim), etap 1 bierze pierwszy gotowy
    assert i_act < i_seg < i_loc < i_model < i_first
    assert "nohup python -m eg_pipeline.quick_text local" in by[names[i_loc]]["run"] and "&" in by[names[i_loc]]["run"]
    assert "--text-local" in by[names[i_first]]["run"] and by[names[i_first]]["env"]["LOCAL_TEXT"] == "${{ steps.local.outputs.file }}"
    assert "--save-manifest" in by["Batch czytelnika i strażnik"]["run"]
    # lekkie środowisko: audio + spaCy (bez torcha), zapis cache przy braku
    venv = by["Cache środowiska audio (+ spaCy)"]
    assert venv["uses"].startswith("actions/cache@") and venv["with"]["key"].count("requirements-audio-quick.txt") == 2
    assert "requirements-audio-phonon.txt" in venv["with"]["key"]  # środowisko wg silnika (Phonon domyślny) + spaCy
    inst = by["Zależności audio (tylko gdy brak w cache)"]["run"]
    assert '-r "$req" -r requirements-audio-quick.txt' in inst and "requirements-audio-phonon.txt" in inst
    req = (PIPE / "requirements-audio-quick.txt").read_text()
    assert "spacy==" in req and "torch" not in req.replace("torcha", "") and "stanza==" not in req
    spacy_pin = [x for x in (PIPE / "requirements.txt").read_text().splitlines() if x.startswith(("spacy==", "en_core_web_sm"))]
    assert all(x in req for x in spacy_pin) and len(spacy_pin) == 2  # te same wersje co job tekstu
    # cache segmentacji: ta sama ścieżka i klucz co w book.yml (job tekstu zapisuje)
    book = yaml.safe_load((WF / "book.yml").read_text(encoding="utf-8"))
    seg_b = next(st for st in book["jobs"]["build"]["steps"] if st.get("name") == "Cache segmentacji książki (tryb batchy)")
    seg_q = by[names[i_seg]]
    assert seg_q["with"]["path"] == seg_b["with"]["path"]
    assert seg_q["with"]["key"] == seg_b["with"]["key"].replace("needs.params.outputs.num", "steps.t.outputs.num")
    # dowód zgodności na końcu joba (tylko gdy użyto tekstu lokalnego)
    cmp_ = by["Zgodność tekstu lokalnego z jobem tekstu"]
    # ostatnie kroki joba: kontrole zgodności (tor K: tekst lokalny; tor H: okno nowej książki vs pełny batch)
    assert names[-2:] == ["Zgodność tekstu lokalnego z jobem tekstu", "Zgodność okna nowej książki z pełnym batchem"]
    assert "steps.first.outputs.text == 'local'" in cmp_["if"] and "quick_text compare" in cmp_["run"]
    # osobny release dla próbnej gałęzi w każdym miejscu joba quick
    assert text.count('tag="audio-g$NUM"; [ "$TARGET_BRANCH" != "books" ] && tag="$tag-$TARGET_BRANCH"') == 3
    assert 'upload "audio-g$NUM"' not in text and "releases/tags/audio-g$NUM" not in text
    for st in quick["steps"]:
        if "tag=" in st.get("run", ""):
            assert st["env"]["TARGET_BRANCH"] == "${{ steps.t.outputs.target }}", st["name"]
