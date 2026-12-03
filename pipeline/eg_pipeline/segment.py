"""Etap 3: podział na zdania — stanza `tokenize` osobno dla każdego akapitu.

Metoda zmierzona wcześniej (BRIEF): 100% zgodności na złotym zbiorze 200 miejsc.
Konwencja dialogowa: `"Marilla!" she cried.` = jedno zdanie (tak dzieli stanza).
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

from .clean import Chapter


@dataclass
class SentenceRec:
    chapter: int
    para: int  # numer akapitu w rozdziale, od 0
    number: int  # numer zdania w rozdziale, od 1 (nigdy nie odtwarzany z ponownego pobrania)
    text: str  # tekst bez markerów kursywy
    italics: list[tuple[int, int]] = field(default_factory=list)  # względem `text`


class StanzaSegmenter:
    def __init__(self) -> None:
        import stanza

        self._stanza = stanza
        try:
            self._nlp = self._load()
        except Exception:  # brak modelu w cache -> jednorazowe pobranie
            stanza.download("en", processors="tokenize", verbose=False)
            self._nlp = self._load()

    def _load(self):
        return self._stanza.Pipeline(
            "en", processors="tokenize", use_gpu=False, verbose=False, download_method=None
        )

    def split(self, paragraphs: list[str]) -> list[list[tuple[int, int]]]:
        """Dla każdego akapitu zwraca listę zakresów znaków [start, end) zdań."""
        docs = self._nlp.bulk_process([self._stanza.Document([], text=p) for p in paragraphs])
        out = []
        for d in docs:
            out.append([(s.tokens[0].start_char, s.tokens[-1].end_char) for s in d.sentences])
        return out


def segment_chapter(chapter: Chapter, segmenter) -> list[SentenceRec]:
    spans_per_par = segmenter.split([p.text for p in chapter.paragraphs])
    recs: list[SentenceRec] = []
    n = 0
    for pi, (par, spans) in enumerate(zip(chapter.paragraphs, spans_per_par)):
        for a, b in spans:
            text = par.text[a:b]
            if not text.strip():
                continue
            n += 1
            ital = [
                (max(ia, a) - a, min(ib, b) - a) for ia, ib in par.italics if ia < b and ib > a
            ]
            recs.append(SentenceRec(chapter.n, pi, n, text, ital))
    return recs


# --- cache segmentacji (od 03.12.2026, tor A: szybszy start batcha 1) ---------------------------------------------------------
# Segmentacja całej książki stanzą trwa ok. 20 s na każdym jobie batcha (granice batchy wymagają całej książki). Wynik zależy
# tylko od tekstu (text_hash) i wersji segmentera, więc zapisujemy go do pliku JSON obok cache źródła (out/book/.cache);
# w workflow katalog ten idzie do actions/cache. Zmiana segment.py/clean.py albo wersji stanzy = nowy klucz pliku.

SEGMENT_CACHE_VERSION = 1


def _segment_cache_key(text_hash: str) -> str:
    import hashlib

    try:
        import importlib.metadata as md

        stanza_v = md.version("stanza")
    except Exception:  # noqa: BLE001 — brak pakietu (testy z atrapą segmentera)
        stanza_v = "none"
    src = Path(__file__).read_bytes() + Path(__file__).with_name("clean.py").read_bytes()
    code = hashlib.sha256(src).hexdigest()[:12]
    return f"segments-v{SEGMENT_CACHE_VERSION}-{text_hash[:16]}-stanza{stanza_v}-{code}.json"


def load_segment_cache(cache_dir: Path, text_hash: str) -> dict[int, list[SentenceRec]] | None:
    p = Path(cache_dir) / _segment_cache_key(text_hash)
    if not p.exists():
        return None
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
        return {int(ch): [SentenceRec(r[0], r[1], r[2], r[3], [tuple(x) for x in r[4]]) for r in recs] for ch, recs in raw.items()}
    except Exception:  # noqa: BLE001 — uszkodzony plik = liczymy od nowa
        return None


def save_segment_cache(cache_dir: Path, text_hash: str, recs_by_ch: dict[int, list[SentenceRec]]) -> None:
    p = Path(cache_dir) / _segment_cache_key(text_hash)
    p.parent.mkdir(parents=True, exist_ok=True)
    data = {str(ch): [[r.chapter, r.para, r.number, r.text, [list(x) for x in r.italics]] for r in recs] for ch, recs in recs_by_ch.items()}
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(p)
