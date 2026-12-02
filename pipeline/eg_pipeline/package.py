"""Etap 6: złożenie paczki rozdziału (`chapter-package`) i manifestu książki (`book-manifest`) — formaty z packages/contracts.

Paczka rozdziału jest SAMOWYSTARCZALNA i deterministyczna dla danych wejściowych rozdziału: frazy, indeksy `ph`, leksykon,
liczniki `n` i flagi `po`/`phrase_only` liczone są w obrębie rozdziału (patrz README kontraktów: decyzja „leksykon per rozdział”).
Manifest jest mały i wgrywany po każdym rozdziale.
"""

from __future__ import annotations

import hashlib
import json
from collections import Counter
from datetime import datetime, timezone

from . import SCHEMA_VERSION, __version__
from .annotate import ASentence
from .clean import CleanBook
from .enrich import BookState, is_content
from .labels import LEMMA_POS


def _token_dict(t, ph_map: dict[int, int], n_by_form: Counter, phrase_only: set[str]) -> dict:
    d: dict = {"t": t.t, "sep": t.sep, "k": t.k, "lem": t.lem, "upos": t.upos, "func": t.func}
    if t.pn:
        d["pn"] = True
    if t.dep:
        d["dep"] = t.dep
    if t.ph is not None:
        d["ph"] = ph_map[t.ph]
    if t.pl:
        d["pl"] = t.pl
    if t.gl is not None:
        d["gl"] = t.gl
    if t.ctx is not None:
        d["ctx"] = t.ctx
    if t.pos_label:
        d["pos"] = t.pos_label
    if t.func and t.blk:
        d["blk"] = t.blk
    if t.k:
        d["n"] = n_by_form[t.k]
    if t.prt:
        d["prt"] = dict(t.prt)
    if t.ph is not None and is_content(t) and t.lem in phrase_only:
        d["po"] = True
    return d


def _provenance(model_name: str, model_version: str, prompt_version: str, now: datetime | None) -> dict:
    ts = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "pipeline_version": __version__,
        "model": {"name": model_name, "version": model_version},
        "prompt_version": prompt_version,
        "generated_at": ts,
    }


def build_chapter_package(
    *,
    gutenberg_id: int,
    chapter_no: int,
    chapter_title: str,
    text_hash: str,
    sentences: list[ASentence],
    state: BookState,
    model_name: str,
    model_version: str,
    prompt_version: str,
    now: datetime | None = None,
) -> dict:
    """`sentences` i `state` dotyczą WYŁĄCZNIE tego rozdziału (świeży `BookState` na rozdział)."""
    n_by_form: Counter = Counter(t.k for s in sentences for t in s.tokens if t.k)

    in_phrase: Counter = Counter()
    outside: Counter = Counter()
    for s in sentences:
        for t in s.tokens:
            if is_content(t):
                (in_phrase if t.ph is not None else outside)[t.lem] += 1
    phrase_only = {lem for lem in in_phrase if outside[lem] == 0}

    lex: dict[str, dict] = {}
    gl_votes: dict[str, Counter] = {}
    pos_votes: dict = {}
    for s in sentences:
        for t in s.tokens:
            if not is_content(t):
                continue
            e = lex.setdefault(t.lem, {"gl": "", "pos": LEMMA_POS[t.upos], "forms": []})
            if t.k and t.k not in e["forms"]:
                e["forms"].append(t.k)
            pos_votes.setdefault(t.lem, Counter())[LEMMA_POS[t.upos]] += 1
            if t.gl:
                gl_votes.setdefault(t.lem, Counter())[(LEMMA_POS[t.upos], t.gl)] += 1
    for lem, e in lex.items():
        # jedna część mowy na hasło (najczęstsza w rozdziale) i glosa tylko z wystąpień w tej części mowy —
        # wcześniej pos z pierwszego wystąpienia, a glosa z dowolnego (np. „hollow”: adj z glosą rzeczownika)
        pv = pos_votes.get(lem)
        if pv:
            e["pos"] = sorted(pv.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
        if lem in gl_votes:
            same = {g: n for (pos, g), n in gl_votes[lem].items() if pos == e["pos"]}
            pool = same or {g: n for (_pos, g), n in gl_votes[lem].items()}
            e["gl"] = sorted(pool.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
        e["forms"].sort()
        if lem in phrase_only:
            e["phrase_only"] = True

    # `ph` w tokenach to indeksy w state.phrases; stan jest świeży per rozdział, więc indeksy już są lokalne.
    ph_map = {i: i for i in range(len(state.phrases))}
    ids = {s.sentence_id for s in sentences}
    for p in state.phrases:
        if not p["occurrences"] or any(o["sentence_id"] not in ids for o in p["occurrences"]):
            raise ValueError(f"fraza {p['key']!r} ma wystąpienia poza rozdziałem {chapter_no}")
    games = {g: [it for it in items if it["sentence_id"] in ids] for g, items in state.games.items()}
    return {
        "schema_version": SCHEMA_VERSION,
        "book_id": f"gutenberg:{gutenberg_id}",
        "text_hash": text_hash,
        "chapter": {"n": chapter_no, "title": chapter_title, "sentence_count": len(sentences)},
        "sentences": [
            {
                "sentence_id": s.sentence_id,
                "chapter": s.rec.chapter,
                "para": s.rec.para,
                "text": s.text,
                "pl": s.pl,
                "tokens": [_token_dict(t, ph_map, n_by_form, phrase_only) for t in s.tokens],
            }
            for s in sentences
        ],
        "phrases": [dict(p) for p in state.phrases],
        "lexicon": dict(sorted(lex.items())),
        "games": games,
        "provenance": _provenance(model_name, model_version, prompt_version, now),
    }


def build_manifest(
    *,
    gutenberg_id: int,
    clean: CleanBook,
    source: dict,
    ready: dict[int, dict],
    model_name: str,
    model_version: str,
    prompt_version: str,
    now: datetime | None = None,
) -> dict:
    """`ready`: numer rozdziału → {"sentence_count", "sha256", "size"}; pozostałe rozdziały są `pending`."""
    chapters = []
    for c in clean.chapters:
        r = ready.get(c.n)
        chapters.append(
            {
                "n": c.n,
                "title": c.title,
                "status": "ready" if r else "pending",
                "sentence_count": r["sentence_count"] if r else None,
                "package": {"sha256": r["sha256"], "size": r["size"], "schema_version": SCHEMA_VERSION} if r else None,
            }
        )
    return {
        "schema_version": SCHEMA_VERSION,
        "book": {
            "book_id": f"gutenberg:{gutenberg_id}",
            "title": clean.title,
            "author": clean.author,
            "source": source,
            "text_hash": clean.text_hash,
        },
        "chapters": chapters,
        "provenance": _provenance(model_name, model_version, prompt_version, now),
    }


def chapter_filename(n: int) -> str:
    return f"{n:02d}.json"


def dumps(doc: dict) -> bytes:
    return json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def sha256_hex(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()
