"""TYMCZASOWA atrapa `align.align_ctx` (do czasu scalenia gałęzi feat/align, robotnik W6a).

Sygnatura zgodna z umówionym interfejsem: dla każdego tokenu EN zwraca słowo/słowa z `pl` (ctx) albo None.
Atrapa nic nie wyrównuje — zwraca same None (tryb lite zostawia wtedy `ctx` pusty, bez zgadywania).
"""

from __future__ import annotations


def align_ctx(en_tokens: list[str], pl: str, content_mask: list[bool]) -> list[str | None]:
    if len(en_tokens) != len(content_mask):
        raise ValueError("en_tokens i content_mask muszą mieć tę samą długość")
    return [None] * len(en_tokens)
