"""Szybkie okno tekstu (text-speedup, 04.12.2026): from_sid -> batches/NNN.partial.json zaraz po odpowiedzi dla okna,
reszta batcha bez zmian; prefetch align (hak on_response) daje ten sam ctx. Atrapa modelu, bez sieci i bez API."""

import json
import threading

import pytest

from eg_pipeline import align as align_mod
from eg_pipeline import enrich as enrich_mod
from eg_pipeline.batch_run import run_batches
from eg_pipeline.config import LLMConfig
from eg_pipeline.llm import LLMRequest, LLMResponse, MockLLM
from eg_pipeline.validate import validate_batch_file, validate_batch_partial


@pytest.fixture(autouse=True)
def _atrapa_align(monkeypatch):
    from eg_pipeline import _align_stub

    monkeypatch.setattr(enrich_mod, "align_ctx", _align_stub.align_ctx)


class Sink:
    """Gałąź w pamięci (jak FakeSink z test_batches) + delete_file i dziennik operacji (kolejność zapisów)."""

    def __init__(self):
        self.files: dict[str, bytes] = {}
        self.ops: list[tuple[str, str]] = []
        self.snap: dict[str, bytes] = {}
        self.first_puts: dict[str, bytes] = {}

    def get_json(self, path):
        d = self.files.get(path)
        return (json.loads(d) if d is not None else None), ("sha" if d is not None else None)

    def update_json(self, path, fn, message, attempts=12):
        cur, _ = self.get_json(path)
        new = fn(json.loads(json.dumps(cur)) if cur is not None else None)
        if new is None or new == cur:
            return cur
        self.files[path] = json.dumps(new).encode()
        self.ops.append(("update", path))
        return new

    def put_file(self, path, data, message, attempts=8):
        self.files[path] = data
        self.snap[path] = data
        self.first_puts.setdefault(path, data)
        self.ops.append(("put", path))

    def delete_file(self, path, message, attempts=4):
        self.ops.append(("delete", path))
        return self.files.pop(path, None) is not None


def _cfg(tmp_path, **kw):
    cfg = LLMConfig()
    cfg.enrich_mode = "lite"
    cfg.lexicon_path = str(tmp_path / "lex.json")
    cfg.sentences_per_request = 2
    for k, v in kw.items():
        setattr(cfg, k, v)
    return cfg


def _run(tmp_path, synth_file, segmenter, nlp, sink=None, **kw):
    return run_batches(999, out_dir=tmp_path / "out", batches_spec="1", mock=True, source_file=synth_file, segmenter=segmenter,
                       nlp=nlp, log=lambda *a: None, llm_cfg=_cfg(tmp_path), sink=sink, target=6, first=6, **kw)


def _sents(doc):
    return [s for f in doc["chapters"] for s in f["sentences"]]


def test_window_writes_partial_then_full_and_deletes_partial(tmp_path, synth_file, segmenter, nlp):
    base = _run(tmp_path / "a", synth_file, segmenter, nlp)
    full0 = json.loads((tmp_path / "a" / "out" / "batches" / "001.json").read_text())
    sids = [s["sentence_id"] for s in _sents(full0)]
    assert len(sids) >= 5
    sink = Sink()
    res = _run(tmp_path / "b", synth_file, segmenter, nlp, sink=sink, from_sid=sids[2], window=3)
    part_path, full_path = "books/999/batches/001.partial.json", "books/999/batches/001.json"
    # kolejność: plik częściowy EN (audio-from-en) -> okno z tłumaczeniem -> pełny batch -> usunięcie częściowego
    order = [op for op in sink.ops if op[1] in (part_path, full_path)]
    assert order == [("put", part_path), ("put", part_path), ("put", full_path), ("delete", part_path)]
    assert part_path not in sink.files
    part = json.loads(sink.snap[part_path])
    assert validate_batch_partial(part, res.manifest)[0] == "ok"
    assert part["partial"] == {"from_sid": sids[2], "last_sid": sids[4], "sentences": 3}
    assert [s["sentence_id"] for s in _sents(part)] == sids[2:5]
    full = json.loads(sink.files[full_path])
    assert validate_batch_file(full, res.manifest)[0] == "ok"
    # pełny batch z oknem = pełny batch bez okna (te same zdania, tłumaczenia, tokeny, frazy, gry)
    for a, b in zip(_sents(full), _sents(full0)):
        assert a == b
    assert [f["phrases"] for f in full["chapters"]] == [f["phrases"] for f in full0["chapters"]]
    assert [f["games"] for f in full["chapters"]] == [f["games"] for f in full0["chapters"]]
    # zdania okna w pliku częściowym = te same zdania w pełnym batchu (pl, tokeny z gl/ctx)
    by = {s["sentence_id"]: s for s in _sents(full)}
    for s in _sents(part):
        f = by[s["sentence_id"]]
        assert s["pl"] == f["pl"] and s["text"] == f["text"]
        # glosy odrzucone przez clean_gloss są w pliku częściowym puste (naprawa idzie po zapisie okna); reszta identyczna
        for a, b in zip(s["tokens"], f["tokens"]):
            assert a.get("ctx") == b.get("ctx") and a.get("gl") in (b.get("gl"), "")
    w = res.report["window"]
    assert w["written"] and w["sentences"] == 3 and w["validation"] == "ok" and w["ready_s"] > 0
    # okno nie jest wysyłane drugi raz: porcje po 2 zdania osobno przed oknem, w oknie i po oknie
    def ceil2(k):
        return (k + 1) // 2

    by_stage = res.report["llm"]["by_stage"]
    assert by_stage["enrich_sentences"]["requests"] == ceil2(2) + ceil2(3) + ceil2(len(sids) - 5)
    assert base.report["llm"]["by_stage"]["enrich_sentences"]["requests"] == ceil2(len(sids))


def test_window_outside_batch_is_ignored(tmp_path, synth_file, segmenter, nlp):
    res = _run(tmp_path, synth_file, segmenter, nlp, from_sid="g999:c99:s9999", window=3)
    assert "window" not in res.report
    assert not (tmp_path / "out" / "batches" / "001.partial.json").exists()


def test_window_error_does_not_break_batch(tmp_path, synth_file, segmenter, nlp, monkeypatch):
    import eg_pipeline.batch_run as br

    def boom(*a, **k):
        def w(parts):
            raise RuntimeError("awaria zapisu okna")
        return w

    monkeypatch.setattr(br, "_window_writer", boom)
    res = _run(tmp_path, synth_file, segmenter, nlp, from_sid=None)
    full0 = json.loads((tmp_path / "out" / "batches" / "001.json").read_text())
    sid = _sents(full0)[1]["sentence_id"]
    res = _run(tmp_path / "x", synth_file, segmenter, nlp, from_sid=sid, window=2)
    assert res.report["batches_processed"] == [1]
    full = json.loads((tmp_path / "x" / "out" / "batches" / "001.json").read_text())
    assert [s["pl"] for s in _sents(full)] == [s["pl"] for s in _sents(full0)]


def test_window_llm_failure_falls_back_to_main_thread(tmp_path, synth_file, segmenter, nlp):
    """Pierwsza próba zapytań okna pada (błąd API) — batch i tak jest kompletny (ponowienie w wątku głównym)."""

    class Flaky(MockLLM):
        def __init__(self):
            super().__init__()
            self.fail_once = True

        def complete(self, requests):
            if self.fail_once and any("-w" in rq.custom_id for rq in requests):
                self.fail_once = False
                return [LLMResponse(rq.custom_id, None, "APIConnectionError: test") for rq in requests]
            return super().complete(requests)

    ref = _run(tmp_path / "r", synth_file, segmenter, nlp)
    full0 = json.loads((tmp_path / "r" / "out" / "batches" / "001.json").read_text())
    sid = _sents(full0)[0]["sentence_id"]
    res = run_batches(999, out_dir=tmp_path / "out", batches_spec="1", mock=True, source_file=synth_file, segmenter=segmenter,
                      nlp=nlp, log=lambda *a: None, llm_cfg=_cfg(tmp_path), llm=Flaky(), target=6, first=6, from_sid=sid, window=2)
    full = json.loads((tmp_path / "out" / "batches" / "001.json").read_text())
    assert [s["pl"] for s in _sents(full)] == [s["pl"] for s in _sents(full0)]
    assert ref.report["batches_processed"] == res.report["batches_processed"] == [1]


def test_align_prefetch_same_result_and_single_compute(monkeypatch):
    """prefetch_ctx liczy w tle; align_ctx bierze wynik z pamięci (ten sam), bez drugiego liczenia."""
    from concurrent.futures import ThreadPoolExecutor

    calls = []

    class FakeAligner:
        def align(self, en, pl, mask):
            calls.append(tuple(en))
            return [w.upper() if m else None for w, m in zip(en, mask)]

    align_mod.set_aligner(FakeAligner())
    try:
        ex = ThreadPoolExecutor(max_workers=2)
        toks, mask = ["The", "cat", "sat"], [False, True, True]
        align_mod.prefetch_ctx(ex, toks, "Kot siedział.", mask)
        align_mod.prefetch_ctx(ex, toks, "Kot siedział.", mask)  # duplikat: pominięty
        ex.shutdown(wait=True)
        assert align_mod.align_ctx(toks, "Kot siedział.", mask) == [None, "CAT", "SAT"]
        assert calls == [tuple(toks)]
        assert align_mod.align_ctx(["x"], "", [True]) == [None]
    finally:
        align_mod.set_aligner(None)


def test_prefetch_hook_runs_align_while_waiting(tmp_path, synth_file, segmenter, nlp, monkeypatch):
    """Z prawdziwym align_ctx (atrapa alignera): hak on_response zleca align po każdej odpowiedzi porcji zdań; wynik końcowy
    ma ctx z pamięci (liczony raz na zdanie)."""
    seen = []
    lock = threading.Lock()

    class FakeAligner:
        def align(self, en, pl, mask):
            with lock:
                seen.append(pl)
            return [("x" if m else None) for m in mask]

    monkeypatch.setattr(enrich_mod, "align_ctx", align_mod.align_ctx)
    align_mod.set_aligner(FakeAligner())
    try:
        res = _run(tmp_path, synth_file, segmenter, nlp)
        full = json.loads((tmp_path / "out" / "batches" / "001.json").read_text())
        pls = [s["pl"] for s in _sents(full)]
        assert sorted(seen) == sorted(p for p in pls if p.strip())  # raz na zdanie
        assert res.report["batches_processed"] == [1]
    finally:
        align_mod.set_aligner(None)


def test_usage_timings_reported():
    m = MockLLM()
    from eg_pipeline.llm import _T_ORIGIN  # noqa: F401
    import time

    rq = LLMRequest("s-c01-0000", "sys", "{}", 100, "enrich_sentences")
    r = LLMResponse("s-c01-0000", "{}", None, output_tokens=7)
    t = time.perf_counter()
    m.usage.note_timing(rq, r, t, t + 1.5)
    rep = m.usage.report(LLMConfig(), "sync", True)
    assert rep["request_seconds"]["count"] == 1 and rep["timings"][0]["s"] == 1.5 and rep["timings"][0]["out"] == 7


class RecSink(Sink):
    """Sink zapamiętujący KAŻDĄ wersję pliku (EN, potem okno z tłumaczeniem)."""

    def __init__(self):
        super().__init__()
        self.versions: dict[str, list[bytes]] = {}

    def put_file(self, path, data, message, attempts=8):
        super().put_file(path, data, message, attempts)
        self.versions.setdefault(path, []).append(data)


def test_en_partial_written_before_translation_with_identical_tokens(tmp_path, synth_file, segmenter, nlp):
    """audio-from-en: pierwszy zapis pliku częściowego = sam angielski (en_only, pl ""), te same sid/text/tokeny (t, upos)
    co w pełnym batchu — czasy wyrazów audio words[[ti,…]] z pliku EN pasują do tokenów pełnego batcha."""
    base = _run(tmp_path / "a", synth_file, segmenter, nlp)
    full0 = json.loads((tmp_path / "a" / "out" / "batches" / "001.json").read_text())
    sids = [s["sentence_id"] for s in _sents(full0)]
    sink = RecSink()
    res = _run(tmp_path / "b", synth_file, segmenter, nlp, sink=sink, from_sid=sids[1], window=3)
    vers = sink.versions["books/999/batches/001.partial.json"]
    assert len(vers) == 2
    en, tr = json.loads(vers[0]), json.loads(vers[1])
    assert en["partial"]["en_only"] is True and "en_only" not in tr["partial"]
    assert validate_batch_partial(en, res.manifest)[0] == "ok"
    # okno EN: co najmniej 8 zdań (szybki start audio), obcięte do końca batcha
    want = sids[1 : 1 + max(3, 8)]
    assert [s["sentence_id"] for s in _sents(en)] == want
    assert all(s["pl"] == "" for s in _sents(en))
    by = {s["sentence_id"]: s for s in _sents(full0)}
    for s in _sents(en):
        f = by[s["sentence_id"]]
        assert s["text"] == f["text"] and s["chapter"] == f["chapter"] and s["para"] == f["para"]
        assert [(t["t"], t["upos"], t["lem"], t["sep"]) for t in s["tokens"]] == [(t["t"], t["upos"], t["lem"], t["sep"]) for t in f["tokens"]]
    assert res.report["window_en"]["written"] and res.report["window_en"]["validation"] == "ok"
    assert base.report.get("window_en") is None


def test_en_partial_also_in_full_mode(tmp_path, synth_file, segmenter, nlp):
    """Plik EN nie zależy od trybu wzbogacenia (okno z tłumaczeniem tylko w lite) i jest kasowany po pełnym batchu."""
    sink = RecSink()
    full0 = _run(tmp_path / "a", synth_file, segmenter, nlp)
    sids = [s["sentence_id"] for s in _sents(json.loads((tmp_path / "a" / "out" / "batches" / "001.json").read_text()))]
    cfg = _cfg(tmp_path / "b", enrich_mode="full")
    res = run_batches(999, out_dir=tmp_path / "b" / "out", batches_spec="1", mock=True, source_file=synth_file, segmenter=segmenter,
                      nlp=nlp, log=lambda *a: None, llm_cfg=cfg, sink=sink, target=6, first=6, from_sid=sids[0], window=3)
    assert full0 is not None
    vers = sink.versions["books/999/batches/001.partial.json"]
    assert len(vers) == 1 and json.loads(vers[0])["partial"]["en_only"] is True
    assert "books/999/batches/001.partial.json" not in sink.files
    assert "window" not in res.report and res.report["window_en"]["written"]


def test_en_only_validator_rejects_translation(tmp_path, synth_file, segmenter, nlp):
    sink = RecSink()
    full0 = _run(tmp_path / "a", synth_file, segmenter, nlp)
    sids = [s["sentence_id"] for s in _sents(json.loads((tmp_path / "a" / "out" / "batches" / "001.json").read_text()))]
    res = _run(tmp_path / "b", synth_file, segmenter, nlp, sink=sink, from_sid=sids[0], window=3)
    assert full0 is not None
    en = json.loads(sink.versions["books/999/batches/001.partial.json"][0])
    en["chapters"][0]["sentences"][0]["pl"] = "x"
    assert validate_batch_partial(en, res.manifest)[0] == "błędy"
    en["chapters"][0]["sentences"][0]["pl"] = ""
    en["partial"]["en_only"] = False
    assert validate_batch_partial(en, res.manifest)[0] == "błędy"
