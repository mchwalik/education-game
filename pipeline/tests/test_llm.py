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
    assert rep["input_tokens"] == 1_000_000 and rep["estimated_cost"].startswith("nieustalone")
    priced = cfg(price_input_per_mtok=2.0, price_output_per_mtok=10.0)
    # wejście: 1 000 000 + cache 3 (uproszczenie) — sprawdzamy rząd wielkości i zniżkę batch
    sync = c.usage.report(priced, "sync", False)["estimated_cost"]
    batch = c.usage.report(priced, "batch", False)["estimated_cost"]
    assert sync == pytest.approx(7.0, abs=0.01) and batch == pytest.approx(sync * 0.5, abs=0.01)
    assert "mock" in c.usage.report(priced, "mock", True)["estimated_cost"]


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
