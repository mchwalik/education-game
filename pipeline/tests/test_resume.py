"""Runda 2: budżet tokenów, wznawianie (cache odpowiedzi, --from-chapter, stan z API), fale/batch, anulowanie, liczby kanoniczne (A5/A6)."""

import json
from types import SimpleNamespace as NS

import pytest

from eg_pipeline import cli, pipeline as pl
from eg_pipeline.cache import ResponseCache
from eg_pipeline.config import LLMConfig
from eg_pipeline.enrich import EnrichError, run_json
from eg_pipeline.llm import BudgetExceeded, DeadlineReached, LLMRequest, LLMResponse, MockLLM
from eg_pipeline.pipeline import CanonicalMismatch, RunIncomplete, run
from tests.test_upload_pipeline import api, server  # noqa: F401  (fixture `server` + helper)


class CountingMock(MockLLM):
    """Atrapa liczy wywołania `complete` i żądania; opcjonalnie pada po N żądaniach (symulacja przerwanego przebiegu)."""

    def __init__(self, fail_after_requests=None, mode="mock"):
        super().__init__()
        self.mode = mode
        self.calls, self.sent, self.fail_after = 0, [], fail_after_requests

    def complete(self, requests):
        self.calls += 1
        if self.fail_after is not None and len(self.sent) + len(requests) > self.fail_after:
            raise RuntimeError("padło w trakcie wywołania")
        self.sent += [r.custom_id for r in requests]
        return super().complete(requests)


def _run(tmp_path, synth_file, segmenter, nlp, llm, **kw):
    kw.setdefault("llm_cfg", LLMConfig(games_per_chapter=2))
    return run(999, out_dir=tmp_path, mock=True, source_file=synth_file, segmenter=segmenter, nlp=nlp, log=lambda *a: None,
               llm=llm, use_cache=True, **kw)


# --- cache odpowiedzi ----------------------------------------------------------------------------------------------------
def test_run_json_never_caches_unparseable_answers(tmp_path):
    rq = LLMRequest("x", "S", "U", 10)
    cache = ResponseCache(tmp_path, "m")

    class Bad:
        model_version = ""

        def complete(self, requests):
            return [LLMResponse(r.custom_id, "to nie JSON") for r in requests]

    with pytest.raises(EnrichError):
        run_json(Bad(), [rq], lambda r, d: d, cache=cache)
    assert cache.writes == 0 and cache.get(rq) is None


def test_cache_key_depends_on_model_prompt_and_content(tmp_path):
    a = LLMRequest("x", "S", "U1", 10)
    c1, c2, c3 = ResponseCache(tmp_path, "m1"), ResponseCache(tmp_path, "m2"), ResponseCache(tmp_path, "m1", salt="v2")
    assert len({c1.key(a), c2.key(a), c3.key(a), c1.key(LLMRequest("x", "S", "U2", 10)), c1.key(LLMRequest("x", "S", "U1", 11))}) == 5
    assert c1.key(a) == c1.key(LLMRequest("inny-id", "S", "U1", 10))  # custom_id nie wchodzi do klucza (adresowanie treścią)


def test_second_run_pays_nothing_for_finished_chapters(tmp_path, synth_file, segmenter, nlp):
    first = CountingMock()
    _run(tmp_path, synth_file, segmenter, nlp, first)
    assert first.sent  # coś zapłacone
    second = CountingMock()
    res = _run(tmp_path, synth_file, segmenter, nlp, second, reimport=True)  # reimport = regeneruj wszystko
    assert second.sent == [] and res.report["cache"]["hits"] == len(first.sent)  # wszystko z cache, zero wywołań modelu


def test_interrupted_run_resumes_without_paying_again(tmp_path, synth_file, segmenter, nlp):
    cfg = LLMConfig(games_per_chapter=2)
    one = CountingMock()
    _run(tmp_path / "ref", synth_file, segmenter, nlp, one, llm_cfg=cfg)
    total_requests = len(one.sent)
    broken = CountingMock(fail_after_requests=total_requests - 1)  # padnie tuż przed końcem (przy ostatnim rozdziale)
    out = tmp_path / "run"
    with pytest.raises(RuntimeError, match="padło"):
        _run(out, synth_file, segmenter, nlp, broken, llm_cfg=cfg)
    done_chapters = sorted(p.name for p in (out / "chapters").iterdir())
    assert 0 < len(done_chapters) < 3  # część rozdziałów już gotowa i zapisana
    resumed = CountingMock()
    res = _run(out, synth_file, segmenter, nlp, resumed, llm_cfg=cfg)
    assert len(resumed.sent) < total_requests and len(broken.sent) + len(resumed.sent) == total_requests  # żadne żądanie dwa razy
    assert res.report["chapters_skipped_ready"] and [c["status"] for c in res.manifest["chapters"]] == ["ready"] * 3


def test_from_chapter(tmp_path, synth_file, segmenter, nlp):
    m = CountingMock()
    res = _run(tmp_path, synth_file, segmenter, nlp, m, from_chapter=2)
    assert res.report["chapters_requested"] == [2, 3] and sorted(p.name for p in (tmp_path / "chapters").iterdir()) == ["02.json", "03.json"]
    assert [c["status"] for c in res.manifest["chapters"]] == ["pending", "ready", "ready"]
    with pytest.raises(ValueError, match="from-chapter"):
        _run(tmp_path / "x", synth_file, segmenter, nlp, CountingMock(), from_chapter=9)


# --- fale: jedna partia na wiele rozdziałów ---------------------------------------------------------------------------------
def test_batch_mode_sends_whole_book_in_one_batch_not_two_per_chapter(tmp_path, synth_file, segmenter, nlp):
    m = CountingMock(mode="batch")
    res = _run(tmp_path, synth_file, segmenter, nlp, m)
    assert m.calls == 1  # jedno wywołanie (= jedna partia) dla zdań i gier wszystkich 3 rozdziałów
    assert any(c.startswith("s-c01") for c in m.sent) and any(c.startswith("g-c03") or c.startswith("g-c02") for c in m.sent)
    assert [c["status"] for c in res.manifest["chapters"]] == ["ready"] * 3


def test_batch_mode_waves_of_n_chapters(tmp_path, synth_file, segmenter, nlp):
    m = CountingMock(mode="batch")
    _run(tmp_path, synth_file, segmenter, nlp, m, llm_cfg=LLMConfig(games_per_chapter=2, chapters_per_wave=2))
    assert m.calls == 2  # fala 1 = rozdziały 1-2, fala 2 = rozdział 3


def test_sync_mode_goes_chapter_by_chapter(tmp_path, synth_file, segmenter, nlp):
    m = CountingMock(mode="sync")
    _run(tmp_path, synth_file, segmenter, nlp, m)
    assert m.calls >= 3 and m.sent[0].startswith("s-c01")  # pierwszy rozdział gotowy, zanim ruszy drugi


# --- budżet: twarde zatrzymanie z raportem --------------------------------------------------------------------------------------
def _msg(text, i=10, o=5):
    return NS(content=[NS(type="text", text=text)], usage=NS(input_tokens=i, output_tokens=o, cache_read_input_tokens=0, cache_creation_input_tokens=0),
              model="m-1", stop_reason="end_turn")


class MockAsAnthropic:
    """Fałszywy klient `anthropic` odpowiadający jak MockLLM (poprawny JSON), liczy wywołania."""

    def __init__(self):
        self.calls = 0
        outer = self

        class Messages:
            def create(self, **kw):
                outer.calls += 1
                rq = LLMRequest("x", kw["system"][0]["text"], kw["messages"][0]["content"], kw["max_tokens"])
                return _msg(MockLLM().complete([rq])[0].text, i=15_000, o=0)  # duże zużycie na wywołanie, by budżet 60k został dotknięty

        self.messages = Messages()


def test_budget_hard_stop_writes_report_posts_error_and_keeps_paid_answers(tmp_path, synth_file, segmenter, nlp, server):
    from eg_pipeline.llm import AnthropicSyncClient

    cfg = LLMConfig(model="m", games_per_chapter=2, token_budget=60_000, max_tokens=8000)
    fake = MockAsAnthropic()
    client = AnthropicSyncClient(cfg, client=fake)
    with pytest.raises(BudgetExceeded):
        run(999, out_dir=tmp_path, source_file=synth_file, segmenter=segmenter, nlp=nlp, llm=client, llm_cfg=cfg, upload=True,
            api=api(server), log=lambda *a: None)
    rep = json.loads((tmp_path / "report.json").read_text())
    assert rep["budget_stop"]["budget_tokens"] == 60_000 and rep["budget_stop"]["call_estimate_tokens"] > 8000 and "hint" in rep["budget_stop"]
    assert rep["budget"]["used_tokens"] <= 60_000 and rep["error"].startswith("BudgetExceeded")
    last = server.calls[-1]
    body = json.loads(last["body"])
    assert last["path"].endswith("/status") and body["state"] == "error" and "budżet" in body["message"] and body["event_id"]
    assert len(list((tmp_path / "llm-cache").glob("*.json"))) == fake.calls  # każda zapłacona i poprawna odpowiedź jest w cache
    calls_before = fake.calls
    # wznowienie z większym budżetem: nie płaci za to, co już jest
    cfg2 = LLMConfig(model="m", games_per_chapter=2, token_budget=10_000_000)
    res = run(999, out_dir=tmp_path, source_file=synth_file, segmenter=segmenter, nlp=nlp, llm=AnthropicSyncClient(cfg2, client=fake), llm_cfg=cfg2,
              log=lambda *a: None)
    # rozdziały gotowe przed zatrzymaniem są pominięte, płacimy tylko za brakujące żądania (2 na rozdział: zdania + gry)
    assert res.report["chapters_skipped_ready"] and fake.calls - calls_before == 2 * len(res.report["chapters_processed"])
    assert [c["status"] for c in res.manifest["chapters"]] == ["ready"] * 3


def test_real_run_without_budget_refuses_to_start(tmp_path, synth_file, segmenter, nlp, monkeypatch):
    monkeypatch.delenv("EG_TOKEN_BUDGET", raising=False)
    with pytest.raises(Exception, match="EG_TOKEN_BUDGET"):
        run(999, out_dir=tmp_path, source_file=synth_file, segmenter=segmenter, nlp=nlp, llm_cfg=LLMConfig(model="m"), log=lambda *a: None)
    assert not (tmp_path / "chapters").exists() or not list((tmp_path / "chapters").iterdir())  # nic nie wyprodukowano


def test_cli_exit_codes_budget_and_incomplete(tmp_path, synth_file, capsys, monkeypatch):
    monkeypatch.setenv("EG_LLM_MODEL", "m")
    monkeypatch.delenv("EG_TOKEN_BUDGET", raising=False)
    assert cli.main(["run", "--book", "999", "--out", str(tmp_path / "o"), "--source-file", str(synth_file)]) == 1
    assert "EG_TOKEN_BUDGET" in capsys.readouterr().err

    def raise_incomplete(*a, **k):
        raise RunIncomplete("PRZERWANO DO WZNOWIENIA: limit czasu")

    monkeypatch.setattr(pl, "run", raise_incomplete)
    assert cli.main(["run", "--book", "999", "--mock", "--out", str(tmp_path / "o2"), "--source-file", str(synth_file)]) == 3
    assert "WZNOWIENIA" in capsys.readouterr().err


def test_run_deadline_stops_resumably(tmp_path, synth_file, segmenter, nlp, server):
    class Late(CountingMock):
        def complete(self, requests):
            raise DeadlineReached("limit czasu przebiegu", {})

    with pytest.raises(RunIncomplete, match="WZNOWIENIA"):
        _run(tmp_path, synth_file, segmenter, nlp, Late(), upload=True, api=api(server))
    rep = json.loads((tmp_path / "report.json").read_text())
    assert rep["incomplete"] is True and rep["resume"]["next_chapter"] == 1 and rep["resume"]["missing_chapters"] == [1, 2, 3]


# --- A5: ponowny przebieg nie cofa gotowej książki -------------------------------------------------------------------------------
def test_rerun_keeps_ready_chapters_from_api_and_does_not_regenerate_them(tmp_path, synth_file, segmenter, nlp, server):
    ref = tmp_path / "ref"
    _run(ref, synth_file, segmenter, nlp, CountingMock())
    man = json.loads((ref / "manifest.json").read_bytes())
    ready_api = [{"n": c["n"], "sha256": c["package"]["sha256"], "size": c["package"]["size"], "sentence_count": c["sentence_count"]}
                 for c in man["chapters"][:2]]
    server.status_response = {"ready_chapters": ready_api}
    m = CountingMock()
    out = tmp_path / "again"
    res = _run(out, synth_file, segmenter, nlp, m, upload=True, api=api(server))
    started = json.loads(server.calls[0]["body"])
    assert started["state"] == "started" and started["include_ready_chapters"] is True
    manifests = [json.loads(c["body"]) for c in server.calls if c["path"].endswith("/manifest")]
    # już pierwszy manifest przebiegu zachowuje gotowe rozdziały 1-2 (API odrzuciłoby manifest je cofający)
    assert [c["status"] for c in manifests[0]["chapters"]] == ["ready", "ready", "pending"]
    assert all(c["status"] == "ready" for c in manifests[-1]["chapters"][:2])
    puts = [c["path"].rsplit("/", 1)[1] for c in server.calls if "/chapters/" in c["path"]]
    assert puts == ["3"] and res.report["chapters_skipped_ready"] == [1, 2] and all(not s.startswith(("s-c01", "s-c02", "g-c01", "g-c02")) for s in m.sent)


def test_reimport_flag_regenerates_chosen_chapters_but_manifest_keeps_old_until_replaced(tmp_path, synth_file, segmenter, nlp, server):
    ref = tmp_path / "ref"
    _run(ref, synth_file, segmenter, nlp, CountingMock())
    man = json.loads((ref / "manifest.json").read_bytes())
    server.status_response = {"ready_chapters": [{"n": c["n"], "sha256": c["package"]["sha256"], "size": c["package"]["size"],
                                                  "sentence_count": c["sentence_count"]} for c in man["chapters"]]}
    res = _run(tmp_path / "re", synth_file, segmenter, nlp, CountingMock(), upload=True, api=api(server), reimport=True, chapters_spec="2")
    manifests = [json.loads(c["body"]) for c in server.calls if c["path"].endswith("/manifest")]
    assert [c["status"] for c in manifests[0]["chapters"]] == ["ready"] * 3  # nic nie jest cofnięte
    assert [p["path"].rsplit("/", 1)[1] for p in server.calls if "/chapters/" in p["path"]] == ["2"]
    assert res.report["chapters_processed"] == [2]


def test_local_resume_from_disk_without_api(tmp_path, synth_file, segmenter, nlp):
    _run(tmp_path, synth_file, segmenter, nlp, CountingMock(), chapters_spec="1-2")
    m = CountingMock()
    res = _run(tmp_path, synth_file, segmenter, nlp, m)
    assert res.report["chapters_skipped_ready"] == [1, 2] and res.report["chapters_processed"] == [3]


def test_error_status_carries_event_id_for_idempotent_retries(tmp_path, synth_file, segmenter, nlp, server):
    class Boom(CountingMock):
        def complete(self, requests):
            raise RuntimeError("model padł")

    with pytest.raises(RuntimeError):
        _run(tmp_path, synth_file, segmenter, nlp, Boom(), upload=True, api=api(server))
    import re

    body = json.loads(server.calls[-1]["body"])
    assert re.match(r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", body["event_id"])


# --- A6: liczby kanoniczne w przebiegu ---------------------------------------------------------------------------------------------
def test_canonical_counts_are_checked_inside_run(tmp_path, synth_file, segmenter, nlp, server, monkeypatch):
    ok = _run(tmp_path / "ok", synth_file, segmenter, nlp, CountingMock())
    sents = sum(c["sentence_count"] for c in ok.manifest["chapters"])
    paras = None
    from eg_pipeline.clean import clean_book

    paras = clean_book(synth_file.read_bytes()).paragraph_count
    good = {"sentences": sents, "paragraphs": paras, "chapters": 3}
    monkeypatch.setitem(pl.CANON, "999", good)
    res = _run(tmp_path / "good", synth_file, segmenter, nlp, CountingMock())
    assert not any("kanoniczn" in w for w in res.report["warnings"])

    monkeypatch.setitem(pl.CANON, "999", {**good, "sentences": sents + 1})
    m = CountingMock()
    with pytest.raises(CanonicalMismatch, match="liczba zdań"):
        _run(tmp_path / "bad", synth_file, segmenter, nlp, m, upload=True, api=api(server))
    assert m.sent == [] and not [c for c in server.calls if "/chapters/" in c["path"] or c["path"].endswith("/manifest")]  # przed wydatkiem i uploadem
    assert json.loads(server.calls[-1]["body"])["state"] == "error"

    monkeypatch.setitem(pl.CANON, "999", {**good, "chapters": 4})
    with pytest.raises(CanonicalMismatch, match="rozdziały"):
        _run(tmp_path / "bad2", synth_file, segmenter, nlp, CountingMock())

    monkeypatch.setitem(pl.CANON, "999", {**good, "sentences": sents + 1})
    res = _run(tmp_path / "ign", synth_file, segmenter, nlp, CountingMock(), ignore_canonical=True)
    assert any("ignore-canonical" in w for w in res.report["warnings"])


def test_preserved_chapter_with_different_sentence_count_is_rejected(tmp_path, synth_file, segmenter, nlp, server, monkeypatch):
    ref = _run(tmp_path / "ref", synth_file, segmenter, nlp, CountingMock())
    c = ref.manifest["chapters"][0]
    monkeypatch.setitem(pl.CANON, "999", {"sentences": sum(x["sentence_count"] for x in ref.manifest["chapters"]),
                                          "paragraphs": __import__("eg_pipeline.clean", fromlist=["x"]).clean_book(synth_file.read_bytes()).paragraph_count,
                                          "chapters": 3})
    server.status_response = {"ready_chapters": [{"n": 1, "sha256": c["package"]["sha256"], "size": c["package"]["size"],
                                                  "sentence_count": c["sentence_count"] + 5}]}
    with pytest.raises(CanonicalMismatch, match="rozdział 1"):
        _run(tmp_path / "x", synth_file, segmenter, nlp, CountingMock(), upload=True, api=api(server))
