"""Pomiar czasu etapów (wall clock, time.perf_counter)."""

from __future__ import annotations

import time
from collections import defaultdict
from contextlib import contextmanager


class StageTimer:
    def __init__(self) -> None:
        self.totals: dict[str, float] = defaultdict(float)
        self.calls: dict[str, int] = defaultdict(int)
        self.per_chapter: dict[int, dict[str, float]] = defaultdict(lambda: defaultdict(float))

    @contextmanager
    def stage(self, name: str, chapter: int | None = None):
        t0 = time.perf_counter()
        try:
            yield
        finally:
            dt = time.perf_counter() - t0
            self.totals[name] += dt
            self.calls[name] += 1
            if chapter is not None:
                self.per_chapter[chapter][name] += dt

    def as_dict(self) -> dict:
        return {
            "totals_s": {k: round(v, 3) for k, v in self.totals.items()},
            "calls": dict(self.calls),
            "per_chapter_s": {
                str(ch): {k: round(v, 3) for k, v in d.items()} for ch, d in sorted(self.per_chapter.items())
            },
        }
