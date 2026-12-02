"""Walidatory materiałów gier — INTERFEJS.

Zgodnie z zakresem etapu: gry 3 (Definicja) i 4 (Podstawienie) mają tylko interfejs i atrapę, która
NIE zatwierdza żadnego zadania (`validated=false`). Pełna implementacja (wykrywanie wycieku słowa w
definicji, sprawdzanie poprawności podstawienia) zostaje do decyzji — patrz README.

Pole `validator` w paczce ma postać `nazwa@wersja` (kontrakt: ^[a-z][a-z0-9-]*@[0-9]+$).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol


@dataclass
class ValidationContext:
    sentences: dict  # sentence_id -> ASentence


@dataclass
class ValidationResult:
    ok: bool
    reasons: list[str] = field(default_factory=list)


class GameValidator(Protocol):
    name: str
    version: int

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult: ...


class StubValidator:
    """Atrapa: odrzuca wszystko z powodem „nie zaimplementowano” (zadanie nie trafi do puli)."""

    def __init__(self, name: str, version: int = 0) -> None:
        self.name, self.version = name, version

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        return ValidationResult(False, ["walidator nie zaimplementowany"])


class GapStructureValidator:
    """Tylko strukturalne sprawdzenie Luki: indeks tokenu istnieje, odpowiedź jest wśród opcji, opcje unikalne."""

    name, version = "gap-structure", 1

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        s = ctx.sentences.get(item["sentence_id"])
        reasons = []
        if s is None or not 0 <= item["token_index"] < len(s.tokens):
            return ValidationResult(False, ["brak zdania lub tokenu"])
        words = [o["w"].lower() for o in item["opts"]]
        if item["answer"].lower() not in words:
            reasons.append("odpowiedź nie występuje wśród opcji")
        if len(set(words)) != len(words):
            reasons.append("opcje się powtarzają")
        return ValidationResult(not reasons, reasons)


class ScrambleStructureValidator:
    name, version = "scramble-structure", 1

    def validate(self, item: dict, ctx: ValidationContext) -> ValidationResult:
        ok = item["sentence_id"] in ctx.sentences
        return ValidationResult(ok, [] if ok else ["brak zdania"])


REGISTRY: dict[str, GameValidator] = {
    "gap": GapStructureValidator(),
    "scramble": ScrambleStructureValidator(),
    "definition": StubValidator("definition-leak", 0),  # gra 3 — do implementacji
    "substitution": StubValidator("substitution-check", 0),  # gra 4 — do implementacji
}


def apply(game: str, item: dict, ctx: ValidationContext, registry: dict | None = None) -> dict:
    v = (registry or REGISTRY)[game]
    res = v.validate(item, ctx)
    item["validated"] = res.ok
    item["validator"] = f"{v.name}@{v.version}"
    return item
