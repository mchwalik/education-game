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

import hashlib
import json
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from .config import MOCK_MODEL_NAME, MODEL_PLACEHOLDER, LLMConfig

CUSTOM_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_T_ORIGIN = time.perf_counter()  # punkt zero czasów w `Usage.timings` (start procesu)


def _notify(client: Any, rq: "LLMRequest", r: "LLMResponse") -> None:
    """Hak `client.on_response(rq, r)` (od 04.12.2026): wywoływany zaraz po KAŻDEJ odpowiedzi, zanim skończy się całe wywołanie
    `complete` — np. wyrównanie słów (align) liczy się w tle już w czasie oczekiwania na pozostałe odpowiedzi. Błąd haka
    nigdy nie psuje przebiegu (wynik i tak przechodzi zwykłą ścieżką)."""
    cb = getattr(client, "on_response", None)
    if cb is None:
        return
    try:
        cb(rq, r)
    except Exception as e:  # noqa: BLE001
        print(f"[llm] on_response {rq.custom_id}: {type(e).__name__}: {e}"[:200], file=sys.stderr, flush=True)


class LLMError(RuntimeError):
    pass


class StopWithPartial(LLMError):
    """Zatrzymanie w trakcie wywołania; `partial` = poprawne dotąd odpowiedzi (custom_id -> LLMResponse), by wywołujący mógł je zapisać."""

    def __init__(self, message: str, partial: dict | None = None) -> None:
        super().__init__(message)
        self.partial: dict[str, LLMResponse] = partial or {}


TRUNCATED_ERROR = "odpowiedź ucięta (max_tokens)"
TRUNCATED_LIST_MAX = 50  # ile uciętych odpowiedzi opisać szczegółowo w report.json (liczniki obejmują wszystkie)
TRUNCATED_TAIL_CHARS = 300
RAW_SAMPLES_MAX = 5  # ile surowych odpowiedzi API (tekst + bloki content + stop_reason + usage) zapisać do out/book/raw-samples.json
RAW_BLOCK_PREVIEW_CHARS = 2000  # bloki inne niż text (np. thinking) — tylko długość i początek treści


def _dump(obj: Any) -> Any:
    """Obiekt SDK (pydantic) → dict; inne obiekty → słownik publicznych atrybutów prostych typów."""
    if obj is None or isinstance(obj, (str, int, float, bool, list, dict)):
        return obj
    md = getattr(obj, "model_dump", None)
    if callable(md):
        try:
            return md()
        except Exception:  # noqa: BLE001
            pass
    return {k: v for k, v in vars(obj).items() if not k.startswith("_") and isinstance(v, (str, int, float, bool, type(None)))} \
        if hasattr(obj, "__dict__") else str(obj)


def raw_sample(custom_id: str, stage: str, message: Any) -> dict:
    """Diagnostyka jednej surowej odpowiedzi: typy i długości bloków `content`, pełny tekst bloków text, stop_reason, usage.
    Cel: sprawdzić, czy JSON jest zwarty i czy tokeny wyjścia nie idą na bloki niewidoczne po `_text_of` (np. thinking)."""
    blocks = []
    for b in getattr(message, "content", None) or []:
        typ = getattr(b, "type", "") or type(b).__name__
        if typ == "text":
            t = getattr(b, "text", "") or ""
            blocks.append({"type": typ, "chars": len(t), "text": t})
        else:
            body = getattr(b, "thinking", None) or getattr(b, "data", None) or getattr(b, "text", None) or ""
            body = body if isinstance(body, str) else json.dumps(_dump(body), ensure_ascii=False, default=str)
            blocks.append({"type": typ, "chars": len(body), "preview": body[:RAW_BLOCK_PREVIEW_CHARS]})
    text = _text_of(message)
    usage = _dump(getattr(message, "usage", None))
    out_tok = (usage or {}).get("output_tokens") if isinstance(usage, dict) else None
    return {
        "custom_id": custom_id,
        "stage": stage,
        "model": getattr(message, "model", ""),
        "stop_reason": getattr(message, "stop_reason", ""),
        "content_types": [b["type"] for b in blocks],
        "content": blocks,
        "usage": usage,
        "text_chars": len(text),
        "text_newlines": text.count("\n"),
        "chars_per_output_token": round(len(text) / out_tok, 3) if out_tok else None,
    }


def _is_truncated(r: "LLMResponse") -> bool:
    return bool(r.error) and "max_tokens" in r.error


def _chunk_size(rq: "LLMRequest") -> int | None:
    """Liczba zdań w porcji (zadanie zdań: `sentences`, gier: `candidates`); None, gdy treść żądania to nie taki JSON."""
    try:
        payload = json.loads(rq.user)
    except (ValueError, TypeError):
        return None
    if not isinstance(payload, dict):
        return None
    for key in ("sentences", "candidates", "entries"):
        if isinstance(payload.get(key), list):
            return len(payload[key])
    return None


def truncation_info(rq: "LLMRequest", r: "LLMResponse", model: str = "") -> dict:
    """Diagnostyka uciętej odpowiedzi: ile tokenów wyrzucono, jak duża była porcja i dokąd model doszedł (heurystyka: liczba
    wystąpień kluczy w surowym tekście — "id"/"words" dla zdań, "sentence_id" dla gier)."""
    text = r.text or ""
    return {
        "custom_id": rq.custom_id,
        "stage": rq.stage,
        "model": model,
        "max_tokens": rq.max_tokens,
        "output_tokens": r.output_tokens,
        "sentences_in_chunk": _chunk_size(rq),
        "text_chars": len(text),
        "words_keys": len(re.findall(r'"words"\s*:', text)),
        "sentence_id_keys": len(re.findall(r'"sentence_id"\s*:', text)),
        "id_keys": len(re.findall(r'"id"\s*:', text)),
        "tail": text[-TRUNCATED_TAIL_CHARS:],
    }


def _keep_partial(r: "LLMResponse") -> bool:
    """Do `partial` trafiają odpowiedzi poprawne ORAZ ucięte na max_tokens — te drugie po to, by wywołujący zapamiętał fakt ucięcia
    (wznowienie dzieli takie żądanie od razu, zamiast płacić drugi raz za tę samą uciętą odpowiedź)."""
    return not r.error or "max_tokens" in r.error


class BudgetExceeded(StopWithPartial):
    """Twarde zatrzymanie: następne wywołanie mogłoby przekroczyć budżet tokenów. Nic nie zostało wysłane po tym punkcie."""

    def __init__(self, message: str, *, used: int, estimate: int, budget: int, requests: int = 1,
                 custom_id: str | None = None, partial: dict | None = None) -> None:
        super().__init__(message, partial)
        self.used, self.estimate, self.budget, self.requests, self.custom_id = used, estimate, budget, requests, custom_id

    def report(self) -> dict:
        return {
            "budget_tokens": self.budget, "used_tokens": self.used, "call_estimate_tokens": self.estimate,
            "call_requests": self.requests, "first_request": self.custom_id,
            "hint": "Wznów przebieg: gotowe odpowiedzi są w cache (nie zapłacisz drugi raz). Podnieś EG_TOKEN_BUDGET albo zmniejsz "
                    "EG_CHAPTERS_PER_WAVE / EG_LLM_MAX_TOKENS.",
        }


class ResumableStop(StopWithPartial):
    """Przebieg przerwany tak, że można go wznowić (cache + stan w API): limit czasu przebiegu albo anulowana partia."""


class BatchTimeout(ResumableStop):
    pass


class DeadlineReached(ResumableStop):
    pass


# Dolna granica długości tokenu: token ma co najmniej 1 bajt UTF-8, więc liczba bajtów tekstu jest GÓRNYM ograniczeniem liczby
# tokenów wejścia (bez zgadywania współczynnika). Jest pesymistyczna (rzeczywiście kilka razy mniej) — to celowo: budżet ma być
# twardym bezpiecznikiem. Rzeczywiste zużycie raport pokazuje obok szacunku.
BYTES_PER_TOKEN_LOWER_BOUND = 1


def estimate_request_tokens(rq: "LLMRequest") -> int:
    """Górna granica tokenów jednego żądania: wejście (bajty system+user) + wyjście (max_tokens)."""
    return (len(rq.system.encode("utf-8")) + len(rq.user.encode("utf-8"))) // BYTES_PER_TOKEN_LOWER_BOUND + rq.max_tokens


def request_key(model: str, rq: "LLMRequest", salt: str = "") -> str:
    h = hashlib.sha256()
    for part in (model, salt, rq.system, rq.user, str(rq.max_tokens)):
        h.update(part.encode("utf-8"))
        h.update(b"\x00")
    return h.hexdigest()


THINKING_MODES = ("off", "default")
EFFORT_LEVELS = ("low", "medium", "high", "xhigh", "max")
# Jedna implementacja wyłączania myślenia (scalone feat/variant-a i feat/prompt-v3). Wartości z dokumentacji „Building with
# extended thinking” (https://platform.claude.com/docs/en/build-with-claude/thinking, pobrane 03.12.2026 curl-em):
# Sonnet 5.5 odrzuca {"type": "disabled"} (400) — jego najniższe ustawienie to {"type": "between_tools"} (bez narzędzi odpowiedź
# zawiera tylko tekst); Haiku 5.5, Sonnet 5, Opus 5 i starsze przyjmują {"type": "disabled"} przy effort high lub niższym;
# Opus 5.5 / Fable / Mythos odrzucają "disabled" („Thinking can't be turned off on these models”) — pole pomijane,
# ograniczać można tylko przez EG_LLM_EFFORT.
THINKING_OFF = {
    "claude-sonnet-5-5": {"type": "between_tools"},
    "claude-haiku-5-5": {"type": "disabled"},
    "claude-sonnet-5": {"type": "disabled"},
    "claude-opus-5": {"type": "disabled"},
    "claude-opus-5-5": None,
}
_THINKING_ALWAYS_ON = ("claude-opus-5-5", "claude-fable-", "claude-mythos-")


def thinking_param(model: str, setting: str) -> dict | None:
    """Pole `thinking` żądania albo None (bez pola). `default` -> None; `off` -> najniższe ustawienie modelu
    (Opus 5.5 / Fable / Mythos -> None, bo nie da się wyłączyć; model spoza tabeli -> {"type": "disabled"})."""
    if setting != "off":
        return None
    m = (model or "").lower()
    if m.startswith(_THINKING_ALWAYS_ON):
        return None
    for prefix in sorted(THINKING_OFF, key=len, reverse=True):  # najdłuższy prefiks: claude-sonnet-5-5 przed claude-sonnet-5
        if m == prefix or m.startswith(prefix + "-"):
            v = THINKING_OFF[prefix]
            return dict(v) if v else None
    return {"type": "disabled"}


def thinking_params(cfg: LLMConfig) -> dict:
    """Dodatkowe parametry Messages API / Batch API (`params`) sterujące myśleniem: `thinking` i `output_config.effort`.
    Źródło: https://platform.claude.com/docs/en/build-with-claude/thinking (tabela „Model | No thinking field | … | disabled”)
    oraz https://platform.claude.com/docs/en/build-with-claude/effort. „off” i „between_tools”/„disabled” działają tylko
    przy effort high lub niższym — xhigh/max z off to błąd konfiguracji (API zwróciłoby 400 dla każdego żądania)."""
    mode = (getattr(cfg, "thinking", None) or "off").lower()
    effort = getattr(cfg, "effort", None) or None
    if mode not in THINKING_MODES:
        raise LLMError(f"nieznane EG_LLM_THINKING: {mode!r} (off|default)")
    if effort is not None and effort not in EFFORT_LEVELS:
        raise LLMError(f"nieznane EG_LLM_EFFORT: {effort!r} ({'|'.join(EFFORT_LEVELS)})")
    out: dict = {}
    t = thinking_param(cfg.model, mode)
    if t is not None:
        if effort in ("xhigh", "max"):
            raise LLMError(f"EG_LLM_THINKING=off wymaga EG_LLM_EFFORT high lub niższego (jest {effort}) — API zwróciłoby 400")
        out["thinking"] = t
    if effort:
        out["output_config"] = {"effort": effort}
    return out


def settings_tag(cfg: LLMConfig) -> str:
    """Krótki opis ustawień wpływających na odpowiedź (do klucza cache i raportu), np. 'thinking=between_tools;effort=-'."""
    p = thinking_params(cfg)
    th = p.get("thinking", {}).get("type", "default")
    ef = p.get("output_config", {}).get("effort", "-")
    return f"thinking={th};effort={ef}"


def require_budget(cfg: LLMConfig) -> int:
    """Prawdziwy przebieg wymaga jawnego limitu (jak EG_LLM_MODEL): bez niego odmawiamy startu."""
    if not cfg.token_budget or cfg.token_budget <= 0:
        raise LLMError(
            "Nie ustawiono EG_TOKEN_BUDGET — prawdziwy przebieg wymaga twardego limitu tokenów (wejście+wyjście) na przebieg. "
            "Ustaw konserwatywną wartość (zmienna Actions EG_TOKEN_BUDGET); wartość wybiera Marcin."
        )
    return cfg.token_budget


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
    thinking_tokens: int = 0  # usage.output_tokens_details.thinking_tokens (część output_tokens), jeśli API to podaje
    thinking_blocks: int = 0  # liczba bloków content typu thinking/redacted_thinking w odpowiedzi


@dataclass
class Usage:
    requests: int = 0
    failed: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    by_stage: dict[str, dict[str, int]] = field(default_factory=dict)
    thinking_tokens: int = 0
    thinking_blocks: int = 0
    responses_with_thinking: int = 0
    settings: str = ""  # settings_tag(cfg) — jak skonfigurowano myślenie/effort (ustawia klient)
    truncated_count: int = 0
    truncated_output_tokens: int = 0  # tokeny wyjścia uciętych odpowiedzi — zapłacone i wyrzucone (żądanie idzie do podziału)
    truncated: list[dict] = field(default_factory=list)  # szczegóły pierwszych TRUNCATED_LIST_MAX ucięć
    raw_samples: list[dict] = field(default_factory=list)  # pierwsze RAW_SAMPLES_MAX surowe odpowiedzi (diagnostyka)
    # od 04.12.2026 (text-speedup): czas każdego żądania (zegar ścienny wysłanie -> odpowiedź), do pomiaru ścieżki krytycznej
    timings: list[dict] = field(default_factory=list)
    _raw_lock: threading.Lock = field(default_factory=threading.Lock, repr=False, compare=False)

    def note_raw(self, custom_id: str, stage: str, message: Any) -> None:
        with self._raw_lock:
            if len(self.raw_samples) >= RAW_SAMPLES_MAX:
                return
            try:
                self.raw_samples.append(raw_sample(custom_id, stage, message))
            except Exception as e:  # noqa: BLE001 — diagnostyka nigdy nie psuje przebiegu
                self.raw_samples.append({"custom_id": custom_id, "stage": stage, "error": f"{type(e).__name__}: {e}"[:300]})

    def note_timing(self, rq: "LLMRequest", r: "LLMResponse", t0: float, t1: float) -> None:
        """Czas jednego żądania (perf_counter początku i końca). Log w jednej linii + wpis do raportu (`llm.timings`)."""
        rec = {"custom_id": rq.custom_id, "stage": rq.stage, "s": round(t1 - t0, 2), "t0": round(t0 - _T_ORIGIN, 2),
               "t1": round(t1 - _T_ORIGIN, 2), "out": r.output_tokens, "in": r.input_tokens, "error": bool(r.error)}
        with self._raw_lock:
            self.timings.append(rec)
        err = "" if not r.error else (", limit max_tokens" if _is_truncated(r) else f", błąd: {str(r.error)[:80]}")
        print(f"[llm] {rq.custom_id} {rq.stage}: {rec['s']} s, out {r.output_tokens} tok{err}", file=sys.stderr, flush=True)

    def add(self, r: LLMResponse, stage: str, rq: LLMRequest | None = None, model: str = "") -> None:
        self.requests += 1
        if r.error:
            self.failed += 1
        if _is_truncated(r):
            self.note_truncated(r, rq, stage, model)
        self.input_tokens += r.input_tokens
        self.output_tokens += r.output_tokens
        self.cache_read_tokens += r.cache_read_tokens
        self.cache_write_tokens += r.cache_write_tokens
        self.thinking_tokens += r.thinking_tokens
        self.thinking_blocks += r.thinking_blocks
        if r.thinking_blocks or r.thinking_tokens:
            self.responses_with_thinking += 1
        s = self.by_stage.setdefault(stage, {"requests": 0, "input_tokens": 0, "output_tokens": 0})
        s["requests"] += 1
        s["input_tokens"] += r.input_tokens
        s["output_tokens"] += r.output_tokens

    def note_truncated(self, r: LLMResponse, rq: LLMRequest | None, stage: str, model: str = "") -> None:
        self.truncated_count += 1
        self.truncated_output_tokens += r.output_tokens
        info = truncation_info(rq or LLMRequest(r.custom_id, "", "", 0, stage), r, model)
        if len(self.truncated) < TRUNCATED_LIST_MAX:
            self.truncated.append(info)
        print(f"[llm] ucięta odpowiedź (max_tokens): {info['custom_id']} model={model or '?'} max_tokens={info['max_tokens']} "
              f"output_tokens={info['output_tokens']} zdań_w_porcji={info['sentences_in_chunk']} "
              f'"words"={info["words_keys"]} "sentence_id"={info["sentence_id_keys"]} "id"={info["id_keys"]} '
              f"znaków={info['text_chars']}", file=sys.stderr)

    @property
    def total(self) -> int:
        return self.input_tokens + self.output_tokens

    def cost(self, cfg: LLMConfig, mode: str, is_mock: bool) -> tuple[float | None, str]:
        """(koszt albo None, opis). Ceny WYŁĄCZNIE ze zmiennych EG_PRICE_* — żadnych stawek wpisanych w kod. Każda kategoria tokenów,
        która w przebiegu wystąpiła, musi mieć swoją cenę; brak którejkolwiek = koszt nieliczony (raport pokazuje same tokeny)."""
        if is_mock:
            return None, "nie dotyczy (tryb mock, brak wywołań API)"
        parts = [  # (tokeny, cena, zmienna)
            (self.input_tokens, cfg.price_input_per_mtok, "EG_PRICE_INPUT_PER_MTOK"),
            (self.output_tokens, cfg.price_output_per_mtok, "EG_PRICE_OUTPUT_PER_MTOK"),
            (self.cache_read_tokens, cfg.price_cache_read_per_mtok, "EG_PRICE_CACHE_READ_PER_MTOK"),
            (self.cache_write_tokens, cfg.price_cache_write_per_mtok, "EG_PRICE_CACHE_WRITE_PER_MTOK"),
        ]
        required = parts[:2] + [p for p in parts[2:] if p[0] > 0]
        missing = [var for _n, price, var in required if price is None]
        if missing:
            return None, "nieustalone — brak cen w zmiennych środowiskowych: " + ", ".join(missing) + "; raport pokazuje same tokeny"
        raw = sum(n * price for n, price, _v in required) / 1e6
        disc = (1 - cfg.batch_discount) if mode == "batch" else 1.0
        note = "ceny z EG_PRICE_*" + (f"; zniżka batch {cfg.batch_discount:g} (EG_BATCH_DISCOUNT)" if mode == "batch" else "")
        return round(raw * disc, 4), note

    def report(self, cfg: LLMConfig, mode: str, is_mock: bool) -> dict:
        cost, note = self.cost(cfg, mode, is_mock)
        rep = {
            "requests": self.requests,
            "failed": self.failed,
            "input_tokens": self.input_tokens,
            "output_tokens": self.output_tokens,
            "cache_read_tokens": self.cache_read_tokens,
            "cache_write_tokens": self.cache_write_tokens,
            "total_tokens": self.total + self.cache_read_tokens + self.cache_write_tokens,
            "by_stage": self.by_stage,
            "thinking_settings": self.settings,
            "thinking_tokens": self.thinking_tokens,
            "thinking_blocks": self.thinking_blocks,
            "responses_with_thinking": self.responses_with_thinking,
            "truncated_count": self.truncated_count,
            "truncated_output_tokens": self.truncated_output_tokens,
            "truncated": self.truncated,
            "mode": mode,
            "thinking": {"setting": cfg.thinking_effective, "param": None if is_mock else thinking_param(cfg.model, cfg.thinking_effective)},
            "estimated_cost": cost,
            "cost_note": note,
        }
        if self.timings:
            secs = sorted(x["s"] for x in self.timings)
            rep["request_seconds"] = {"count": len(secs), "min": secs[0], "median": secs[len(secs) // 2], "max": secs[-1]}
            rep["timings"] = sorted(self.timings, key=lambda x: x["t0"])
        if cost is not None:
            rep["cost_unit"] = "waluta cen z konfiguracji (EG_PRICE_*)"
        return rep


class LLMClient(Protocol):
    model_name: str
    model_version: str
    mode: str
    usage: Usage

    def complete(self, requests: list[LLMRequest]) -> list[LLMResponse]: ...


def _check_budget(usage: Usage, cfg: LLMConfig, requests: list[LLMRequest], partial: dict | None = None) -> None:
    """Przed KAŻDYM wywołaniem (sync: żądaniem; batch: całą partią): zużycie + górny szacunek wywołania musi mieścić się w budżecie."""
    budget = require_budget(cfg)
    estimate = sum(estimate_request_tokens(rq) for rq in requests)
    if usage.total + estimate > budget:
        raise BudgetExceeded(
            f"budżet tokenów: zużyto {usage.total}, szacunek wywołania ({len(requests)} żądań) {estimate}, limit {budget} — stop",
            used=usage.total, estimate=estimate, budget=budget, requests=len(requests),
            custom_id=requests[0].custom_id if requests else None, partial=partial,
        )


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
        "thinking_tokens": getattr(getattr(u, "output_tokens_details", None), "thinking_tokens", 0) or 0,
        "thinking_blocks": sum(1 for b in (getattr(message, "content", None) or [])
                               if getattr(b, "type", "") in ("thinking", "redacted_thinking")),
    }


class AnthropicSyncClient:
    mode = "sync"

    def __init__(self, cfg: LLMConfig, client: Any | None = None) -> None:
        if not cfg.model or cfg.model == MODEL_PLACEHOLDER:
            raise LLMError("Nie ustawiono EG_LLM_MODEL — wybór modelu zostaje do decyzji Marcina (patrz README).")
        require_budget(cfg)
        if client is None:
            import anthropic

            client = anthropic.Anthropic()  # klucz z ANTHROPIC_API_KEY
        self._client = client
        self.cfg = cfg
        self.model_name = cfg.model
        self.model_version = ""  # uzupełniane z `message.model` po pierwszej odpowiedzi
        self._extra = thinking_params(cfg)  # thinking / output_config (EG_LLM_THINKING, EG_LLM_EFFORT)
        self.settings_tag = settings_tag(cfg)
        self.usage = Usage(settings=self.settings_tag)
        self.deadline: float | None = None  # time.monotonic() końca przebiegu (ustawia pipeline)
        # od 04.12.2026: blokada i rezerwa budżetu wspólne dla klienta — dwa wywołania `complete` mogą iść naraz z różnych wątków
        # (szybkie okno tekstu od miejsca czytelnika równolegle z resztą batcha)
        self._lock = threading.Lock()
        self._reserved = [0]
        self.on_response: Callable[[LLMRequest, LLMResponse], None] | None = None

    RETRY_ERRORS = ("RateLimitError", "OverloadedError", "InternalServerError", "APIConnectionError", "APITimeoutError")

    def _call(self, rq: LLMRequest) -> LLMResponse:
        """Jedno żądanie; chwilowe błędy API (limit zapytań, przeciążenie, sieć) ponawiane z rosnącą przerwą."""
        for attempt in range(5):
            r = self._call_once(rq)
            if r.error and any(k in r.error for k in self.RETRY_ERRORS) and attempt < 4:
                time.sleep(min(60, 5 * 2 ** attempt))
                continue
            return r
        return r

    def _call_once(self, rq: LLMRequest) -> LLMResponse:
        try:
            msg = self._client.messages.create(
                model=self.cfg.model,
                max_tokens=rq.max_tokens,
                system=_system_blocks(rq.system),
                messages=[{"role": "user", "content": rq.user}],
                **self._extra,
            )
            self.model_version = getattr(msg, "model", "") or self.model_version
            self.usage.note_raw(rq.custom_id, rq.stage, msg)
            text = _text_of(msg)
            err = TRUNCATED_ERROR if getattr(msg, "stop_reason", "") == "max_tokens" else None
            return LLMResponse(rq.custom_id, text, err, **_usage_of(msg))
        except Exception as e:  # noqa: BLE001 — błąd API nie zatrzymuje całego rozdziału od razu
            return LLMResponse(rq.custom_id, None, f"{type(e).__name__}: {e}")

    def complete(self, requests: list[LLMRequest]) -> list[LLMResponse]:
        n = max(1, int(getattr(self.cfg, "sync_concurrency", 1) or 1))
        if n > 1 and len(requests) > 1:
            return self._complete_parallel(requests, n)
        return self._complete_serial(requests)

    def _complete_parallel(self, requests: list[LLMRequest], n: int) -> list[LLMResponse]:
        """Do `n` żądań naraz. Budżet: przed wysłaniem rezerwujemy górny szacunek żądania (zużycie + rezerwy <= budżet),
        więc równoległość nie pozwala go przekroczyć. Limit czasu / budżet: nowych żądań nie wysyłamy, czekamy na
        wysłane i zgłaszamy przerwanie z kompletem gotowych odpowiedzi (partial)."""
        budget = require_budget(self.cfg)
        lock = self._lock
        reserved = self._reserved
        stop: list[Exception] = []
        results: dict[int, LLMResponse] = {}

        def one(i: int, rq: LLMRequest) -> None:
            est = estimate_request_tokens(rq)
            with lock:
                if stop:
                    return
                if self.deadline is not None and time.monotonic() > self.deadline:
                    stop.append(DeadlineReached("limit czasu przebiegu — przerwano przed kolejnym żądaniem (wznów przebieg)"))
                    return
                if self.usage.total + reserved[0] + est > budget:
                    stop.append(BudgetExceeded(
                        f"budżet tokenów: zużyto {self.usage.total} (+ w toku {reserved[0]}), szacunek żądania {est}, limit {budget} — stop",
                        used=self.usage.total, estimate=est, budget=budget, requests=1, custom_id=rq.custom_id))
                    return
                reserved[0] += est
            t0 = time.perf_counter()
            r = self._call(rq)
            t1 = time.perf_counter()
            with lock:
                reserved[0] -= est
                self.usage.add(r, rq.stage, rq, self.model_version or self.cfg.model)
                results[i] = r
            self.usage.note_timing(rq, r, t0, t1)
            _notify(self, rq, r)

        with ThreadPoolExecutor(max_workers=n) as ex:
            list(ex.map(lambda p: one(*p), enumerate(requests)))
        out = [results[i] for i in sorted(results)]
        if stop:
            err = stop[0]
            err.partial = {r.custom_id: r for r in out if _keep_partial(r)}  # type: ignore[attr-defined]
            raise err
        return out

    def _complete_serial(self, requests: list[LLMRequest]) -> list[LLMResponse]:
        out: list[LLMResponse] = []
        for rq in requests:
            partial = {r.custom_id: r for r in out if _keep_partial(r)}
            if self.deadline is not None and time.monotonic() > self.deadline:
                raise DeadlineReached("limit czasu przebiegu — przerwano przed kolejnym żądaniem (wznów przebieg)", partial)
            _check_budget(self.usage, self.cfg, [rq], partial)
            t0 = time.perf_counter()
            try:
                msg = self._client.messages.create(
                    model=self.cfg.model,
                    max_tokens=rq.max_tokens,
                    system=_system_blocks(rq.system),
                    messages=[{"role": "user", "content": rq.user}],
                    **self._extra,
                )
                self.model_version = getattr(msg, "model", "") or self.model_version
                self.usage.note_raw(rq.custom_id, rq.stage, msg)
                text = _text_of(msg)
                err = TRUNCATED_ERROR if getattr(msg, "stop_reason", "") == "max_tokens" else None
                r = LLMResponse(rq.custom_id, text, err, **_usage_of(msg))
            except Exception as e:  # noqa: BLE001 — błąd API nie zatrzymuje całego rozdziału od razu
                r = LLMResponse(rq.custom_id, None, f"{type(e).__name__}: {e}")
            t1 = time.perf_counter()
            with self._lock:
                self.usage.add(r, rq.stage, rq, self.model_version or self.cfg.model)
            self.usage.note_timing(rq, r, t0, t1)
            out.append(r)
            _notify(self, rq, r)
        return out


class AnthropicBatchClient:
    mode = "batch"

    def __init__(
        self,
        cfg: LLMConfig,
        client: Any | None = None,
        sleep: Callable[[float], None] = time.sleep,
        state_dir: Path | None = None,
    ) -> None:
        if not cfg.model or cfg.model == MODEL_PLACEHOLDER:
            raise LLMError("Nie ustawiono EG_LLM_MODEL — wybór modelu zostaje do decyzji Marcina (patrz README).")
        require_budget(cfg)
        if client is None:
            import anthropic

            client = anthropic.Anthropic()
        self._client = client
        self.cfg = cfg
        self._sleep = sleep
        self.state_dir = Path(state_dir) if state_dir else None
        self.model_name = cfg.model
        self.model_version = ""
        self._extra = thinking_params(cfg)
        self.settings_tag = settings_tag(cfg)
        self.usage = Usage(settings=self.settings_tag)
        self.deadline: float | None = None  # time.monotonic() końca przebiegu (ustawia pipeline)
        self.cancel_grace_seconds = 300  # ile czekamy na zakończenie anulowanej partii (żeby odebrać to, co już policzono)

    # --- stan partii w toku: ponowny przebieg DOŁĄCZA do niej zamiast tworzyć (i płacić za) drugą ---------------------------
    def _state_file(self, requests: list[LLMRequest]) -> Path | None:
        if not self.state_dir:
            return None
        wave = hashlib.sha256("\n".join(sorted(request_key(self.cfg.model, rq, self.settings_tag) for rq in requests)).encode()).hexdigest()
        return self.state_dir / f"batch-{wave[:32]}.json"

    def _reattach(self, path: Path | None) -> Any | None:
        if not path or not path.exists():
            return None
        try:
            bid = json.loads(path.read_text(encoding="utf-8"))["batch_id"]
            batch = self._client.messages.batches.retrieve(bid)
        except Exception:  # noqa: BLE001 — nieczytelny stan / partia nie istnieje: utwórz nową
            return None
        return batch if getattr(batch, "processing_status", "") in ("in_progress", "ended") else None

    def _collect(self, batch_id: str, requests: list[LLMRequest]) -> dict[str, LLMResponse]:
        got: dict[str, LLMResponse] = {}
        for entry in self._client.messages.batches.results(batch_id):
            res = entry.result
            if res.type == "succeeded":
                self.model_version = getattr(res.message, "model", "") or self.model_version
                stage = next((rq.stage for rq in requests if rq.custom_id == entry.custom_id), "")
                self.usage.note_raw(entry.custom_id, stage, res.message)
                err = TRUNCATED_ERROR if getattr(res.message, "stop_reason", "") == "max_tokens" else None
                r = LLMResponse(entry.custom_id, _text_of(res.message), err, **_usage_of(res.message))
            else:
                detail = getattr(getattr(res, "error", None), "error", None)
                r = LLMResponse(entry.custom_id, None, f"{res.type}: {getattr(detail, 'message', '') or ''}".strip())
            got[entry.custom_id] = r
        return got

    def _account(self, requests: list[LLMRequest], got: dict[str, LLMResponse]) -> list[LLMResponse]:
        out = []
        for rq in requests:
            r = got.get(rq.custom_id) or LLMResponse(rq.custom_id, None, "brak wyniku w partii")
            self.usage.add(r, rq.stage, rq, self.model_version or self.cfg.model)
            out.append(r)
        return out

    def _cancel(self, batch_id: str, requests: list[LLMRequest]) -> dict[str, LLMResponse]:
        """Anuluje partię (inaczej liczyłaby się dalej i była rozliczana) i odbiera wyniki, które zdążyły się policzyć."""
        try:
            self._client.messages.batches.cancel(batch_id)
        except Exception:  # noqa: BLE001
            return {}
        waited = 0.0
        while waited <= self.cancel_grace_seconds:
            if self._client.messages.batches.retrieve(batch_id).processing_status == "ended":
                return {k: v for k, v in self._collect(batch_id, requests).items()}
            self._sleep(self.cfg.batch_poll_seconds)
            waited += max(self.cfg.batch_poll_seconds, 1)
        return {}

    def complete(self, requests: list[LLMRequest]) -> list[LLMResponse]:
        if not requests:
            return []
        for rq in requests:
            if not CUSTOM_ID_RE.match(rq.custom_id):
                raise LLMError(f"niepoprawny custom_id: {rq.custom_id!r}")
        state_path = self._state_file(requests)
        batch = self._reattach(state_path)
        if batch is None:
            if self.deadline is not None and time.monotonic() > self.deadline:
                raise DeadlineReached("limit czasu przebiegu — partia nie została wysłana (wznów przebieg)")
            _check_budget(self.usage, self.cfg, requests)
            batch = self._client.messages.batches.create(
                requests=[
                    {
                        "custom_id": rq.custom_id,
                        "params": {
                            "model": self.cfg.model,
                            "max_tokens": rq.max_tokens,
                            "system": _system_blocks(rq.system),
                            "messages": [{"role": "user", "content": rq.user}],
                            **self._extra,
                        },
                    }
                    for rq in requests
                ]
            )
            if state_path:
                state_path.parent.mkdir(parents=True, exist_ok=True)
                state_path.write_text(json.dumps({"batch_id": batch.id}), encoding="utf-8")
        limit = time.monotonic() + self.cfg.batch_timeout_seconds
        by = "limit czasu partii"
        if self.deadline is not None and self.deadline < limit:
            limit, by = self.deadline, "limit czasu przebiegu"
        while True:
            batch = self._client.messages.batches.retrieve(batch.id)
            if batch.processing_status == "ended":
                break
            if time.monotonic() > limit:
                got = self._cancel(batch.id, requests)
                partial = {k: v for k, v in got.items() if _keep_partial(v)}
                self._account(requests, got)  # rozliczone zużycie tego, co zdążyło się policzyć
                if state_path and got:
                    state_path.unlink(missing_ok=True)
                cls = DeadlineReached if by == "limit czasu przebiegu" else BatchTimeout
                raise cls(f"partia {batch.id} nie zakończyła się w limicie ({by}) — anulowano; odebrano {len(partial)}/{len(requests)} odpowiedzi", partial)
            self._sleep(self.cfg.batch_poll_seconds)
        got = self._collect(batch.id, requests)
        if state_path:
            state_path.unlink(missing_ok=True)
        return self._account(requests, got)


class MockLLM:
    """Deterministyczna atrapa: zero sieci, zero tokenów. Odpowiada w tym samym formacie JSON co prawdziwy model,
    więc parsowanie i scalanie w `enrich` przechodzą dokładnie tę samą ścieżkę."""

    mode = "mock"
    model_name = MOCK_MODEL_NAME
    model_version = "0"
    settings_tag = ""  # atrapa nie myśli; pusty tag = klucz cache jak dawniej

    def __init__(self) -> None:
        self.usage = Usage()
        self._lock = threading.Lock()
        self.on_response: Callable[[LLMRequest, LLMResponse], None] | None = None

    def complete(self, requests: list[LLMRequest]) -> list[LLMResponse]:
        from .mock_data import mock_answer

        out = []
        for rq in requests:
            payload = json.loads(rq.user)
            r = LLMResponse(rq.custom_id, json.dumps(mock_answer(payload), ensure_ascii=False))
            with self._lock:  # atrapa też bywa wołana z dwóch wątków (szybkie okno + reszta batcha)
                self.usage.add(r, rq.stage, rq, self.model_name)
            out.append(r)
            _notify(self, rq, r)
        return out


def make_client(cfg: LLMConfig, mock: bool, state_dir: Path | None = None) -> LLMClient:
    if mock:
        return MockLLM()
    if cfg.mode == "batch":
        return AnthropicBatchClient(cfg, state_dir=state_dir)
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
