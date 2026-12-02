"""Adapter Claude API (pakiet `anthropic`) — sync (Messages API) i wsadowy (Message Batches API).

Źródła (pobrane 02.12.2026 przez curl):
- Messages API:  https://platform.claude.com/docs/en/api/messages
- Batch API:     https://platform.claude.com/docs/en/build-with-claude/batch-processing
  (`client.messages.batches.create(requests=[Request(custom_id=..., params=MessageCreateParamsNonStreaming(...))])`,
   `client.messages.batches.retrieve(id)` -> `processing_status == "ended"`, `client.messages.batches.results(id)`
   -> wpisy z `custom_id` i `result.type` in {succeeded, errored, canceled, expired}; `custom_id` 1-64 znaków
   `^[a-zA-Z0-9_-]{1,64}$`; limit partii: 100 000 żądań albo 256 MB; wyniki dostępne 29 dni;
   zniżka 50% (FAQ „How does the Message Batches API affect pricing?”).)
- Pole `usage` odpowiedzi: `input_tokens`, `output_tokens` (+ pola cache) — z nich liczymy koszt.

Klucz: wyłącznie zmienna `ANTHROPIC_API_KEY` (czyta ją `anthropic.Anthropic()`); nigdy w kodzie ani logach.
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from .config import MOCK_MODEL_NAME, MODEL_PLACEHOLDER, LLMConfig

CUSTOM_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


class LLMError(RuntimeError):
    pass


class BudgetExceeded(LLMError):
    pass


@dataclass
class LLMRequest:
    custom_id: str
    system: str
    user: str
    max_tokens: int
    stage: str = "enrich"


@dataclass
class LLMResponse:
    custom_id: str
    text: str | None
    error: str | None = None
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0


@dataclass
class Usage:
    requests: int = 0
    failed: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    by_stage: dict[str, dict[str, int]] = field(default_factory=dict)

    def add(self, r: LLMResponse, stage: str) -> None:
        self.requests += 1
        if r.error:
            self.failed += 1
        self.input_tokens += r.input_tokens
        self.output_tokens += r.output_tokens
        self.cache_read_tokens += r.cache_read_tokens
        self.cache_write_tokens += r.cache_write_tokens
        s = self.by_stage.setdefault(stage, {"requests": 0, "input_tokens": 0, "output_tokens": 0})
        s["requests"] += 1
        s["input_tokens"] += r.input_tokens
        s["output_tokens"] += r.output_tokens

    @property
    def total(self) -> int:
        return self.input_tokens + self.output_tokens

    def report(self, cfg: LLMConfig, mode: str, is_mock: bool) -> dict:
        cost: Any = "nieustalone (ustaw EG_PRICE_INPUT_PER_MTOK i EG_PRICE_OUTPUT_PER_MTOK)"
        if is_mock:
            cost = "nie dotyczy (tryb mock, brak wywołań API)"
        elif cfg.price_input_per_mtok is not None and cfg.price_output_per_mtok is not None:
            # Uproszczenie: tokeny cache liczone po cenie wejścia (patrz README).
            raw = (
                (self.input_tokens + self.cache_read_tokens + self.cache_write_tokens) * cfg.price_input_per_mtok
                + self.output_tokens * cfg.price_output_per_mtok
            ) / 1e6
            cost = round(raw * ((1 - cfg.batch_discount) if mode == "batch" else 1.0), 4)
        return {
            "requests": self.requests,
            "failed": self.failed,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cache_read_tokens": self.cache_read_tokens,
            "cache_write_tokens": self.cache_write_tokens,
            "by_stage": self.by_stage,
            "mode": mode,
            "estimated_cost": cost,
            "cost_unit": "waluta cen z konfiguracji (EG_PRICE_*)",
        }


class LLMClient(Protocol):
    model_name: str
    model_version: str
    mode: str
    usage: Usage

    def complete(self, requests: list[LLMRequest]) -> list[LLMResponse]: ...


def _check_budget(usage: Usage, cfg: LLMConfig) -> None:
    if cfg.token_budget and usage.total >= cfg.token_budget:
        raise BudgetExceeded(f"przekroczony budżet tokenów: {usage.total} >= {cfg.token_budget}")


def _system_blocks(system: str) -> list[dict]:
    # blok systemowy z cache_control (jak w przykładzie Batch API w dokumentacji)
    return [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}]


def _text_of(message: Any) -> str:
    return "".join(b.text for b in message.content if getattr(b, "type", "") == "text")


def _usage_of(message: Any) -> dict:
    u = message.usage
    return {
        "input_tokens": getattr(u, "input_tokens", 0) or 0,
        "output_tokens": getattr(u, "output_tokens", 0) or 0,
        "cache_read_tokens": getattr(u, "cache_read_input_tokens", 0) or 0,
        "cache_write_tokens": getattr(u, "cache_creation_input_tokens", 0) or 0,
    }


class AnthropicSyncClient:
    mode = "sync"

    def __init__(self, cfg: LLMConfig, client: Any | None = None) -> None:
        if not cfg.model or cfg.model == MODEL_PLACEHOLDER:
            raise LLMError("Nie ustawiono EG_LLM_MODEL — wybór modelu zostaje do decyzji Marcina (patrz README).")
        if client is None:
            import anthropic

            client = anthropic.Anthropic()  # klucz z ANTHROPIC_API_KEY
        self._client = client
        self.cfg = cfg
        self.model_name = cfg.model
        self.model_version = ""  # uzupełniane z `message.model` po pierwszej odpowiedzi
        self.usage = Usage()

    def complete(self, requests: list[LLMRequest]) -> list[LLMResponse]:
        out = []
        for rq in requests:
            _check_budget(self.usage, self.cfg)
            try:
                msg = self._client.messages.create(
                    model=self.cfg.model,
                    max_tokens=rq.max_tokens,
                    system=_system_blocks(rq.system),
                    messages=[{"role": "user", "content": rq.user}],
                )
                self.model_version = getattr(msg, "model", "") or self.model_version
                text = _text_of(msg)
                err = "odpowiedź ucięta (max_tokens)" if getattr(msg, "stop_reason", "") == "max_tokens" else None
                r = LLMResponse(rq.custom_id, text, err, **_usage_of(msg))
            except Exception as e:  # noqa: BLE001 — błąd API nie zatrzymuje całego rozdziału od razu
                r = LLMResponse(rq.custom_id, None, f"{type(e).__name__}: {e}")
            self.usage.add(r, rq.stage)
            out.append(r)
        return out


class AnthropicBatchClient:
    mode = "batch"

    def __init__(
        self,
        cfg: LLMConfig,
        client: Any | None = None,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if not cfg.model or cfg.model == MODEL_PLACEHOLDER:
            raise LLMError("Nie ustawiono EG_LLM_MODEL — wybór modelu zostaje do decyzji Marcina (patrz README).")
        if client is None:
            import anthropic

            client = anthropic.Anthropic()
        self._client = client
        self.cfg = cfg
        self._sleep = sleep
        self.model_name = cfg.model
        self.model_version = ""
        self.usage = Usage()

    def complete(self, requests: list[LLMRequest]) -> list[LLMResponse]:
        if not requests:
            return []
        _check_budget(self.usage, self.cfg)
        for rq in requests:
            if not CUSTOM_ID_RE.match(rq.custom_id):
                raise LLMError(f"niepoprawny custom_id: {rq.custom_id!r}")
        stage_of = {rq.custom_id: rq.stage for rq in requests}
        batch = self._client.messages.batches.create(
            requests=[
                {
                    "custom_id": rq.custom_id,
                    "params": {
                        "model": self.cfg.model,
                        "max_tokens": rq.max_tokens,
                        "system": _system_blocks(rq.system),
                        "messages": [{"role": "user", "content": rq.user}],
                    },
                }
                for rq in requests
            ]
        )
        deadline = time.monotonic() + self.cfg.batch_timeout_seconds
        while True:
            batch = self._client.messages.batches.retrieve(batch.id)
            if batch.processing_status == "ended":
                break
            if time.monotonic() > deadline:
                raise LLMError(f"partia {batch.id} nie zakończyła się w {self.cfg.batch_timeout_seconds} s")
            self._sleep(self.cfg.batch_poll_seconds)
        got: dict[str, LLMResponse] = {}
        for entry in self._client.messages.batches.results(batch.id):
            res = entry.result
            if res.type == "succeeded":
                self.model_version = getattr(res.message, "model", "") or self.model_version
                err = "odpowiedź ucięta (max_tokens)" if getattr(res.message, "stop_reason", "") == "max_tokens" else None
                r = LLMResponse(entry.custom_id, _text_of(res.message), err, **_usage_of(res.message))
            else:
                detail = getattr(getattr(res, "error", None), "error", None)
                r = LLMResponse(entry.custom_id, None, f"{res.type}: {getattr(detail, 'message', '') or ''}".strip())
            got[entry.custom_id] = r
        out = []
        for rq in requests:
            r = got.get(rq.custom_id) or LLMResponse(rq.custom_id, None, "brak wyniku w partii")
            self.usage.add(r, stage_of[rq.custom_id])
            out.append(r)
        return out


class MockLLM:
    """Deterministyczna atrapa: zero sieci, zero tokenów. Odpowiada w tym samym formacie JSON co prawdziwy model,
    więc parsowanie i scalanie w `enrich` przechodzą dokładnie tę samą ścieżkę."""

    mode = "mock"
    model_name = MOCK_MODEL_NAME
    model_version = "0"

    def __init__(self) -> None:
        self.usage = Usage()

    def complete(self, requests: list[LLMRequest]) -> list[LLMResponse]:
        from .mock_data import mock_answer

        out = []
        for rq in requests:
            payload = json.loads(rq.user)
            r = LLMResponse(rq.custom_id, json.dumps(mock_answer(payload), ensure_ascii=False))
            self.usage.add(r, rq.stage)
            out.append(r)
        return out


def make_client(cfg: LLMConfig, mock: bool) -> LLMClient:
    if mock:
        return MockLLM()
    if cfg.mode == "batch":
        return AnthropicBatchClient(cfg)
    if cfg.mode == "sync":
        return AnthropicSyncClient(cfg)
    raise LLMError(f"nieznany EG_LLM_MODE: {cfg.mode!r} (sync|batch)")


_FENCE = re.compile(r"^\s*```(?:json)?\s*|\s*```\s*$")


def parse_json_text(text: str) -> Any:
    s = _FENCE.sub("", text.strip())
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        a, b = s.find("{"), s.rfind("}")
        if a >= 0 and b > a:
            return json.loads(s[a : b + 1])
        raise
