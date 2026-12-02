"""Etap 3: podział na zdania — stanza `tokenize` osobno dla każdego akapitu.

Metoda zmierzona wcześniej (BRIEF): 100% zgodności na złotym zbiorze 200 miejsc.
Konwencja dialogowa: `"Marilla!" she cried.` = jedno zdanie (tak dzieli stanza).
"""

from __future__ import annotations

from dataclasses import dataclass, field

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
