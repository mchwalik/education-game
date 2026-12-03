import json
from types import SimpleNamespace as NS

import pytest

from eg_pipeline.config import MODEL_PLACEHOLDER, LLMConfig
from eg_pipeline.llm import (
    AnthropicBatchClient, AnthropicSyncClient, BatchTimeout, BudgetExceeded, DeadlineReached, LLMError, LLMRequest, MockLLM,
    estimate_request_tokens, make_client, parse_json_text, require_budget,
)


def msg(text, i=10, o=5, stop="end_turn"):
    return NS(content=[NS(type="text", text=text)], usage=NS(input_tokens=i, output_tokens=o, cache_read_input_tokens=1, cache_creation_input_tokens=2),
              model="m-1", stop_reason=stop)


class FakeMessages:
    def __init__(self, replies):
        self.replies, self.calls = replies, []

    def create(self, **kw):
        self.calls.append(kw)
        r = self.replies.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


def cfg(**kw):
    kw.setdefault("token_budget", 10_000_000)
    return LLMConfig(model="test-model", **kw)


def test_placeholder_model_refuses_real_client():
    with pytest.raises(LLMError, match="EG_LLM_MODEL"):
        AnthropicSyncClient(LLMConfig(model=MODEL_PLACEHOLDER), client=object())
    with pytest.raises(LLMError, match="EG_LLM_MODEL"):
        AnthropicBatchClient(LLMConfig(model=MODEL_PLACEHOLDER), client=object())


def test_sync_call_shape_and_usage():
    fake = NS(messages=FakeMessages([msg('{"a":1}')]))
    c = AnthropicSyncClient(cfg(), client=fake)
    r = c.complete([LLMRequest("x1", "SYS", "USER", 99)])[0]
    kw = fake.messages.calls[0]
    assert kw["model"] == "test-model" and kw["max_tokens"] == 99
    assert kw["system"][0]["text"] == "SYS" and kw["system"][0]["cache_control"] == {"type": "ephemeral"}
    assert kw["messages"] == [{"role": "user", "content": "USER"}]
    assert (r.text, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens) == ('{"a":1}', 10, 5, 1, 2)
    assert (c.usage.input_tokens, c.usage.output_tokens, c.usage.requests) == (10, 5, 1) and c.model_version == "m-1"


def test_sync_error_and_truncation_reported_not_raised():
    fake = NS(messages=FakeMessages([RuntimeError("boom"), msg("{", stop="max_tokens")]))
    c = AnthropicSyncClient(cfg(), client=fake)
    a, b = c.complete([LLMRequest("a", "s", "u", 1), LLMRequest("b", "s", "u", 1)])
    assert "boom" in a.error and a.text is None and "max_tokens" in b.error and c.usage.failed == 2


def test_budget_exceeded_stops_before_next_call():
    fake = NS(messages=FakeMessages([msg("{}", 60, 60), msg("{}")]))
    c = AnthropicSyncClient(cfg(token_budget=100), client=fake)
    with pytest.raises(BudgetExceeded):
        c.complete([LLMRequest("a", "s", "u", 1), LLMRequest("b", "s", "u", 1)])
    assert len(fake.messages.calls) == 1


class FakeBatches:
    def __init__(self, statuses, results):
        self.statuses, self._results, self.created, self.cancelled, self.creates = statuses, results, None, [], 0

    def create(self, requests):
        self.created = requests
        self.creates += 1
        return NS(id="msgbatch_1", processing_status="in_progress")

    def retrieve(self, bid):
        assert bid == "msgbatch_1"
        return NS(id=bid, processing_status=self.statuses.pop(0) if self.statuses else "ended")

    def cancel(self, bid):
        self.cancelled.append(bid)
        return NS(id=bid, processing_status="canceling")

    def results(self, bid):
        return iter(self._results)


def entry(cid, text=None, typ="succeeded", i=7, o=3):
    if typ == "succeeded":
        return NS(custom_id=cid, result=NS(type="succeeded", message=msg(text, i, o)))
    return NS(custom_id=cid, result=NS(type=typ, error=NS(error=NS(message="nope"))))


def test_batch_flow_polls_and_maps_results_by_custom_id():
    sleeps = []
    fb = FakeBatches(["in_progress", "ended"], [entry("b", "{}"), entry("a", '{"k":1}'), entry("c", typ="expired")])
    c = AnthropicBatchClient(cfg(), client=NS(messages=NS(batches=fb)), sleep=sleeps.append)
    out = c.complete([LLMRequest("a", "S", "U", 5, "st"), LLMRequest("b", "S", "U", 5), LLMRequest("c", "S", "U", 5), LLMRequest("d", "S", "U", 5)])
    assert [r.custom_id for r in out] == ["a", "b", "c", "d"]
    assert out[0].text == '{"k":1}' and out[1].text == "{}"
    assert "expired" in out[2].error and out[3].error == "brak wyniku w partii"
    assert len(sleeps) == 1
    p = fb.created[0]
    assert p["custom_id"] == "a" and p["params"]["model"] == "test-model" and p["params"]["system"][0]["cache_control"]
    assert c.usage.input_tokens == 14 and c.usage.failed == 2


def test_batch_rejects_bad_custom_id():
    c = AnthropicBatchClient(cfg(), client=NS(messages=NS(batches=FakeBatches([], []))))
    with pytest.raises(LLMError, match="custom_id"):
        c.complete([LLMRequest("bad id!", "s", "u", 1)])


def test_batch_timeout_cancels_batch_and_hands_back_finished_results():
    fb = FakeBatches(["in_progress", "ended"], [entry("a", '{"k":1}', i=7, o=3), entry("b", typ="canceled")])
    c = AnthropicBatchClient(cfg(batch_timeout_seconds=-1), client=NS(messages=NS(batches=fb)), sleep=lambda s: None)
    with pytest.raises(BatchTimeout, match="nie zakończyła") as ei:
        c.complete([LLMRequest("a", "s", "u", 1), LLMRequest("b", "s", "u", 1)])
    assert fb.cancelled == ["msgbatch_1"]  # partia anulowana, nie liczy się dalej
    assert set(ei.value.partial) == {"a"} and ei.value.partial["a"].text == '{"k":1}'
    assert c.usage.input_tokens == 7  # zużycie tego, co zdążyło się policzyć, jest rozliczone


def test_batch_run_deadline_cancels_too():
    fb = FakeBatches(["in_progress", "ended"], [])
    c = AnthropicBatchClient(cfg(), client=NS(messages=NS(batches=fb)), sleep=lambda s: None)
    c.deadline = 0.0  # już minął
    with pytest.raises(DeadlineReached):
        c.complete([LLMRequest("a", "s", "u", 1)])
    assert fb.creates == 0  # po terminie nie wysyłamy nowej partii


def test_batch_reattaches_to_inflight_batch_instead_of_creating_second(tmp_path):
    reqs = [LLMRequest("a", "S", "U", 5)]
    fb = FakeBatches(["in_progress"], [])
    c1 = AnthropicBatchClient(cfg(batch_timeout_seconds=-1), client=NS(messages=NS(batches=fb)), sleep=lambda s: None, state_dir=tmp_path)
    fb.cancel = lambda bid: (_ for _ in ()).throw(RuntimeError("anulowanie nie wyszło"))  # job zabity przed anulowaniem
    with pytest.raises(BatchTimeout):
        c1.complete(reqs)
    assert fb.creates == 1 and list(tmp_path.glob("batch-*.json"))
    fb2 = FakeBatches(["ended"], [entry("a", "{}")])
    fb2.creates = 0
    c2 = AnthropicBatchClient(cfg(), client=NS(messages=NS(batches=fb2)), sleep=lambda s: None, state_dir=tmp_path)
    out = c2.complete(reqs)
    assert out[0].text == "{}" and fb2.creates == 0 and not list(tmp_path.glob("batch-*.json"))


def test_budget_is_required_for_real_clients():
    no_budget = LLMConfig(model="m", token_budget=None)
    with pytest.raises(LLMError, match="EG_TOKEN_BUDGET"):
        require_budget(no_budget)
    with pytest.raises(LLMError, match="EG_TOKEN_BUDGET"):
        AnthropicSyncClient(no_budget, client=object())
    with pytest.raises(LLMError, match="EG_TOKEN_BUDGET"):
        AnthropicBatchClient(no_budget, client=object())
    with pytest.raises(LLMError, match="EG_TOKEN_BUDGET"):
        make_client(no_budget, mock=False)
    assert isinstance(make_client(no_budget, mock=True), MockLLM)  # mock nie wydaje tokenów


def test_budget_default_is_not_set_from_environment(monkeypatch):
    monkeypatch.delenv("EG_TOKEN_BUDGET", raising=False)
    assert LLMConfig(model="m").token_budget is None
    monkeypatch.setenv("EG_TOKEN_BUDGET", "123")
    assert LLMConfig(model="m").token_budget == 123


def test_estimate_is_upper_bound_input_bytes_plus_max_tokens():
    rq = LLMRequest("a", "sys", "żółć", 50)  # "żółć" = 4 znaki, 8 bajtów UTF-8
    assert estimate_request_tokens(rq) == 3 + 8 + 50


def test_sync_budget_checked_before_each_call_with_estimate():
    # zużycie 0 + szacunek (2 bajty + 100) = 102 > 100: nie wolno wysłać nawet pierwszego żądania
    fake = NS(messages=FakeMessages([msg("{}")]))
    c = AnthropicSyncClient(cfg(token_budget=100), client=fake)
    with pytest.raises(BudgetExceeded) as ei:
        c.complete([LLMRequest("a", "s", "u", 100)])
    assert fake.messages.calls == []
    e = ei.value
    assert (e.used, e.estimate, e.budget, e.custom_id) == (0, 102, 100, "a") and "EG_TOKEN_BUDGET" in e.report()["hint"]


def test_sync_budget_stop_keeps_finished_responses_for_the_cache():
    fake = NS(messages=FakeMessages([msg('{"a":1}', 40, 20), msg("{}")]))
    c = AnthropicSyncClient(cfg(token_budget=65), client=fake)
    with pytest.raises(BudgetExceeded) as ei:
        c.complete([LLMRequest("a", "s", "u", 5), LLMRequest("b", "s", "u", 5)])
    # „a” (szacunek 7) mieści się; po nim zużyto 60, szacunek „b” 7 -> 67 > 65: stop, a odpowiedź „a” wraca do zapisu
    assert list(ei.value.partial) == ["a"] and len(fake.messages.calls) == 1


def test_batch_budget_checked_on_whole_batch_estimate_before_sending():
    fb = FakeBatches([], [])
    c = AnthropicBatchClient(cfg(token_budget=200), client=NS(messages=NS(batches=fb)), sleep=lambda s: None)
    with pytest.raises(BudgetExceeded) as ei:
        c.complete([LLMRequest("a", "s", "u", 100), LLMRequest("b", "s", "u", 100)])  # 2 * 102 = 204 > 200
    assert fb.creates == 0 and ei.value.requests == 2


def test_cost_report_unknown_without_prices_and_with_prices():
    c = AnthropicSyncClient(cfg(), client=NS(messages=FakeMessages([msg("{}", 1_000_000, 500_000)])))
    c.complete([LLMRequest("a", "s", "u", 1)])
    rep = c.usage.report(cfg(), "sync", False)
    # bez cen: same tokeny, koszt null, notka wymienia brakujące zmienne (także cache, bo przebieg miał tokeny cache 1 i 2)
    assert rep["input_tokens"] == 1_000_000 and rep["estimated_cost"] is None and "cost_unit" not in rep
    assert rep["total_tokens"] == 1_000_000 + 500_000 + 1 + 2
    for var in ("EG_PRICE_INPUT_PER_MTOK", "EG_PRICE_OUTPUT_PER_MTOK", "EG_PRICE_CACHE_READ_PER_MTOK", "EG_PRICE_CACHE_WRITE_PER_MTOK"):
        assert var in rep["cost_note"]
    # ceny wejścia/wyjścia bez cen cache: nadal null — tokenów cache NIE wyceniamy „po cenie wejścia” (to byłoby założenie)
    half = cfg(price_input_per_mtok=2.0, price_output_per_mtok=10.0)
    r_half = c.usage.report(half, "sync", False)
    assert r_half["estimated_cost"] is None and "EG_PRICE_CACHE_READ_PER_MTOK" in r_half["cost_note"]
    assert "EG_PRICE_INPUT_PER_MTOK" not in r_half["cost_note"]
    priced = cfg(price_input_per_mtok=2.0, price_output_per_mtok=10.0, price_cache_read_per_mtok=1_000_000.0,
                 price_cache_write_per_mtok=500_000.0)
    sync = c.usage.report(priced, "sync", False)["estimated_cost"]
    batch = c.usage.report(priced, "batch", False)["estimated_cost"]
    # 1e6*2 + 5e5*10 + 1*1e6 + 2*5e5 = 2e6 + 5e6 + 1e6 + 1e6 → /1e6 = 9.0
    assert sync == pytest.approx(9.0) and batch == pytest.approx(4.5)
    assert c.usage.report(priced, "mock", True)["estimated_cost"] is None
    assert "mock" in c.usage.report(priced, "mock", True)["cost_note"]


def test_cost_without_cache_tokens_needs_only_input_output_prices():
    c = AnthropicSyncClient(cfg(), client=NS(messages=FakeMessages([NS(content=[NS(type="text", text="{}")],
        usage=NS(input_tokens=1_000_000, output_tokens=1_000_000, cache_read_input_tokens=0, cache_creation_input_tokens=0),
        model="m", stop_reason="end_turn")])))
    c.complete([LLMRequest("a", "s", "u", 1)])
    assert c.usage.report(cfg(price_input_per_mtok=1.0, price_output_per_mtok=3.0), "sync", False)["estimated_cost"] == pytest.approx(4.0)


def test_env_prices_are_read_from_environment(monkeypatch):
    monkeypatch.setenv("EG_PRICE_CACHE_READ_PER_MTOK", "0.25")
    monkeypatch.setenv("EG_PRICE_CACHE_WRITE_PER_MTOK", "")
    c = LLMConfig()
    assert c.price_cache_read_per_mtok == 0.25 and c.price_cache_write_per_mtok is None


def test_truncated_response_kept_in_partial_on_stop(monkeypatch):
    """Przerwa w środku wywołania sync: odpowiedź ucięta trafia do `partial` (żeby wywołujący zapamiętał ucięcie), błąd API nie."""
    import eg_pipeline.llm as llm_mod

    fake = NS(messages=FakeMessages([msg("{", stop="max_tokens"), RuntimeError("boom")]))
    c = AnthropicSyncClient(cfg(), client=fake)
    clock = iter([0.0, 0.0, 10.0])  # trzecie żądanie zastaje przekroczony limit czasu przebiegu
    monkeypatch.setattr(llm_mod.time, "monotonic", lambda: next(clock))
    c.deadline = 5.0
    with pytest.raises(DeadlineReached) as ei:
        c.complete([LLMRequest("a", "s", "u", 1), LLMRequest("b", "s", "u", 1), LLMRequest("c", "s", "u", 1)])
    assert set(ei.value.partial) == {"a"} and "max_tokens" in ei.value.partial["a"].error


def test_mock_is_deterministic_and_offline():
    payload = {"task": "sentences", "sentences": [{"id": "g1:c01:s0007", "text": "A b c.", "tokens": [[0, "A", "a", "DET", 0], [1, "b", "b", "NOUN", 1], [2, "c", "c", "NOUN", 1]], "pairs": []}]}
    rq = LLMRequest("x", "s", json.dumps(payload), 10)
    a, b = MockLLM().complete([rq])[0], MockLLM().complete([rq])[0]
    assert a.text == b.text and json.loads(a.text)["sentences"][0]["phrases"]  # n=7 -> atrapa dodaje frazę


def test_make_client_selection(monkeypatch):
    assert isinstance(make_client(LLMConfig(), mock=True), MockLLM)
    with pytest.raises(LLMError):
        make_client(LLMConfig(mode="weird", model="m"), mock=False)


def test_parse_json_text_variants():
    assert parse_json_text('```json\n{"a": 1}\n```') == {"a": 1}
    assert parse_json_text('Here: {"a": [1]} thanks') == {"a": [1]}
    with pytest.raises(ValueError):
        parse_json_text("no json")


def test_batch_parses_real_sdk_types():
    """Odpowiedzi budowane z prawdziwych klas pakietu `anthropic` (offline) — pilnuje zgodności pól z SDK."""
    from anthropic.types.messages import MessageBatchIndividualResponse

    ok = MessageBatchIndividualResponse.model_validate(
        {
            "custom_id": "a",
            "result": {
                "type": "succeeded",
                "message": {
                    "id": "msg_1", "type": "message", "role": "assistant", "model": "m-sdk", "stop_reason": "end_turn",
                    "stop_sequence": None, "content": [{"type": "text", "text": '{"ok": true}'}],
                    "usage": {"input_tokens": 11, "output_tokens": 4},
                },
            },
        }
    )
    bad = MessageBatchIndividualResponse.model_validate(
        {"custom_id": "b", "result": {"type": "errored", "error": {"type": "error", "error": {"type": "invalid_request_error", "message": "zły parametr"}}}}
    )
    fb = FakeBatches(["ended"], [ok, bad])
    c = AnthropicBatchClient(cfg(), client=NS(messages=NS(batches=fb)), sleep=lambda s: None)
    a, b = c.complete([LLMRequest("a", "s", "u", 5), LLMRequest("b", "s", "u", 5)])
    assert a.text == '{"ok": true}' and (a.input_tokens, a.output_tokens) == (11, 4) and c.model_version == "m-sdk"
    assert b.text is None and "errored" in b.error and "zły parametr" in b.error


def test_sync_parallel_keeps_order_and_counts_usage():
    # 03.12.2026: tryb sync wysyła porcje równolegle (EG_SYNC_CONCURRENCY), kolejność odpowiedzi jak żądań
    import threading, time as _t
    from types import SimpleNamespace
    from eg_pipeline.config import LLMConfig
    from eg_pipeline.llm import AnthropicSyncClient, LLMRequest
    active = [0]; peak = [0]; lock = threading.Lock()

    class Msgs:
        def create(self, **kw):
            with lock:
                active[0] += 1; peak[0] = max(peak[0], active[0])
            _t.sleep(0.05)
            with lock:
                active[0] -= 1
            u = kw["messages"][0]["content"]
            return SimpleNamespace(model="m-1", stop_reason="end_turn", content=[SimpleNamespace(type="text", text="echo:" + u)],
                                   usage=SimpleNamespace(input_tokens=10, output_tokens=5, cache_read_input_tokens=0, cache_creation_input_tokens=0))

    cfg = LLMConfig(model="m", token_budget=10_000_000, sync_concurrency=4)
    c = AnthropicSyncClient(cfg, client=SimpleNamespace(messages=Msgs()))
    reqs = [LLMRequest(f"r{i}", "sys", f"u{i}", 100, "sentences") for i in range(10)]
    out = c.complete(reqs)
    assert [r.custom_id for r in out] == [f"r{i}" for i in range(10)]
    assert [r.text for r in out] == [f"echo:u{i}" for i in range(10)]
    assert 1 < peak[0] <= 4 and c.usage.total == 150


# --- diagnostyka uciętych odpowiedzi (stop_reason=max_tokens) ---------------------------------------
def _sent_rq(cid, n, max_tokens=100):
    payload = {"task": "sentences", "sentences": [{"id": f"s{i}", "text": "x"} for i in range(n)]}
    return LLMRequest(cid, "s", json.dumps(payload), max_tokens, "enrich_sentences")


def test_truncation_diagnostics_in_usage_report_and_log(capsys):
    raw = '{"sentences": [{"id": "s0", "words": [{"i": 0}]}, {"id": "s1", "words": [{"i": 0, "gl": "ucię'
    fake = NS(messages=FakeMessages([msg(raw, o=100, stop="max_tokens"), msg('{"a":1}', o=7)]))
    c = AnthropicSyncClient(cfg(), client=fake)
    c.complete([_sent_rq("s-c01-0000", 5), _sent_rq("s-c01-0001", 2)])
    rep = c.usage.report(cfg(), c.mode, False)
    assert rep["truncated_count"] == 1 and rep["truncated_output_tokens"] == 100
    (t,) = rep["truncated"]
    assert t["custom_id"] == "s-c01-0000" and t["model"] == "m-1" and t["max_tokens"] == 100 and t["output_tokens"] == 100
    assert t["sentences_in_chunk"] == 5 and t["words_keys"] == 2 and t["id_keys"] == 2 and t["sentence_id_keys"] == 0
    assert t["tail"] == raw[-300:] and t["stage"] == "enrich_sentences"
    log = [ln for ln in capsys.readouterr().err.splitlines() if "ucięta" in ln]
    assert len(log) == 1 and "s-c01-0000" in log[0] and "output_tokens=100" in log[0] and "zdań_w_porcji=5" in log[0]
    json.dumps(rep)  # raport musi dać się zapisać do report.json


def test_truncation_tail_is_last_300_chars_and_list_capped(capsys):
    long = '{"sentences": [' + ", ".join('{"sentence_id": "x"}' for _ in range(40))
    fake = NS(messages=FakeMessages([msg(long, o=3, stop="max_tokens") for _ in range(55)]))
    c = AnthropicSyncClient(cfg(), client=fake)
    c.complete([LLMRequest(f"g{i}", "s", "nie-json", 10) for i in range(55)])
    rep = c.usage.report(cfg(), c.mode, False)
    assert rep["truncated_count"] == 55 and rep["truncated_output_tokens"] == 165 and len(rep["truncated"]) == 50
    t = rep["truncated"][0]
    assert len(t["tail"]) == 300 and t["tail"] == long[-300:] and t["sentence_id_keys"] == 40 and t["sentences_in_chunk"] is None


def test_truncation_counted_in_parallel_and_batch_modes(capsys):
    fake = NS(messages=FakeMessages([msg("{", o=9, stop="max_tokens"), msg("{", o=9, stop="max_tokens")]))
    c = AnthropicSyncClient(cfg(sync_concurrency=2), client=fake)
    c.complete([_sent_rq("a", 3), _sent_rq("b", 1)])
    assert c.usage.truncated_count == 2 and c.usage.truncated_output_tokens == 18
    assert sorted(t["custom_id"] for t in c.usage.truncated) == ["a", "b"]
    tr = NS(custom_id="a", result=NS(type="succeeded", message=msg('{"id": "s0"', 7, 11, stop="max_tokens")))
    fb = FakeBatches(["ended"], [tr, entry("b", "{}")])
    bc = AnthropicBatchClient(cfg(), client=NS(messages=NS(batches=fb)), sleep=lambda s: None)
    bc.complete([_sent_rq("a", 4, 50), _sent_rq("b", 1, 50)])
    assert bc.usage.truncated_count == 1 and bc.usage.truncated_output_tokens == 11
    t = bc.usage.truncated[0]
    assert (t["custom_id"], t["model"], t["max_tokens"], t["sentences_in_chunk"], t["id_keys"]) == ("a", "m-1", 50, 4, 1)


def test_no_truncation_gives_zeroes():
    c = MockLLM()
    c.complete([LLMRequest("x", "s", json.dumps({"task": "sentences", "sentences": []}), 10)])
    rep = c.usage.report(cfg(), c.mode, True)
    assert (rep["truncated_count"], rep["truncated_output_tokens"], rep["truncated"]) == (0, 0, [])


# --- diagnostyka surowych odpowiedzi (raw-samples.json) ---------------------------------------------------------------
def test_raw_samples_capture_block_types_stop_reason_usage_and_cap():
    from eg_pipeline.llm import RAW_SAMPLES_MAX

    think = NS(content=[NS(type="thinking", thinking="hmm " * 10), NS(type="text", text='{"a":1}')],
               usage=NS(input_tokens=3, output_tokens=4, cache_read_input_tokens=0, cache_creation_input_tokens=0),
               model="m-1", stop_reason="end_turn")
    replies = [think] + [msg('{\n  "b": 2\n}', o=7) for _ in range(RAW_SAMPLES_MAX + 2)]
    c = AnthropicSyncClient(cfg(), client=NS(messages=FakeMessages(replies)))
    c.complete([LLMRequest(f"r{i}", "s", "u", 100) for i in range(RAW_SAMPLES_MAX + 3)])
    raw = c.usage.raw_samples
    assert len(raw) == RAW_SAMPLES_MAX
    assert raw[0]["content_types"] == ["thinking", "text"] and raw[0]["content"][0]["chars"] == 40
    assert raw[0]["content"][1]["text"] == '{"a":1}' and raw[0]["stop_reason"] == "end_turn"
    assert raw[0]["usage"]["output_tokens"] == 4 and raw[0]["chars_per_output_token"] == round(7 / 4, 3)
    assert raw[1]["text_newlines"] == 2 and raw[1]["stage"] == "enrich"
    json.dumps(raw)  # serializowalne do raw-samples.json


# --- myślenie (EG_LLM_THINKING / EG_LLM_EFFORT) ------------------------------------------------------------------------
from eg_pipeline.llm import settings_tag, thinking_params  # noqa: E402
from eg_pipeline.cache import ResponseCache  # noqa: E402


@pytest.mark.parametrize("model,mode,effort,expected", [
    ("claude-sonnet-5-5", "off", None, {"thinking": {"type": "between_tools"}}),
    ("claude-haiku-5-5", "off", None, {"thinking": {"type": "disabled"}}),
    ("claude-opus-5-5", "off", None, {}),  # nie da się wyłączyć: pole pomijane
    ("claude-opus-5-5", "off", "low", {"output_config": {"effort": "low"}}),
    ("claude-sonnet-5-5", "default", None, {}),
    ("claude-sonnet-5-5", "off", "medium", {"thinking": {"type": "between_tools"}, "output_config": {"effort": "medium"}}),
    ("claude-sonnet-5-5", "default", "max", {"output_config": {"effort": "max"}}),
])
def test_thinking_params_per_model(model, mode, effort, expected):
    assert thinking_params(LLMConfig(model=model, thinking=mode, effort=effort)) == expected


def test_thinking_params_rejects_bad_values_and_off_with_xhigh():
    with pytest.raises(LLMError, match="EG_LLM_THINKING"):
        thinking_params(LLMConfig(model="claude-sonnet-5-5", thinking="on"))
    with pytest.raises(LLMError, match="EG_LLM_EFFORT"):
        thinking_params(LLMConfig(model="claude-sonnet-5-5", effort="huge"))
    with pytest.raises(LLMError, match="high lub niższego"):
        thinking_params(LLMConfig(model="claude-haiku-5-5", thinking="off", effort="xhigh"))


def test_config_default_thinking_off_from_env(monkeypatch):
    monkeypatch.delenv("EG_LLM_THINKING", raising=False)
    monkeypatch.delenv("EG_LLM_EFFORT", raising=False)
    c = LLMConfig()
    assert c.thinking == "off" and c.effort is None
    monkeypatch.setenv("EG_LLM_THINKING", "Default")
    monkeypatch.setenv("EG_LLM_EFFORT", "LOW")
    c = LLMConfig()
    assert c.thinking == "default" and c.effort == "low"


def test_sync_and_batch_send_thinking_and_count_thinking_usage():
    m = msg('{"a":1}', o=50)
    m.content = [NS(type="thinking", thinking="", signature="x"), *m.content]
    m.usage.output_tokens_details = NS(thinking_tokens=30)
    fake = NS(messages=FakeMessages([m, msg("{}")]))
    c = AnthropicSyncClient(LLMConfig(model="claude-sonnet-5-5", token_budget=10_000_000, sync_concurrency=1), client=fake)
    a, _b = c.complete([LLMRequest("a", "s", "u", 9), LLMRequest("b", "s", "u", 9)])
    assert fake.messages.calls[0]["thinking"] == {"type": "between_tools"} and "output_config" not in fake.messages.calls[0]
    assert a.text == '{"a":1}' and a.thinking_tokens == 30 and a.thinking_blocks == 1
    rep = c.usage.report(c.cfg, "sync", False)
    assert (rep["thinking_tokens"], rep["thinking_blocks"], rep["responses_with_thinking"]) == (30, 1, 1)
    assert rep["thinking_settings"] == "thinking=between_tools;effort=-"
    # równolegle też wysyła parametr
    fake2 = NS(messages=FakeMessages([msg("{}"), msg("{}")]))
    c2 = AnthropicSyncClient(LLMConfig(model="claude-haiku-5-5", token_budget=10_000_000, sync_concurrency=4, effort="low"), client=fake2)
    c2.complete([LLMRequest("a", "s", "u", 9), LLMRequest("b", "s", "u", 9)])
    assert all(k["thinking"] == {"type": "disabled"} and k["output_config"] == {"effort": "low"} for k in fake2.messages.calls)
    # batch: w params
    fb = FakeBatches(["ended"], [entry("a", "{}")])
    b = AnthropicBatchClient(LLMConfig(model="claude-sonnet-5-5", token_budget=10_000_000), client=NS(messages=NS(batches=fb)),
                             sleep=lambda s: None)
    b.complete([LLMRequest("a", "S", "U", 5)])
    assert fb.created[0]["params"]["thinking"] == {"type": "between_tools"}


def test_cache_key_depends_on_thinking_settings(tmp_path):
    rq = LLMRequest("a", "S", "U", 5)
    off = settings_tag(LLMConfig(model="claude-sonnet-5-5", thinking="off"))
    dflt = settings_tag(LLMConfig(model="claude-sonnet-5-5", thinking="default"))
    low = settings_tag(LLMConfig(model="claude-sonnet-5-5", thinking="off", effort="low"))
    keys = {ResponseCache(tmp_path, "claude-sonnet-5-5", salt=f"v|{t}").key(rq) for t in (off, dflt, low)}
    assert len(keys) == 3
