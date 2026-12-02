"""Orkiestracja: fetch -> clean -> (per rozdział: segment -> annotate -> enrich -> paczka rozdziału -> walidacja -> upload rozdziału + manifestu)."""

from __future__ import annotations

import json
import statistics
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import SCHEMA_VERSION, __version__
from .annotate import annotate_sentences, load_spacy
from .clean import CleanBook, clean_book
from .config import LLMConfig, UploadConfig
from .enrich import BookState, enrich_chapter
from .fetch import Fetched, fetch_book
from .llm import LLMClient, make_client
from .package import build_chapter_package, build_manifest, chapter_filename, dumps, sha256_hex
from .prompts import PROMPT_VERSION
from .segment import StanzaSegmenter, segment_chapter
from .timing import StageTimer
from .upload import ApiClient
from .validate import check_against_manifest, validate_chapter_package, validate_manifest


def parse_chapters(spec: str | None, total: int) -> list[int]:
    if not spec:
        return list(range(1, total + 1))
    out: set[int] = set()
    for part in spec.split(","):
        part = part.strip()
        if "-" in part:
            a, b = part.split("-", 1)
            out.update(range(int(a), int(b) + 1))
        elif part:
            out.add(int(part))
    bad = [n for n in out if not 1 <= n <= total]
    if bad:
        raise ValueError(f"rozdziały poza zakresem 1..{total}: {sorted(bad)}")
    return sorted(out)


def _size_stats(sizes: dict[int, int], manifest_size: int) -> dict:
    """Rozmiary paczek rozdziałów (bajty): min / mediana / max / suma + rozmiar manifestu; `by_chapter` do wglądu."""
    if not sizes:
        return {"count": 0, "manifest": manifest_size}
    vals = sorted(sizes.values())
    return {
        "count": len(vals), "min": vals[0], "median": statistics.median(vals), "max": vals[-1], "total": sum(vals),
        "manifest": manifest_size, "by_chapter": {str(n): v for n, v in sorted(sizes.items())},
    }


@dataclass
class RunResult:
    manifest: dict
    report: dict
    out_dir: Path


def _source_dict(book_num: int, f: Fetched | None) -> dict:
    s: dict = {"type": "gutenberg", "id": book_num}
    if f is not None:
        s.update({"repo": f.repo, "file": f.filename, "url": f.url})
    return s


def run(
    book_num: int,
    *,
    out_dir: Path,
    mock: bool = False,
    chapters_spec: str | None = None,
    upload: bool = False,
    source_file: Path | None = None,
    llm: LLMClient | None = None,
    llm_cfg: LLMConfig | None = None,
    api: ApiClient | None = None,
    http=None,
    segmenter=None,
    nlp=None,
    log=None,
) -> RunResult:
    log = log or (lambda m: print(m, file=sys.stderr, flush=True))
    timer = StageTimer()
    cfg = llm_cfg or LLMConfig()
    out_dir.mkdir(parents=True, exist_ok=True)
    book_id = f"gutenberg:{book_num}"
    t_all = time.perf_counter()
    if upload and api is None:
        api = ApiClient(UploadConfig())
    warnings: list[str] = []
    try:
        client = llm or make_client(cfg, mock)
        with timer.stage("fetch"):
            if source_file:
                fetched = None
                raw = Path(source_file).read_bytes()
            else:
                cache = out_dir / ".cache" / f"{book_num}.txt"
                if cache.exists():
                    raw = cache.read_bytes()
                    fetched = None
                    log(f"[fetch] z cache: {cache}")
                else:
                    fetched = fetch_book(book_num, http)
                    raw = fetched.content
                    cache.parent.mkdir(parents=True, exist_ok=True)
                    cache.write_bytes(raw)
                    log(f"[fetch] {fetched.url} ({len(raw)} B)")
        with timer.stage("clean"):
            clean: CleanBook = clean_book(raw)
        warnings += clean.warnings
        total = len(clean.chapters)
        chosen = parse_chapters(chapters_spec, total)
        log(f"[clean] {total} rozdziałów, {clean.paragraph_count} akapitów; do przetworzenia: {chosen}")
        if api:
            api.post_status(book_id, "started", chapters_total=total, title=clean.title, author=clean.author,
                            text_hash=clean.text_hash, schema_version=SCHEMA_VERSION)
        with timer.stage("load_models"):
            segmenter = segmenter or StanzaSegmenter()
            nlp = nlp or load_spacy()
        sources = _source_dict(book_num, fetched)
        ready: dict[int, dict] = {}
        chapter_sizes: dict[int, int] = {}
        sentence_total = phrase_total = 0
        game_totals: dict[str, int] = {}
        chapters_dir = out_dir / "chapters"
        chapters_dir.mkdir(parents=True, exist_ok=True)

        def manifest_now() -> dict:
            return build_manifest(
                gutenberg_id=book_num, clean=clean, source=sources, ready=ready,
                model_name=client.model_name, model_version=client.model_version, prompt_version=PROMPT_VERSION,
            )

        def write_manifest(ch_no: int | None) -> dict:
            """Waliduje, zapisuje na dysk i (gdy upload) wysyła manifest. Rozdział ZAWSZE idzie do API przed manifestem."""
            with timer.stage("package", ch_no):
                m = manifest_now()
                data = dumps(m)
            with timer.stage("validate", ch_no):
                status, errs = validate_manifest(m)
            if status == "błędy":
                raise RuntimeError("manifest niezgodny z kontraktem: " + "; ".join(errs[:5]))
            (out_dir / "manifest.json").write_bytes(data)
            if api:
                with timer.stage("upload", ch_no):
                    api.put_manifest(book_id, data, sha256_hex(data))
            return m

        manifest = write_manifest(None)  # lista rozdziałów od razu (wszystkie `pending`), zanim ruszy pierwszy rozdział
        validation = ("nie uruchomiono", [])
        for ch_no in chosen:
            chapter = clean.chapters[ch_no - 1]
            with timer.stage("segment", ch_no):
                recs = segment_chapter(chapter, segmenter)
            with timer.stage("annotate", ch_no):
                sents = annotate_sentences(recs, book_num, nlp)
            by_id = {s.sentence_id: s for s in sents}  # walidatory gier widzą tylko zdania tego rozdziału
            state = BookState()  # świeży stan na rozdział: frazy, indeksy `ph` i gry są lokalne dla paczki rozdziału
            with timer.stage("enrich", ch_no):
                enrich_chapter(sents, ch_no, client, cfg, state, by_id)
            warnings += state.warnings
            with timer.stage("package", ch_no):
                pkg = build_chapter_package(
                    gutenberg_id=book_num, chapter_no=ch_no, chapter_title=chapter.title, text_hash=clean.text_hash,
                    sentences=sents, state=state, model_name=client.model_name, model_version=client.model_version,
                    prompt_version=PROMPT_VERSION,
                )
                data = dumps(pkg)
            with timer.stage("validate", ch_no):
                validation = validate_chapter_package(pkg)
                cross = check_against_manifest(manifest, pkg)
            if validation[0] == "błędy" or cross:
                raise RuntimeError(f"rozdział {ch_no} niezgodny z kontraktem: " + "; ".join((validation[1] + cross)[:5]))
            (chapters_dir / chapter_filename(ch_no)).write_bytes(data)
            sha = sha256_hex(data)
            if api:
                with timer.stage("upload", ch_no):
                    api.put_chapter(book_id, ch_no, data, sha, clean.text_hash, SCHEMA_VERSION)
            ready[ch_no] = {"sentence_count": len(sents), "sha256": sha, "size": len(data)}
            chapter_sizes[ch_no] = len(data)
            sentence_total += len(sents)
            phrase_total += len(pkg["phrases"])
            for g, items in pkg["games"].items():
                game_totals[g] = game_totals.get(g, 0) + len(items)
            manifest = write_manifest(ch_no)
            log(f"[chapter {ch_no}] {len(sents)} zdań, paczka {len(data)} B, walidacja: {validation[0]}")
        report = {
            "pipeline_version": __version__,
            "book_id": book_id,
            "mock": mock,
            "chapters_requested": chosen,
            "chapters_total": total,
            "counts": {"sentences": sentence_total, "paragraphs_processed": sum(len(clean.chapters[n - 1].paragraphs) for n in chosen),
                       "phrases": phrase_total, "games": game_totals},
            "chapter_bytes": _size_stats(chapter_sizes, len(dumps(manifest))),
            "schema_validation": {"status": validation[0], "errors": validation[1]},
            "timing": {**timer.as_dict(), "wall_total_s": round(time.perf_counter() - t_all, 3)},
            "llm": client.usage.report(cfg, client.mode, mock),
            "model": {"name": client.model_name, "version": client.model_version},
            "prompt_version": PROMPT_VERSION,
            "warnings": warnings,
        }
        (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return RunResult(manifest, report, out_dir)
    except Exception as e:
        msg = f"{type(e).__name__}: {e}"[:500]
        (out_dir / "report.json").write_text(json.dumps({"error": msg, "book_id": book_id}, ensure_ascii=False), encoding="utf-8")
        if api:
            try:
                api.post_status(book_id, "error", message=msg)
                (out_dir / ".error_reported").write_text(msg, encoding="utf-8")  # workflow nie dubluje błędu
            except Exception as e2:  # noqa: BLE001
                log(f"[upload] nie udało się zgłosić błędu do API: {e2}")
        raise
