"""Cache odpowiedzi modelu (wznawianie bez ponownego płacenia).

Klucz = sha256(model, wersja promptu, system, user, max_tokens) — adresowanie treścią: ta sama treść zdań (a więc ten sam
`text_hash`), ten sam prompt i model dają ten sam klucz, każda zmiana któregokolwiek składnika daje inny, więc nieaktualny
wpis nigdy nie zostanie użyty. Zapisujemy WYŁĄCZNIE odpowiedzi poprawnie sparsowane (patrz `enrich.run_json`).

Katalog jest zwykłym katalogiem plików (jeden JSON na żądanie), więc workflow może go zachować między przebiegami
(`actions/cache` albo artefakt) — patrz README. Zapis atomowy (plik tymczasowy + rename): przerwany przebieg nie zostawia
uszkodzonego wpisu.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from .llm import LLMRequest, LLMResponse, request_key


class ResponseCache:
    def __init__(self, directory: Path, model: str, salt: str = "") -> None:
        self.dir = Path(directory)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.model = model
        self.salt = salt
        self.hits = 0
        self.writes = 0

    def key(self, rq: LLMRequest) -> str:
        return request_key(self.model, rq, self.salt)

    def _path(self, rq: LLMRequest) -> Path:
        return self.dir / f"{self.key(rq)}.json"

    def get(self, rq: LLMRequest) -> dict | None:
        p = self._path(rq)
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return d if isinstance(d, dict) and isinstance(d.get("text"), str) else None

    def put(self, rq: LLMRequest, r: LLMResponse, model_version: str = "") -> None:
        if r.error or r.text is None:
            return
        p = self._path(rq)
        tmp = p.with_suffix(".tmp")
        entry = {
            "custom_id": rq.custom_id, "text": r.text, "model_version": model_version,
            "usage": {"input_tokens": r.input_tokens, "output_tokens": r.output_tokens},
        }
        tmp.write_text(json.dumps(entry, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, p)
        self.writes += 1
