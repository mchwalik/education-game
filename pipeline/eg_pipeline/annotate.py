"""Etap 4: tagowanie spaCy (`en_core_web_sm`): POS, lemat, zależności, flagi func/pn, czasowniki frazowe.

Tokeny pipeline'u to — jak w mockupie i w kontrakcie — fragmenty rozdzielone białym znakiem lub `--`
(interpunkcja przylega do słowa). Każdy fragment dostaje cechy swojego „rdzenia”: pierwszego tokenu
spaCy zawierającego znak alfanumeryczny (w „don't” to „do”, w „Anne's” — „Anne”).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from .labels import blk_label, is_func, pos_label
from .posfix import _wn, fix_pos_lemma
from .segment import SentenceRec

_SPLIT_DASH = re.compile(r"(?<=\S)--(?=[\"']?[A-Za-z0-9])")
UPOS_ALLOWED = {
    "ADJ", "ADP", "ADV", "AUX", "CCONJ", "DET", "INTJ", "NOUN", "NUM",
    "PART", "PRON", "PROPN", "PUNCT", "SCONJ", "SYM", "VERB", "X",
}


@dataclass
class Chunk:
    start: int
    end: int
    sep: str  # separator PRZED fragmentem: ' ' albo '--'


def chunk_text(text: str) -> list[Chunk]:
    """Dzieli zdanie na fragmenty (białe znaki i `--` między znakami). Odtwarzalne: `sep` + tekst."""
    chunks: list[Chunk] = []
    for m in re.finditer(r"\S+", text):
        a, b = m.start(), m.end()
        run = text[a:b]
        cuts = [(c.start(), c.end()) for c in _SPLIT_DASH.finditer(run)]
        pos = 0
        sep = " "
        for cs, ce in cuts:
            chunks.append(Chunk(a + pos, a + cs, sep))
            pos = ce
            sep = "--"
        chunks.append(Chunk(a + pos, b, sep))
    return chunks


def _wrap_italics(text: str, a: int, b: int, spans: list[tuple[int, int]]) -> str:
    """Tekst fragmentu [a,b) z markerami `_..._` wokół części kursywnych."""
    cuts = []
    for ia, ib in spans:
        s, e = max(ia, a), min(ib, b)
        if s < e:
            cuts.append((s, e))
    out, pos = [], a
    for s, e in cuts:
        out.append(text[pos:s])
        out.append("_" + text[s:e] + "_")
        pos = e
    out.append(text[pos:b])
    return "".join(out)


_KEEP = re.compile(r"^[^A-Za-z0-9]+|[^A-Za-z0-9]+$")


def normalize_form(t: str) -> str:
    return _KEEP.sub("", t.replace("_", "")).lower()


@dataclass
class AToken:
    t: str
    sep: str
    k: str
    lem: str
    upos: str
    func: bool
    pn: bool
    dep: str | None
    head: int | None  # indeks fragmentu-głowy w zdaniu
    pron_type: str | None = None
    ph: int | None = None
    pl: str | None = None
    gl: str | None = None
    ctx: str | None = None
    pos_label: str | None = None
    blk: str | None = None
    prt: dict | None = None
    italic: bool = False


@dataclass
class ASentence:
    rec: SentenceRec
    sentence_id: str
    text: str  # = sentenceText(tokens), z markerami kursywy
    tokens: list[AToken] = field(default_factory=list)
    pl: str = ""


def load_spacy(model: str = "en_core_web_sm"):
    import spacy

    return spacy.load(model, disable=["ner"])


PROPN_FIX = {"amod": "ADJ", "acomp": "ADJ", "advmod": "ADV", "npadvmod": "ADV", "ROOT": "NOUN"}


def annotate_sentences(recs: list[SentenceRec], gutenberg_id: int, nlp) -> list[ASentence]:
    docs = list(nlp.pipe([r.text for r in recs], batch_size=64))
    wn = _wn()  # poprawki części mowy / lematu (posfix.py: U008 „bloomi”, U009 „triangular” jako NOUN)
    out: list[ASentence] = []
    for rec, doc in zip(recs, docs):
        chunks = chunk_text(rec.text)
        # token spaCy -> indeks fragmentu
        tok2chunk: dict[int, int] = {}
        ci = 0
        for tok in doc:
            while ci < len(chunks) and tok.idx >= chunks[ci].end:
                ci += 1
            if ci < len(chunks) and tok.idx >= chunks[ci].start - (2 if chunks[ci].sep == "--" else 0):
                tok2chunk[tok.i] = ci
        core: dict[int, object] = {}
        for tok in doc:
            c = tok2chunk.get(tok.i)
            if c is None or c in core:
                continue
            if any(ch.isalnum() for ch in tok.text):
                core[c] = tok
        toks: list[AToken] = []
        for i, ch in enumerate(chunks):
            raw = rec.text[ch.start : ch.end]
            t = _wrap_italics(rec.text, ch.start, ch.end, rec.italics)
            tok = core.get(i)
            if tok is None:  # fragment bez liter i cyfr (same znaki interpunkcyjne)
                toks.append(
                    AToken(t, ch.sep if i else " ", raw, raw, "PUNCT", True, False, None, None, blk=blk_label("PUNCT"))
                )
                continue
            upos = tok.pos_ if tok.pos_ in UPOS_ALLOWED else "X"
            ptype = (tok.morph.get("PronType") or [None])[0]
            dep = tok.dep_ or None
            if upos == "PROPN" and tok.text[:1].islower():
                # nazwa własna zawsze z wielkiej litery: spaCy (model sm) myli zwykłe słowa (headlong, brook, red, alarm, earl…)
                upos = PROPN_FIX.get(dep or "", "NOUN")
            lem = (tok.lemma_ or tok.text).lower()
            if upos in ("NOUN", "VERB", "ADJ", "ADV") and dep != "prt":
                lem, upos = fix_pos_lemma(tok.text.lower(), lem, upos, wn)
            head_chunk = tok2chunk.get(tok.head.i) if tok.head.i != tok.i else None
            func = is_func(upos, ptype, dep)
            pn = upos == "PROPN"
            at = AToken(
                t=t, sep=ch.sep if i else " ", k=normalize_form(raw) or raw.lower(),
                lem=lem, upos=upos, func=func, pn=pn, dep=dep,
                head=head_chunk, pron_type=ptype,
                italic="_" in t,
            )
            if func:
                at.blk = blk_label(upos, ptype, poss="Yes" in tok.morph.get("Poss"), reflex="Yes" in tok.morph.get("Reflex"))
            toks.append(at)
        # czasowniki frazowe: dep=prt -> para (czasownik, cząstka)
        for j, at in enumerate(toks):
            if at.dep == "prt" and at.head is not None and at.head < j and toks[at.head].upos in ("VERB", "AUX"):
                v = toks[at.head]
                key_label = f"{v.lem} {at.lem}"
                pair = {"a": at.head, "b": j, "key": key_label, "gl": ""}
                v.prt = pair
                at.prt = pair
        for at in toks:
            at.pos_label = None if at.func else pos_label(at.upos, at.pron_type, at.pn, at.prt is not None)
        text = toks[0].t + "".join((("--" if tk.sep == "--" else " ") + tk.t) for tk in toks[1:])
        sid = f"g{gutenberg_id}:c{rec.chapter:02d}:s{rec.number:04d}"
        out.append(ASentence(rec, sid, text, toks))
    return out
