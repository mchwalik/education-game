"""Tryb batchy (kontrakt batchy 03.12.2026): podział na akapitach, manifest, pliki NNN.json, zapis na gałąź — atrapa, bez sieci."""

import base64
import io
import json
import urllib.error

import pytest

from eg_pipeline import enrich as enrich_mod
from eg_pipeline.batch_run import BatchPlanMismatch, run_batches
from eg_pipeline.batches import (Unit, check_plan, games_for_batch, games_split, parse_batches, plan_batches, recount, set_status,
                                 with_batches)
from eg_pipeline.config import LLMConfig
from eg_pipeline.enrich import _before_map
from eg_pipeline.ghbranch import GitHubBranch, all_ready, check_ready, merge_lexicon, status_updater
from eg_pipeline.validate import validate_batch_file, validate_batch_manifest


@pytest.fixture(autouse=True)
def _atrapa_align(monkeypatch):
    from eg_pipeline import _align_stub

    monkeypatch.setattr(enrich_mod, "align_ctx", _align_stub.align_ctx)


def _units(counts_by_chapter: list[list[int]]) -> list[Unit]:
    out = []
    for ch, counts in enumerate(counts_by_chapter, start=1):
        s = 1
        for p, c in enumerate(counts):
            out.append(Unit(ch, p, c, f"g1:c{ch:02d}:s{s:04d}", f"g1:c{ch:02d}:s{s + c - 1:04d}"))
            s += c
    return out


# --- podział --------------------------------------------------------------------------------------------------------------
def test_plan_paragraph_boundaries_sizes_and_determinism():
    import random

    rnd = random.Random(7)
    units = _units([[rnd.randint(1, 9) for _ in range(rnd.randint(20, 60))] for _ in range(30)])
    plan = plan_batches(units)
    assert plan == plan_batches(list(units))  # deterministycznie
    assert check_plan(plan, units) == []  # pełne pokrycie, cięcia na granicy akapitu
    assert 54 <= plan[0]["sentences"] <= 66
    for b in plan[1:-1]:
        assert 225 <= b["sentences"] <= 275, b
    assert plan[-1]["sentences"] <= 300  # ogon ≤ cel + 20%
    assert sum(b["sentences"] for b in plan) == sum(u.count for u in units)
    assert all(b["status"] == "pending" for b in plan) and [b["n"] for b in plan] == list(range(1, len(plan) + 1))


def test_plan_chapter_end_wins_when_in_window():
    units = _units([[60], [10] * 23, [10] * 40])  # rozdział 2 = 230 zdań: koniec rozdziału w oknie
    plan = plan_batches(units)
    assert plan[1]["chapters"] == [2] and plan[1]["sentences"] == 230


def test_plan_huge_paragraph_warns():
    units = _units([[60, 400, 10, 10]])
    w: list[str] = []
    plan = plan_batches(units, warnings=w)
    assert check_plan(plan, units) == [] and w


def test_parse_batches():
    assert parse_batches("3-4", 28) == [3, 4]
    assert parse_batches("1,5-6, 5", 28) == [1, 5, 6]
    assert parse_batches("", 3) == [1, 2, 3]
    for bad in ("0", "29", "4-3", "x"):
        with pytest.raises(ValueError):
            parse_batches(bad, 28)


def test_games_split_and_density():
    assert games_split(11, [100, 150]) == [4, 7]
    assert sum(games_split(7, [1, 1, 1])) == 7
    assert games_split(0, [10]) == [0]
    assert games_for_batch(8, 250, 6746, 38) == 11  # ta sama gęstość co 8 gier na przeciętny rozdział książki 45
    assert games_for_batch(8, 60, 6746, 38) == 3


def test_status_and_progress():
    units = _units([[60], [100, 150], [125, 125]])
    m = with_batches({"x": 1}, plan_batches(units))
    assert m["batches_total"] == 3 and m["batches_ready"] == 0 and m["progress_pct"] == 0.0
    assert set_status(m, [1, 2], "processing")
    assert not set_status(m, [1], "processing")
    set_status(m, [2], "ready")
    assert m["batches_ready"] == 1 and m["progress_pct"] == round(250 * 100 / 560, 1)
    assert not set_status(m, [2], "pending", only_from=("processing",))  # ready nie cofa się do pending
    assert recount(m)["batches_ready"] == 1


def test_context_lead_from_previous_batch():
    class S:
        def __init__(self, sid, text):
            self.sentence_id, self.text = sid, text

    sents = [S("a", "One."), S("b", "Two."), S("c", "Three.")]
    assert _before_map(sents)["a"] == []
    bm = _before_map(sents, ["Prev _x_ one.", "Prev two."])
    assert bm["a"] == ["Prev x one.", "Prev two."] and bm["b"] == ["Prev two.", "One."] and bm["c"] == ["One.", "Two."]


# --- przebieg (atrapa) + atrapa gałęzi ---------------------------------------------------------------------------------------
class FakeSink:
    """Gałąź w pamięci o interfejsie GitHubBranch (get_json / update_json / put_file); zapisuje historię statusów."""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.history: list[dict] = []

    def get_json(self, path):
        d = self.files.get(path)
        return (json.loads(d) if d is not None else None), ("sha" if d is not None else None)

    def update_json(self, path, fn, message, attempts=12):
        cur, _ = self.get_json(path)
        new = fn(json.loads(json.dumps(cur)) if cur is not None else None)
        if new is None or new == cur:
            return cur
        self.files[path] = json.dumps(new).encode()
        if path.endswith("manifest.json"):
            self.history.append({b["n"]: b["status"] for b in new["batches"]})
        return new

    def put_file(self, path, data, message, attempts=8):
        self.files[path] = data


def _cfg(tmp_path, **kw):
    cfg = LLMConfig()
    cfg.enrich_mode = "lite"
    cfg.lexicon_path = str(tmp_path / "lex.json")
    for k, v in kw.items():
        setattr(cfg, k, v)
    return cfg


def _rb(tmp_path, synth_file, segmenter, nlp, spec, sink=None, **kw):
    return run_batches(999, out_dir=tmp_path / "out", batches_spec=spec, mock=True, source_file=synth_file, segmenter=segmenter,
                       nlp=nlp, log=lambda *a: None, llm_cfg=_cfg(tmp_path), sink=sink, **kw)


def test_run_batches_mock_writes_valid_files_and_manifest(tmp_path, synth_file, segmenter, nlp):
    sink = FakeSink()
    res = _rb(tmp_path, synth_file, segmenter, nlp, "1-2", sink=sink, target=3, first=2)
    m = res.manifest
    assert validate_batch_manifest(m)[0] == "ok"
    assert m["batching"] == {"target_sentences": 3, "first_sentences": 2}
    total = m["batches_total"]
    assert total >= 3 and m["batches_ready"] == 2 and [b["status"] for b in m["batches"][:2]] == ["ready", "ready"]
    # status: najpierw processing (start), potem ready po kolei
    assert sink.history[0][1] == "processing" and sink.history[0][2] == "processing"
    assert sink.history[-1][1] == "ready" and sink.history[-1][2] == "ready"
    remote = json.loads(sink.files["books/999/manifest.json"])
    assert remote["batches"] == m["batches"] and remote["progress_pct"] == m["progress_pct"] > 0
    for n in (1, 2):
        doc = json.loads(sink.files[f"books/999/batches/{n:03d}.json"])
        assert doc == json.loads((tmp_path / "out" / "batches" / f"{n:03d}.json").read_text())
        assert validate_batch_file(doc, m)[0] == "ok"
        assert doc["batch"] == n and doc["book_id"] == "gutenberg:999"
        assert all(set(f) >= {"sentences", "phrases", "lexicon", "games", "chapter"} for f in doc["chapters"])
    assert "books/999/meta/lexicon.json" in sink.files
    assert res.report["batches_processed"] == [1, 2] and res.report["mode"] == "batches"


def test_run_batches_reuses_boundaries_for_same_text_hash(tmp_path, synth_file, segmenter, nlp):
    sink = FakeSink()
    first = _rb(tmp_path, synth_file, segmenter, nlp, "1", sink=sink, target=3, first=2).manifest
    # inne parametry podziału, ten sam tekst -> granice z manifestu (zmiana granic tylko przy zmianie text_hash)
    second = _rb(tmp_path, synth_file, segmenter, nlp, "2", sink=sink, target=100, first=100).manifest
    strip = lambda bs: [{k: v for k, v in b.items() if k != "status"} for b in bs]  # noqa: E731
    assert strip(second["batches"]) == strip(first["batches"])
    assert second["batching"] == {"target_sentences": 3, "first_sentences": 2}
    assert [b["status"] for b in second["batches"][:2]] == ["ready", "ready"]  # batch 1 z pierwszego przebiegu zachowany


def test_run_batches_new_text_hash_replans(tmp_path, synth_file, segmenter, nlp):
    sink = FakeSink()
    m = _rb(tmp_path, synth_file, segmenter, nlp, "1", sink=sink, target=3, first=2).manifest
    old = json.loads(json.dumps(m))
    old["book"]["text_hash"] = "0" * 64
    old["batches"] = [dict(b, status="ready") for b in old["batches"]]
    sink.files["books/999/manifest.json"] = json.dumps(recount(old)).encode()
    m2 = _rb(tmp_path, synth_file, segmenter, nlp, "2", sink=sink, target=3, first=2).manifest
    assert m2["book"]["text_hash"] == m["book"]["text_hash"]
    assert [b["status"] for b in m2["batches"]][:3] == ["pending", "ready", "pending"]


def test_run_batches_mismatched_boundaries_fail(tmp_path, synth_file, segmenter, nlp):
    sink = FakeSink()
    m = _rb(tmp_path, synth_file, segmenter, nlp, "1", sink=sink, target=3, first=2).manifest
    bad = json.loads(json.dumps(m))
    bad["batches"][0]["sentences"] += 1
    sink.files["books/999/manifest.json"] = json.dumps(bad).encode()
    with pytest.raises(BatchPlanMismatch):
        _rb(tmp_path, synth_file, segmenter, nlp, "2", sink=sink)


def test_run_batches_error_reverts_processing(tmp_path, synth_file, segmenter, nlp, monkeypatch):
    sink = FakeSink()
    import eg_pipeline.batch_run as br

    def boom(*a, **k):
        raise RuntimeError("awaria modelu")

    monkeypatch.setattr(br, "enrich_wave", boom)
    with pytest.raises(RuntimeError):
        _rb(tmp_path, synth_file, segmenter, nlp, "1-2", sink=sink, target=3, first=2)
    # od 03.12.2026: nowa książka nie dostaje statusu processing przed zapytaniami (granice z prefiksu, pełny plan po segmentacji
    # w tle) — po błędzie manifest i tak powstaje, ze statusami pending
    assert sink.history[-1][1] == "pending" and sink.history[-1][2] == "pending"
    sink.history.clear()
    monkeypatch.setattr(br, "enrich_wave", boom)
    with pytest.raises(RuntimeError):
        _rb(tmp_path, synth_file, segmenter, nlp, "1-2", sink=sink, target=3, first=2)
    assert sink.history[0][1] == "processing" and sink.history[-1][1] == "pending" and sink.history[-1][2] == "pending"
    rep = json.loads((tmp_path / "out" / "report.json").read_text())
    assert "awaria modelu" in rep["error"]


def test_run_batches_out_of_range(tmp_path, synth_file, segmenter, nlp):
    with pytest.raises(ValueError):
        _rb(tmp_path, synth_file, segmenter, nlp, "99", target=3, first=2)


def test_context_of_batch_uses_previous_batch_sentences(tmp_path, synth_file, segmenter, nlp, monkeypatch):
    import eg_pipeline.batch_run as br

    seen = []
    real = br.enrich_wave

    def spy(jobs, *a, **k):
        seen.append([(j.chapter, j.lead, j.games) for j in jobs])
        return real(jobs, *a, **k)

    monkeypatch.setattr(br, "enrich_wave", spy)
    _rb(tmp_path, synth_file, segmenter, nlp, "1-2", target=3, first=2)
    assert seen[0][0][1] == []  # batch 1: brak poprzedniego
    assert len(seen[1][0][1]) == 2  # batch 2: dwa ostatnie zdania batcha 1
    assert all(len(j) == 3 for j in seen[1])


# --- walidator kontraktu (fragmenty) -------------------------------------------------------------------------------------
def test_contract_rejects_bad_batch_docs(tmp_path, synth_file, segmenter, nlp):
    res = _rb(tmp_path, synth_file, segmenter, nlp, "2", target=3, first=2)
    m = res.manifest
    doc = json.loads((tmp_path / "out" / "batches" / "002.json").read_text())
    assert validate_batch_file(doc, m)[0] == "ok"
    other = json.loads(json.dumps(doc))
    other["batch"] = 1
    assert validate_batch_file(other, m)[0] == "błędy"  # zdania nie pasują do wpisu batcha 1
    extra = dict(doc, foo=1)
    assert validate_batch_file(extra)[0] == "błędy"
    mm = json.loads(json.dumps(m))
    mm["progress_pct"] = 99.9
    assert validate_batch_manifest(mm)[0] == "błędy"
    mm = json.loads(json.dumps(m))
    mm["batches"][1]["first_sid"] = mm["batches"][0]["first_sid"]
    assert validate_batch_manifest(mm)[0] == "błędy"


# --- GitHub (Contents API) bez sieci ------------------------------------------------------------------------------------
class _Resp(io.BytesIO):
    def __init__(self, status, body):
        super().__init__(body)
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_github_update_json_retries_on_sha_conflict():
    store = {"sha": "s1", "doc": {"batches": [{"n": 1, "first_sid": "g1:c01:s0001", "last_sid": "g1:c01:s0002", "sentences": 2,
                                               "chapters": [1], "status": "pending"}]}}
    calls = {"put": 0}

    def opener(req, timeout=60):
        url, method = req.full_url, req.get_method()
        if "/git/ref/heads/" in url:
            return _Resp(200, b"{}")
        if method == "GET":
            body = {"sha": store["sha"], "encoding": "base64", "content": base64.b64encode(json.dumps(store["doc"]).encode()).decode()}
            return _Resp(200, json.dumps(body).encode())
        calls["put"] += 1
        sent = json.loads(req.data)
        if calls["put"] == 1:  # ktoś zapisał w międzyczasie
            store["sha"] = "s2"
            raise urllib.error.HTTPError(url, 409, "conflict", {}, io.BytesIO(b"{}"))
        assert sent["sha"] == "s2" and sent["branch"] == "books-x"
        store["doc"] = json.loads(base64.b64decode(sent["content"]))
        return _Resp(200, b"{}")

    gh = GitHubBranch("o/r", "books-x", "tkn", opener=opener, sleep=lambda s: None, log=lambda m: None)
    new = gh.update_json("books/1/manifest.json", status_updater([1], "processing", ("pending",)), "msg")
    assert calls["put"] == 2 and new["batches"][0]["status"] == "processing" and store["doc"]["progress_pct"] == 0.0
    # drugi raz: nic do zmiany -> bez PUT
    gh.update_json("books/1/manifest.json", status_updater([1], "processing", ("pending",)), "msg")
    assert calls["put"] == 2


def test_guard_skips_only_when_all_ready(tmp_path, monkeypatch):
    def b(n, st):
        return {"n": n, "first_sid": f"g1:c01:s{n:04d}", "last_sid": f"g1:c01:s{n:04d}", "sentences": 1, "chapters": [1], "status": st}

    m = {"batches": [b(1, "ready"), b(2, "processing"), b(3, "pending")]}
    assert all_ready(m, "1") and not all_ready(m, "1-2") and not all_ready(m, "3")
    assert not all_ready(None, "1") and not all_ready({"chapters": []}, "1")
    # strażnik w workflow: wynik do GITHUB_OUTPUT; brak manifestu (404) i błąd odczytu -> skip=false
    for doc, expect in ((m, "skip=true"), (None, "skip=false")):
        out = tmp_path / f"out-{expect}"
        monkeypatch.setenv("GITHUB_OUTPUT", str(out))

        def opener(req, timeout=60, doc=doc):
            if doc is None:
                raise urllib.error.HTTPError(req.full_url, 404, "nf", {}, io.BytesIO(b"{}"))
            body = {"sha": "s", "encoding": "base64", "content": base64.b64encode(json.dumps(doc).encode()).decode()}
            return _Resp(200, json.dumps(body).encode())

        gh = GitHubBranch("o/r", "books-x", "tkn", opener=opener, sleep=lambda s: None, log=lambda m: None)
        assert check_ready(gh, "books/1/manifest.json", "1") == 0
        assert out.read_text().strip() == expect


def test_github_requires_config():
    with pytest.raises(ValueError):
        GitHubBranch("", "books", "t")


def test_merge_lexicon_keeps_existing():
    assert merge_lexicon({"entries": {"a|NOUN": {"gl": "x"}}}, {"entries": {"a|NOUN": {"gl": "y"}}}) is None
    m = merge_lexicon({"entries": {"a|NOUN": {"gl": "x"}}}, {"entries": {"b|VERB": {"gl": "z"}, "a|NOUN": {"gl": "y"}}})
    assert m["entries"] == {"a|NOUN": {"gl": "x"}, "b|VERB": {"gl": "z"}}
    assert merge_lexicon(None, {"entries": {}}) == {"version": 1, "entries": {}}


def test_cli_rejects_upload_with_batches():
    from eg_pipeline.cli import main

    assert main(["run", "--book", "45", "--batches", "1", "--upload", "--mock"]) == 2
    assert main(["run", "--book", "45", "--batches", "1", "--chapters", "1", "--mock"]) == 2
