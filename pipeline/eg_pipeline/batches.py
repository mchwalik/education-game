"""Batche na żądanie (kontrakt /tmp/eg-work/KONTRAKT-BATCHE.md, 03.12.2026): podział książki na porcje ok. 250 zdań.

Zasady podziału (deterministyczne: ten sam tekst + ta sama segmentacja -> te same granice):
- jednostką jest AKAPIT (zdania akapitu nigdy nie są rozdzielane), akapity idą w kolejności książki, przez granice rozdziałów;
- batch 1 ma cel `first` (60) zdań, kolejne `target` (250); dopuszczalne okno to cel ±10%;
- w oknie wybierany jest punkt cięcia najbliższy celowi; jeżeli w oknie jest koniec rozdziału, wygrywa koniec rozdziału
  (mniej fragmentów rozdziałów do sklejania w aplikacji) — remis rozstrzyga wcześniejszy punkt;
- gdy żaden punkt nie mieści się w oknie (bardzo długi akapit), cięcie w punkcie najbliższym celowi (odnotowane w `warnings`);
- ogon książki: jeśli zostało ≤ cel + 20% zdań, idzie w całości do ostatniego batcha (bez batcha-okruszka).
Granice zapisuje manifest (`batches[]`); przy tym samym `text_hash` są brane z manifestu, nie liczone na nowo.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

TARGET_SENTENCES = 250
FIRST_SENTENCES = 60
TOLERANCE = 0.10
TAIL_EXTRA = 0.20  # ogon ≤ cel·(1+TAIL_EXTRA) -> jeden ostatni batch
STATUSES = ("pending", "processing", "ready")


def sentence_id(gutenberg_id: int, chapter: int, number: int) -> str:
    """Ten sam format co annotate.py / kontrakt: g45:c01:s0001."""
    return f"g{gutenberg_id}:c{chapter:02d}:s{number:04d}"


def batch_filename(n: int) -> str:
    return f"{n:03d}.json"


def batch_partial_filename(n: int) -> str:
    """Plik częściowy batcha (szybkie okno tekstu od miejsca czytelnika, od 04.12.2026): batches/NNN.partial.json.
    Osobna ścieżka = pełny plik batches/NNN.json i jego kontrakt bez zmian; plik częściowy znika po zapisaniu pełnego."""
    return f"{n:03d}.partial.json"


TEXT_WINDOW = 12  # domyślna liczba zdań szybkiego okna (EG_TEXT_WINDOW); = sentences_per_request -> jedna porcja zdań


@dataclass(frozen=True)
class Unit:
    """Akapit: rozdział, numer akapitu w rozdziale, liczba zdań, pierwsze i ostatnie sentence_id."""

    chapter: int
    para: int
    count: int
    first_sid: str
    last_sid: str


def paragraph_units(recs_by_ch: dict[int, list], gutenberg_id: int) -> list[Unit]:
    """Akapity całej książki w kolejności (z rekordów segmentacji `SentenceRec`)."""
    units: list[Unit] = []
    for ch in sorted(recs_by_ch):
        cur: list = []
        for r in recs_by_ch[ch]:
            if cur and r.para != cur[-1].para:
                units.append(Unit(ch, cur[0].para, len(cur), sentence_id(gutenberg_id, ch, cur[0].number),
                                  sentence_id(gutenberg_id, ch, cur[-1].number)))
                cur = []
            cur.append(r)
        if cur:
            units.append(Unit(ch, cur[0].para, len(cur), sentence_id(gutenberg_id, ch, cur[0].number),
                              sentence_id(gutenberg_id, ch, cur[-1].number)))
    return units


def plan_batches(units: list[Unit], target: int = TARGET_SENTENCES, first: int = FIRST_SENTENCES,
                 tol: float = TOLERANCE, warnings: list[str] | None = None) -> list[dict]:
    """Lista batchy `{n, first_sid, last_sid, sentences, chapters, status}` (status = pending)."""
    out: list[dict] = []
    i, total_units = 0, len(units)
    while i < total_units:
        goal = first if not out else target
        lo, hi = math.ceil(goal * (1 - tol)), math.floor(goal * (1 + tol))
        remaining = sum(u.count for u in units[i:])
        if out and remaining <= math.floor(goal * (1 + TAIL_EXTRA)) or not out and remaining <= hi:
            end = total_units
        else:
            cands: list[tuple[int, int]] = []  # (koniec wyłącznie, liczba zdań)
            cum = 0
            for j in range(i, total_units):
                cum += units[j].count
                cands.append((j + 1, cum))
                if cum > hi:
                    break
            window = [c for c in cands if lo <= c[1] <= hi]
            if window:
                chapter_ends = [c for c in window if c[0] == total_units or units[c[0]].chapter != units[c[0] - 1].chapter]
                pool = chapter_ends or window
            else:
                pool = cands
                if warnings is not None:
                    warnings.append(f"batch {len(out) + 1}: brak cięcia na granicy akapitu w oknie {lo}..{hi} zdań")
            end = min(pool, key=lambda c: (abs(c[1] - goal), c[0]))[0]
        part = units[i:end]
        chapters = sorted({u.chapter for u in part})
        out.append({"n": len(out) + 1, "first_sid": part[0].first_sid, "last_sid": part[-1].last_sid,
                    "sentences": sum(u.count for u in part), "chapters": chapters, "status": "pending"})
        i = end
    return out


def parse_batches(spec: str | None, total: int) -> list[int]:
    """`3-4`, `1,5-6`, `7`; puste = wszystkie. Numery poza 1..total -> ValueError."""
    if not spec or not str(spec).strip():
        return list(range(1, total + 1))
    out: set[int] = set()
    for part in str(spec).split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            a, b = int(a), int(b)
            if a > b:
                raise ValueError(f"pusty zakres batchy: {part}")
            out.update(range(a, b + 1))
        else:
            out.add(int(part))
    bad = sorted(n for n in out if not 1 <= n <= total)
    if bad:
        raise ValueError(f"batche poza zakresem 1..{total}: {bad}")
    return sorted(out)


def _sid_order(sid: str) -> tuple[int, int]:
    _g, c, s = sid.split(":")
    return int(c[1:]), int(s[1:])


def check_plan(plan: list[dict], units: list[Unit]) -> list[str]:
    """Czy granice (np. z manifestu) pokrywają całą książkę po kolei i tną na granicy akapitu tej segmentacji."""
    errs: list[str] = []
    starts = {u.first_sid: k for k, u in enumerate(units)}
    ends = {u.last_sid: k for k, u in enumerate(units)}
    pos = 0
    for k, b in enumerate(plan):
        if b.get("n") != k + 1:
            errs.append(f"batches[{k}].n = {b.get('n')} (oczekiwano {k + 1})")
        a, z = starts.get(b.get("first_sid")), ends.get(b.get("last_sid"))
        if a is None or z is None:
            errs.append(f"batch {b.get('n')}: granica {b.get('first_sid')}..{b.get('last_sid')} nie leży na granicy akapitu")
            return errs
        if a != pos or z < a:
            errs.append(f"batch {b.get('n')}: luka albo zakładka (zaczyna akapit {a}, oczekiwano {pos})")
            return errs
        part = units[a : z + 1]
        if b.get("sentences") != sum(u.count for u in part):
            errs.append(f"batch {b.get('n')}: sentences={b.get('sentences')}, segmentacja daje {sum(u.count for u in part)}")
        if b.get("chapters") != sorted({u.chapter for u in part}):
            errs.append(f"batch {b.get('n')}: chapters={b.get('chapters')} ≠ {sorted({u.chapter for u in part})}")
        pos = z + 1
    if pos != len(units):
        errs.append(f"batche kończą się na akapicie {pos} z {len(units)}")
    return errs


def batch_ranges(plan: list[dict], recs_in_order: list, gutenberg_id: int) -> dict[int, tuple[int, int]]:
    """n -> [start, end) w liście rekordów całej książki."""
    idx = {sentence_id(gutenberg_id, r.chapter, r.number): i for i, r in enumerate(recs_in_order)}
    return {b["n"]: (idx[b["first_sid"]], idx[b["last_sid"]] + 1) for b in plan}


def games_split(total: int, sizes: list[int]) -> list[int]:
    """Podział `total` kandydatów gier batcha między fragmenty rozdziałów proporcjonalnie do liczby zdań
    (metoda największych reszt; remis -> wcześniejszy fragment). Deterministyczne."""
    s = sum(sizes)
    if s <= 0 or total <= 0:
        return [0] * len(sizes)
    raw = [total * x / s for x in sizes]
    base = [math.floor(r) for r in raw]
    rest = total - sum(base)
    order = sorted(range(len(sizes)), key=lambda k: (-(raw[k] - base[k]), k))
    for k in order[:rest]:
        base[k] += 1
    return base


def games_for_batch(games_per_chapter: int, batch_sentences: int, book_sentences: int, book_chapters: int) -> int:
    """Gęstość gier jak w trybie rozdziałów: games_per_chapter na przeciętny rozdział tej książki."""
    if games_per_chapter <= 0 or book_sentences <= 0:
        return 0
    avg = book_sentences / max(1, book_chapters)
    return max(1, round(games_per_chapter * batch_sentences / avg))


# --- manifest ------------------------------------------------------------------------------------------------------------
BATCH_FIELDS = ("batching", "batches", "batches_total", "batches_ready", "progress_pct")


def recount(m: dict) -> dict:
    """Przelicza batches_total / batches_ready / progress_pct (zdania w batchach ready / wszystkie × 100, 1 miejsce)."""
    bs = m.get("batches") or []
    total = sum(b["sentences"] for b in bs)
    ready = sum(b["sentences"] for b in bs if b["status"] == "ready")
    m["batches_total"] = len(bs)
    m["batches_ready"] = sum(1 for b in bs if b["status"] == "ready")
    m["progress_pct"] = round(ready * 100.0 / total, 1) if total else 0.0
    return m


def with_batches(base_manifest: dict, plan: list[dict], target: int = TARGET_SENTENCES, first: int = FIRST_SENTENCES) -> dict:
    m = dict(base_manifest)
    m["batching"] = {"target_sentences": target, "first_sentences": first}
    m["batches"] = [dict(b) for b in plan]
    return recount(m)


def set_status(m: dict, ns: list[int], status: str, only_from: tuple[str, ...] | None = None) -> bool:
    """Ustawia status batchy `ns` (tylko tych, których obecny status ∈ only_from, gdy podane). Zwraca, czy coś zmieniono."""
    if status not in STATUSES:
        raise ValueError(f"nieznany status batcha: {status}")
    changed = False
    for b in m.get("batches") or []:
        if b["n"] in ns and b["status"] != status and (only_from is None or b["status"] in only_from):
            b["status"] = status
            changed = True
    recount(m)
    return changed


def base_part(m: dict) -> dict:
    """Manifest bez pól batchy (część bazowa). Schemat book-manifest zna już pola batchy jako opcjonalne (B5)."""
    return {k: v for k, v in m.items() if k not in BATCH_FIELDS}
