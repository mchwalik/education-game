"""Konfiguracja pipeline'u w jednym miejscu (zmienne środowiskowe).

Żadnego sekretu nie ma w kodzie: ANTHROPIC_API_KEY czyta bezpośrednio pakiet `anthropic`,
PIPELINE_TOKEN, API_BASE_URL oraz (opcjonalnie) CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET czyta etap `upload`.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field

# Placeholder: wybór modelu zostaje do decyzji Marcina (patrz README). Prawdziwy przebieg
# (bez --mock) odmawia startu, dopóki EG_LLM_MODEL nie zostanie ustawione na nazwę modelu.
MODEL_PLACEHOLDER = "DO-USTALENIA-PRZEZ-MARCINA"
MOCK_MODEL_NAME = "mock-llm"


def _int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    return int(raw) if raw not in (None, "") else default


def _float_or_none(name: str) -> float | None:
    raw = os.environ.get(name)
    return float(raw) if raw not in (None, "") else None


@dataclass
class LLMConfig:
    model: str = field(default_factory=lambda: os.environ.get("EG_LLM_MODEL", MODEL_PLACEHOLDER))
    # sync = Messages API (po jednym żądaniu); batch = Message Batches API (asynchronicznie).
    mode: str = field(default_factory=lambda: os.environ.get("EG_LLM_MODE", "sync"))
    max_tokens: int = field(default_factory=lambda: _int("EG_LLM_MAX_TOKENS", 8000))
    sentences_per_request: int = field(default_factory=lambda: _int("EG_SENTENCES_PER_REQUEST", 12))
    # sync: ile żądań naraz (wątki). Kolejne porcje rozdziału nie zależą od siebie, więc równoległość skraca rozdział
    # z kilku minut do czasu najdłuższej odpowiedzi. 1 = po kolei jak dawniej.
    sync_concurrency: int = field(default_factory=lambda: _int("EG_SYNC_CONCURRENCY", 8))
    batch_poll_seconds: int = field(default_factory=lambda: _int("EG_BATCH_POLL_SECONDS", 30))
    batch_timeout_seconds: int = field(default_factory=lambda: _int("EG_BATCH_TIMEOUT_SECONDS", 3600 * 2))
    # Budżet: twardy limit tokenów wejścia+wyjścia na przebieg. WYMAGANY w prawdziwym przebiegu (brak = odmowa startu,
    # patrz `llm.require_budget`); w trybie --mock nie jest potrzebny. Wartość wybiera Marcin — w kodzie nie ma domyślnej.
    token_budget: int | None = field(default_factory=lambda: _int("EG_TOKEN_BUDGET", 0) or None)
    # Fala = tyle rozdziałów naraz w jednym wywołaniu modelu. Domyślnie: batch -> wszystkie wybrane rozdziały w jednej partii,
    # sync -> 1 (rozdział po rozdziale, pierwszy gotowy od razu). Wymuszenie: EG_CHAPTERS_PER_WAVE.
    chapters_per_wave: int | None = field(default_factory=lambda: _int("EG_CHAPTERS_PER_WAVE", 0) or None)
    # Limit czasu przebiegu (s): po jego upływie pipeline kończy się „do wznowienia” zamiast dać się zabić przez timeout zadania.
    # Musi być mniejszy niż `timeout-minutes` w book.yml (240 min = 14400 s; margines na upload i podsumowanie). 0 = bez limitu.
    run_deadline_seconds: int = field(default_factory=lambda: _int("EG_RUN_DEADLINE_SECONDS", 13200))
    # Ceny za milion tokenów — wyłącznie z konfiguracji (nie wpisujemy ich z pamięci). Brak = koszt „nieustalony”.
    price_input_per_mtok: float | None = field(default_factory=lambda: _float_or_none("EG_PRICE_INPUT_PER_MTOK"))
    price_output_per_mtok: float | None = field(default_factory=lambda: _float_or_none("EG_PRICE_OUTPUT_PER_MTOK"))
    # Tokeny promptu czytane z / zapisywane do cache promptów API (cache_control) mają w cenniku osobne stawki — też tylko z konfiguracji.
    # Potrzebne wyłącznie wtedy, gdy przebieg miał takie tokeny; bez nich koszt NIE jest liczony (żadnych założeń o stawkach).
    price_cache_read_per_mtok: float | None = field(default_factory=lambda: _float_or_none("EG_PRICE_CACHE_READ_PER_MTOK"))
    price_cache_write_per_mtok: float | None = field(default_factory=lambda: _float_or_none("EG_PRICE_CACHE_WRITE_PER_MTOK"))
    # Zniżka Batch API: dokumentacja Anthropic (FAQ „How does the Message Batches API affect pricing?")
    # podaje 50 procent; wartość można nadpisać.
    batch_discount: float = field(default_factory=lambda: float(os.environ.get("EG_BATCH_DISCOUNT", "0.5")))
    games_per_chapter: int = field(default_factory=lambda: _int("EG_GAMES_PER_CHAPTER", 8))
    # Myślenie modelu (patrz llm.thinking_params). off = najniższe ustawienie, jakie dany model przyjmuje
    # (Sonnet 5.5: {"type": "between_tools"}; Haiku 5.5 i starsze: {"type": "disabled"}; Opus 5.5 / Fable / Mythos: nie da się
    # wyłączyć — pole pomijane, zostaje tylko effort); default = nie wysyłamy pola `thinking` (domyślne adaptacyjne myślenie).
    thinking: str = field(default_factory=lambda: (os.environ.get("EG_LLM_THINKING") or "off").strip().lower())
    # output_config.effort: low|medium|high|xhigh|max; puste = domyślny poziom modelu (pole nie jest wysyłane).
    effort: str | None = field(default_factory=lambda: (os.environ.get("EG_LLM_EFFORT") or "").strip().lower() or None)


@dataclass
class UploadConfig:
    api_base_url: str | None = field(default_factory=lambda: os.environ.get("API_BASE_URL") or None)
    token: str | None = field(default_factory=lambda: os.environ.get("PIPELINE_TOKEN") or None, repr=False)
    # Service token Cloudflare Access (nagłówki CF-Access-Client-Id / CF-Access-Client-Secret): potrzebny, gdy Worker
    # jest za bramką Access. Oba albo żaden; wartości nigdy nie trafiają do logów ani do repr().
    cf_access_client_id: str | None = field(default_factory=lambda: os.environ.get("CF_ACCESS_CLIENT_ID") or None, repr=False)
    cf_access_client_secret: str | None = field(
        default_factory=lambda: os.environ.get("CF_ACCESS_CLIENT_SECRET") or None, repr=False
    )
    timeout: float = 60.0
    retries: int = 3
