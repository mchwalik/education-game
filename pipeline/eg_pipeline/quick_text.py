"""Tekst okna szybkiego startu audio liczony SAMODZIELNIE w jobie audio (od 04.12.2026, tor K, audio-from-en).

Przeskok czytelnika do batcha bez tekstu: dotąd job `audio_quick` czekał na plik częściowy z samym angielskim
(books/<num>/batches/NNN.partial.json), który job tekstu zapisuje dopiero po przywróceniu środowiska z torchem (ok. 23 s),
segmentacji i anotacji — pierwszy dźwięk ok. 70 s po zleceniu. Tutaj te same zdania okna liczymy w lekkim środowisku audio
(+ spaCy, BEZ torcha i stanzy):
  1. źródło książki i segmentacja (stanza) z cache segmentacji — ten sam plik `out/book/.cache`, który job tekstu zapisuje do
     actions/cache (klucz `segcache-<num>-…`); nazwa pliku zawiera text_hash, wersję stanzy i hash kodu segment.py+clean.py,
     więc nieaktualny wpis nie zostanie użyty,
  2. clean_book (te same znaki, ten sam text_hash co w manifeście — inaczej przerwanie),
  3. granice batcha z manifestu (first_sid..last_sid), okno K zdań od `from_sid`,
  4. anotacja spaCy samych zdań okna (annotate_sentences — spaCy przetwarza każde zdanie osobno),
  5. dokument w formacie pliku częściowego EN (`en_window_doc`, ten sam kod co w jobie tekstu).
Gwarancja: sentence_id, text i pola anotacji tokenów (t, sep, k, lem, upos, func, pn, dep, pos, blk, prt) = te same co
w pełnym batchu (test tests/test_quick_text.py porównuje z wynikiem run_batches; w CI krok „Zgodność tekstu lokalnego” porównuje
z plikiem joba tekstu). Pole tokenu `n` (liczba wystąpień formy w paczce) zależy od zakresu paczki — w oknie liczone w oknie,
tak jak w pliku częściowym EN joba tekstu; audio go nie używa (synteza: text, t, upos).
Każdy błąd (brak cache, inny text_hash, brak zdania) = plik `<out>.failed` z powodem; build wtedy czeka na tekst z gałęzi
jak dotąd (audio_text.wait_for_text).

CLI (workflow audio.yml, job `quick`, w tle):
    python -m eg_pipeline.quick_text local --book 16 --batch 6 --from-sid g16:c06:s0103 --window 8 \
        --manifest m.json --cache-dir out/book/.cache --out out/audio/text-local-006.json
    python -m eg_pipeline.quick_text compare --local out/audio/text-local-006.json --book 16 --batch 6 \
        --from-sid g16:c06:s0103 --wait 180
    # tor H (nowa książka): okno, z którego powstało audio szybkiego startu, vs pełny batch po tłumaczeniu
    python -m eg_pipeline.quick_text compare --local out/audio/text-001.json --book 113 --batch 1 \
        --from-sid g113:c01:s0001 --wait 540 --full
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

from . import SCHEMA_VERSION

# pola tokenu wyznaczane przez segmentację + anotację (bez wzbogacenia modelem językowym i bez `n`)
ANNOT_KEYS = ("t", "sep", "k", "lem", "upos", "func", "pn", "dep", "pos", "blk")
PRT_KEYS = ("a", "b", "key")
REQ = Path(__file__).resolve().parents[1] / "requirements.txt"


class LocalTextError(RuntimeError):
    """Tekstu okna nie da się policzyć lokalnie (powód w komunikacie) — fallback: tekst z gałęzi."""


# --- dokument okna (wspólny z jobem tekstu: batch_run._en_window_doc) -----------------------------------------------------
def en_window_doc(n: int, book_id: str, text_hash: str, titles: dict[int, str], groups: list[tuple[int, list]],
                  model_name: str, model_version: str, prompt_version: str, extra: dict | None = None) -> dict:
    """Plik częściowy z SAMYM angielskim: paczki rozdziałów okna (zdania po anotacji, bez tłumaczeń: pl = "", bez fraz, glos
    i gier), `partial.en_only = true`. `groups` = [(rozdział, [ASentence…])] w kolejności batcha."""
    from .enrich import BookState
    from .package import build_chapter_package

    gid = int(book_id.split(":")[1])
    pkgs = []
    for ch, sents in groups:
        if not sents:
            continue
        pkgs.append(build_chapter_package(
            gutenberg_id=gid, chapter_no=ch, chapter_title=titles[ch], text_hash=text_hash, sentences=sents, state=BookState(),
            model_name=model_name, model_version=model_version, prompt_version=prompt_version))
    for p in pkgs:
        p["games"] = {}
        for s in p["sentences"]:
            s["pl"] = ""
    sids = [s["sentence_id"] for p in pkgs for s in p["sentences"]]
    part = {"from_sid": sids[0], "last_sid": sids[-1], "sentences": len(sids), "en_only": True, **(extra or {})}
    return {"schema_version": SCHEMA_VERSION, "book_id": book_id, "text_hash": text_hash, "batch": n, "partial": part,
            "chapters": pkgs}


# --- cache segmentacji bez stanzy --------------------------------------------------------------------------------------------
def pinned_stanza_version(req: Path = REQ) -> str | None:
    """Wersja stanzy z requirements.txt (środowisko joba tekstu) — w lekkim środowisku stanzy nie ma."""
    try:
        m = re.search(r"^stanza==([^\s#]+)", req.read_text(encoding="utf-8"), re.MULTILINE)
    except OSError:
        return None
    return m.group(1) if m else None


def segment_cache_file(cache_dir: Path, text_hash: str, stanza_version: str | None = None) -> Path:
    """Ta sama nazwa pliku co segment._segment_cache_key w środowisku joba tekstu (stanza z requirements.txt)."""
    from . import segment

    ver = stanza_version or pinned_stanza_version()
    if not ver:
        raise LocalTextError("brak wersji stanzy w requirements.txt")
    src = Path(segment.__file__).read_bytes() + Path(segment.__file__).with_name("clean.py").read_bytes()
    code = hashlib.sha256(src).hexdigest()[:12]
    return Path(cache_dir) / f"segments-v{segment.SEGMENT_CACHE_VERSION}-{text_hash[:16]}-stanza{ver}-{code}.json"


def load_recs(cache_dir: Path, text_hash: str, stanza_version: str | None = None) -> dict:
    from .segment import SentenceRec

    p = segment_cache_file(cache_dir, text_hash, stanza_version)
    if not p.exists():
        have = sorted(x.name for x in Path(cache_dir).glob("segments-*.json")) if Path(cache_dir).is_dir() else []
        raise LocalTextError(f"brak cache segmentacji {p.name} (w katalogu: {have[:3]})")
    raw = json.loads(p.read_text(encoding="utf-8"))
    return {int(ch): [SentenceRec(r[0], r[1], r[2], r[3], [tuple(x) for x in r[4]]) for r in recs] for ch, recs in raw.items()}


# --- okno -------------------------------------------------------------------------------------------------------------------
def local_window(book_num: int, n: int, from_sid: str, k: int, manifest: dict, raw: bytes, recs_by_ch: dict | None = None,
                 nlp=None, cache_dir: Path | None = None, timing: dict | None = None) -> dict:
    """Dokument okna (format pliku częściowego EN) policzony lokalnie. `recs_by_ch` = segmentacja (z cache, gdy None)."""
    from .annotate import annotate_sentences, load_spacy
    from .batches import batch_ranges
    from .clean import clean_book

    timing = timing if timing is not None else {}
    t = time.perf_counter()
    clean = clean_book(raw)
    timing["clean_s"] = round(time.perf_counter() - t, 3)
    want = ((manifest or {}).get("book") or {}).get("text_hash")
    if want != clean.text_hash:
        raise LocalTextError(f"text_hash źródła {clean.text_hash[:12]} ≠ manifest {str(want)[:12]}")
    if recs_by_ch is None:
        t = time.perf_counter()
        recs_by_ch = load_recs(cache_dir or Path("out/book/.cache"), clean.text_hash)
        timing["segments_s"] = round(time.perf_counter() - t, 3)
    b = next((x for x in manifest.get("batches") or [] if x.get("n") == n), None)
    if b is None:
        raise LocalTextError(f"brak batcha {n} w manifeście")
    recs = [r for ch in sorted(recs_by_ch) for r in recs_by_ch[ch]]
    try:
        a, z = batch_ranges([b], recs, book_num)[n]
    except KeyError as e:
        raise LocalTextError(f"granica batcha {n} ({e}) nie występuje w segmentacji") from e
    from .batches import sentence_id

    batch_recs = recs[a:z]
    sids = [sentence_id(book_num, r.chapter, r.number) for r in batch_recs]
    if from_sid not in sids:
        raise LocalTextError(f"{from_sid} nie należy do batcha {n}")
    k0 = sids.index(from_sid)
    win = batch_recs[k0 : k0 + max(1, k)]
    if nlp is None:
        t = time.perf_counter()
        nlp = load_spacy()
        timing["spacy_load_s"] = round(time.perf_counter() - t, 3)
    t = time.perf_counter()
    groups: list[tuple[int, list]] = []
    for r in win:  # fragmenty rozdziałów w kolejności (okno może przechodzić przez granicę rozdziału)
        if not groups or groups[-1][0] != r.chapter:
            groups.append((r.chapter, []))
        groups[-1][1].append(r)
    groups = [(ch, annotate_sentences(rs, book_num, nlp)) for ch, rs in groups]
    timing["annotate_s"] = round(time.perf_counter() - t, 3)
    titles = {c.n: c.title for c in clean.chapters}
    prov = manifest.get("provenance") or {}
    model = prov.get("model") or {}
    return en_window_doc(n, f"gutenberg:{book_num}", clean.text_hash, titles, groups, model.get("name") or "local",
                         model.get("version") or "local", prov.get("prompt_version") or "local", extra={"local": True})


# --- porównanie z tekstem joba tekstu ---------------------------------------------------------------------------------------
def _sents(doc: dict) -> list[dict]:
    return [s for ch in doc.get("chapters") or [] for s in ch.get("sentences") or []]


def token_core(tok: dict) -> dict:
    d = {key: tok.get(key) for key in ANNOT_KEYS}
    d["prt"] = {key: (tok.get("prt") or {}).get(key) for key in PRT_KEYS} if tok.get("prt") else None
    return d


def compare(local: dict, remote: dict) -> list[str]:
    """Różnice zdań okna (sid, rozdział, akapit, text, pola anotacji tokenów) względem dokumentu joba tekstu (plik
    częściowy EN, okno z tłumaczeniem albo pełny batch). Pusta lista = zgodne."""
    by = {s.get("sentence_id"): s for s in _sents(remote)}
    errs: list[str] = []
    for s in _sents(local):
        sid = s["sentence_id"]
        r = by.get(sid)
        if r is None:
            errs.append(f"{sid}: brak w dokumencie joba tekstu")
            continue
        for key in ("chapter", "para", "text"):
            if s.get(key) != r.get(key):
                errs.append(f"{sid}.{key}: {s.get(key)!r} ≠ {r.get(key)!r}")
        lt, rt = s.get("tokens") or [], r.get("tokens") or []
        if len(lt) != len(rt):
            errs.append(f"{sid}: {len(lt)} tokenów ≠ {len(rt)}")
            continue
        for i, (a, b) in enumerate(zip(lt, rt)):
            if token_core(a) != token_core(b):
                errs.append(f"{sid}.tokens[{i}]: {token_core(a)} ≠ {token_core(b)}")
                break
    return errs


# --- CLI ----------------------------------------------------------------------------------------------------------------------
def _write_atomic(path: Path, data: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(data, encoding="utf-8")
    tmp.replace(path)  # czekający (audio_text.wait_for_text) nigdy nie czyta niepełnego pliku


def cmd_local(a) -> int:
    t0 = time.perf_counter()
    timing: dict = {}
    out: Path = a.out
    try:
        if a.manifest and Path(a.manifest).exists():
            manifest = json.loads(Path(a.manifest).read_text(encoding="utf-8"))
        else:
            from .ghbranch import GitHubBranch

            manifest, _ = GitHubBranch.from_env().get_json(f"books/{a.book}/manifest.json")
        src = Path(a.cache_dir) / f"{a.book}.txt"
        if not src.exists():
            raise LocalTextError(f"brak źródła książki w cache ({src})")
        doc = local_window(a.book, a.batch, a.from_sid, a.window, manifest, src.read_bytes(), cache_dir=Path(a.cache_dir),
                           timing=timing)
        _write_atomic(out, json.dumps(doc, ensure_ascii=False))
        timing["total_s"] = round(time.perf_counter() - t0, 3)
        rep = {"ok": True, "sentences": doc["partial"]["sentences"], "from_sid": doc["partial"]["from_sid"],
               "last_sid": doc["partial"]["last_sid"], "timing": timing}
        print(f"[quick-text] okno {rep['sentences']} zdań od {a.from_sid} policzone lokalnie w {timing['total_s']} s: {timing}",
              file=sys.stderr, flush=True)
    except Exception as e:  # noqa: BLE001 — każdy błąd = fallback na tekst z gałęzi
        timing["total_s"] = round(time.perf_counter() - t0, 3)
        rep = {"ok": False, "error": f"{type(e).__name__}: {e}"[:400], "timing": timing}
        _write_atomic(out.with_name(out.name + ".failed"), rep["error"])
        print(f"[quick-text] tekst lokalny niedostępny ({rep['error']}) — czekanie na tekst z gałęzi", file=sys.stderr, flush=True)
    _write_atomic(out.with_name(out.name + ".report.json"), json.dumps(rep, ensure_ascii=False))
    return 0


def cmd_compare(a) -> int:
    from .audio_text import wait_for_text
    from .ghbranch import GitHubBranch

    local = json.loads(Path(a.local).read_text(encoding="utf-8"))
    what = "okna szybkiego startu" if a.full else "lokalnego"
    doc, kind, waited = wait_for_text(GitHubBranch.from_env(), a.book, a.batch, a.from_sid, a.wait, full_only=a.full,
                                      poll_s=5.0 if a.full else 1.0)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if doc is None:
        msg = f"zgodność tekstu {what}: brak tekstu joba tekstu po {waited} s — nie sprawdzono"
        rc = 0
    else:
        errs = compare(local, doc)
        n = len(_sents(local))
        if errs:
            msg = f"zgodność tekstu {what} z `{kind}`: ROZBIEŻNOŚĆ ({len(errs)}): " + "; ".join(errs[:3])
            print(f"::error title=Tekst szybkiego startu::{msg[:900]}")
            rc = 1
        else:
            msg = f"zgodność tekstu {what} z `{kind}` (po {waited} s): OK — {n} zdań, sid/text/tokeny identyczne"
            rc = 0
    print(msg)
    if summary:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write(f"- {msg}\n")
    return rc


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="eg_pipeline.quick_text", description="Tekst okna szybkiego startu audio (lokalnie)")
    sub = p.add_subparsers(dest="cmd", required=True)
    lo = sub.add_parser("local", help="okno K zdań od from_sid z cache segmentacji + spaCy (bez torcha)")
    lo.add_argument("--book", type=int, required=True)
    lo.add_argument("--batch", type=int, required=True)
    lo.add_argument("--from-sid", required=True)
    lo.add_argument("--window", type=int, default=8)
    lo.add_argument("--manifest", type=Path, help="manifest książki (z quick-target --save-manifest); brak = z gałęzi")
    lo.add_argument("--cache-dir", type=Path, default=Path("out/book/.cache"))
    lo.add_argument("--out", type=Path, required=True)
    co = sub.add_parser("compare", help="porównaj tekst lokalny z plikiem joba tekstu (gałąź)")
    co.add_argument("--local", type=Path, required=True)
    co.add_argument("--book", type=int, required=True)
    co.add_argument("--batch", type=int, required=True)
    co.add_argument("--from-sid", required=True)
    co.add_argument("--wait", type=float, default=180.0)
    co.add_argument("--full", action="store_true", help="tor H: porównaj tylko z pełnym batches/NNN.json (nie z plikiem częściowym)")
    a = p.parse_args(argv)
    return cmd_local(a) if a.cmd == "local" else cmd_compare(a)


if __name__ == "__main__":
    sys.exit(main())
