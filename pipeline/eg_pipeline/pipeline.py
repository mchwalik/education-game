"""Orkiestracja: fetch -> clean -> (per rozdział: segment -> annotate -> enrich -> paczka rozdziału -> walidacja -> upload rozdziału + manifestu)."""

from __future__ import annotations

import json
import os
import re
import statistics
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import SCHEMA_VERSION, __version__
from .annotate import annotate_sentences, load_spacy
from .clean import CleanBook, clean_book
from .config import LLMConfig, UploadConfig
from .cache import ResponseCache
from .enrich import BookState, ChapterJob, enrich_wave
from .fetch import Fetched, fetch_book
from .llm import BudgetExceeded, LLMClient, ResumableStop, make_client
from .package import build_chapter_package, build_manifest, chapter_filename, dumps, sha256_hex
from .lexicon import Lexicon
from .prompts import prompt_version
from .segment import StanzaSegmenter, segment_chapter
from .timing import StageTimer
from .upload import ApiClient, uuid7
from .verify import CANON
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


class CanonicalMismatch(RuntimeError):
    """Liczby z tekstu/segmentacji różnią się od kanonicznych (A6): inna edycja tekstu albo inna wersja segmentera. Przebieg staje przed wydatkiem."""


class RunIncomplete(RuntimeError):
    """Przebieg przerwany tak, że można go wznowić (limit czasu / anulowana partia); gotowe rozdziały i odpowiedzi modelu są zachowane."""


def _preserved_from_disk(out_dir: Path, text_hash: str) -> dict[int, dict]:
    """Lokalne wznowienie bez API: rozdziały `ready` z poprzedniego manifestu, których plik istnieje, ma ten sam sha256 i `text_hash`."""
    mp = out_dir / "manifest.json"
    if not mp.exists():
        return {}
    try:
        old = json.loads(mp.read_text(encoding="utf-8"))
    except ValueError:
        return {}
    if old.get("book", {}).get("text_hash") != text_hash:
        return {}
    out: dict[int, dict] = {}
    for c in old.get("chapters", []):
        f = out_dir / "chapters" / chapter_filename(c["n"])
        if c.get("status") == "ready" and c.get("package") and c.get("sentence_count") is not None and f.exists():
            data = f.read_bytes()
            if sha256_hex(data) == c["package"]["sha256"]:
                out[c["n"]] = {"sentence_count": c["sentence_count"], "sha256": c["package"]["sha256"], "size": len(data)}
    return out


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


_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


def job_id_from_env() -> str | None:
    """job_id zadania importu z Workera (workflow przekazuje go w EG_JOB_ID); pusty/niepoprawny = None."""
    raw = (os.environ.get("EG_JOB_ID") or "").strip().lower()
    return raw if _UUID_RE.match(raw) else None


def run(
    book_num: int,
    *,
    out_dir: Path,
    mock: bool = False,
    chapters_spec: str | None = None,
    from_chapter: int | None = None,
    reimport: bool = False,
    ignore_canonical: bool = False,
    use_cache: bool | None = None,
    cache_dir: Path | None = None,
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
    ready: dict[int, dict] = {}  # rozdziały gotowe w manifeście (zachowane + zrobione w tym przebiegu)
    processed: list[int] = []
    skipped_ready: list[int] = []
    chapter_sizes: dict[int, int] = {}
    cache: ResponseCache | None = None
    client = None
    error_event_id = uuid7()
    job_id = job_id_from_env()
    cache_path = Path(cache_dir) if cache_dir else out_dir / "llm-cache"
    PROMPT_VERSION = prompt_version(cfg.enrich_mode)  # full: enrich-v3.5, lite: enrich-lite-v5
    lexicon: Lexicon | None = None
    lexicon_path = Path(cfg.lexicon_path) if cfg.lexicon_path else out_dir / "lexicon.json"
    if cfg.enrich_mode == "lite":
        lexicon = Lexicon.load(lexicon_path)
        log(f"[lexicon] {lexicon_path}: {len(lexicon)} znanych glos (lemat|UPOS)")

    def write_raw_samples() -> None:
        """Próbka surowych odpowiedzi modelu (diagnostyka kosztu wyjścia) — osobny plik, trafia do artefaktu przebiegu."""
        samples = getattr(getattr(client, "usage", None), "raw_samples", None) if client is not None else None
        if samples:
            (out_dir / "raw-samples.json").write_text(json.dumps(samples, ensure_ascii=False, indent=2, default=str), encoding="utf-8")

    def partial_report(extra: dict) -> dict:
        rep = {"book_id": book_id, "job_id": job_id, "mock": mock, "chapters_ready": sorted(ready), "chapters_processed": processed,
               "chapters_skipped_ready": skipped_ready, "enrich_mode": cfg.enrich_mode, "warnings": warnings, **extra}
        if lexicon is not None:
            rep["lexicon"] = lexicon_report()
        if client is not None and getattr(client, "usage", None) is not None:
            rep["llm"] = client.usage.report(cfg, client.mode, mock)
            rep["budget"] = {"limit_tokens": cfg.token_budget, "used_tokens": client.usage.total}
        if cache is not None:
            rep["cache"] = {"hits": cache.hits, "writes": cache.writes, "truncated_hits": cache.truncated_hits, "dir": str(cache.dir)}
        return rep

    def lexicon_report() -> dict:
        return {"path": str(lexicon_path), "known_before": lexicon.loaded, "added": lexicon.added, "total": len(lexicon)}

    try:
        client = llm or make_client(cfg, mock, state_dir=cache_path / "batches")
        if (cfg.run_deadline_seconds or 0) > 0 and not mock:
            client.deadline = time.monotonic() + cfg.run_deadline_seconds  # type: ignore[attr-defined]
        if use_cache if use_cache is not None else not mock:
            # sól = wersja promptu + ustawienia myślenia/effort: odpowiedzi z różnych ustawień się nie mieszają
            tag = getattr(client, "settings_tag", "") or ""
            cache = ResponseCache(cache_path, client.model_name, salt=PROMPT_VERSION + (f"|{tag}" if tag else ""))
        with timer.stage("fetch"):
            if source_file:
                fetched = None
                raw = Path(source_file).read_bytes()
            else:
                src_cache = out_dir / ".cache" / f"{book_num}.txt"
                if src_cache.exists():
                    raw = src_cache.read_bytes()
                    fetched = None
                    log(f"[fetch] z cache: {src_cache}")
                else:
                    fetched = fetch_book(book_num, http)
                    raw = fetched.content
                    src_cache.parent.mkdir(parents=True, exist_ok=True)
                    src_cache.write_bytes(raw)
                    log(f"[fetch] {fetched.url} ({len(raw)} B)")
        with timer.stage("clean"):
            clean: CleanBook = clean_book(raw)
        warnings += clean.warnings
        total = len(clean.chapters)
        chosen = parse_chapters(chapters_spec, total)
        if from_chapter is not None:
            if not 1 <= from_chapter <= total:
                raise ValueError(f"--from-chapter poza zakresem 1..{total}: {from_chapter}")
            chosen = [n for n in chosen if n >= from_chapter]
        log(f"[clean] {total} rozdziałów, {clean.paragraph_count} akapitów; do przetworzenia: {chosen}")

        # --- A6: liczby kanoniczne w KAŻDYM przebiegu, zanim cokolwiek zostanie wysłane lub opłacone -------------------------
        with timer.stage("load_models"):
            segmenter = segmenter or StanzaSegmenter()
            nlp = nlp or load_spacy()
        recs_by_ch: dict[int, list] = {}
        canon = CANON.get(str(book_num))
        if canon and not ignore_canonical:
            got = {"chapters": total, "paragraphs": clean.paragraph_count}
            bad = {k: (got[k], canon[k]) for k in got if got[k] != canon[k]}
            if bad:
                raise CanonicalMismatch(f"liczby kanoniczne (rozdziały/akapity) różnią się: {bad} (otrzymano, kanoniczne)")
            with timer.stage("segment"):
                for n in range(1, total + 1):
                    recs_by_ch[n] = segment_chapter(clean.chapters[n - 1], segmenter)
            sent_total = sum(len(r) for r in recs_by_ch.values())
            if sent_total != canon["sentences"]:
                raise CanonicalMismatch(f"liczba zdań {sent_total} != kanoniczna {canon['sentences']} (inna edycja tekstu albo wersja segmentera)")
            log(f"[canonical] zgodne: {total} rozdziałów, {clean.paragraph_count} akapitów, {sent_total} zdań")
        elif canon:
            warnings.append("pominięto kontrolę liczb kanonicznych (--ignore-canonical)")
        else:
            warnings.append(f"brak liczb kanonicznych dla {book_id} — kontrola pominięta")

        # --- start + stan już gotowych rozdziałów (A5/wznowienie) -----------------------------------------------------------
        api_ready: dict[int, dict] = {}
        if api:
            resp = api.post_status(book_id, "started", job_id=job_id, chapters_total=total, title=clean.title, author=clean.author,
                                   text_hash=clean.text_hash, schema_version=SCHEMA_VERSION, include_ready_chapters=True)
            for c in (resp or {}).get("ready_chapters", []) or []:
                if c.get("sentence_count") is not None:
                    api_ready[c["n"]] = {"sentence_count": c["sentence_count"], "sha256": c["sha256"], "size": c["size"]}
            preserved_all = api_ready
        else:
            preserved_all = _preserved_from_disk(out_dir, clean.text_hash)
        todo = [n for n in chosen if reimport or n not in preserved_all]
        skipped_ready = [n for n in chosen if n not in todo]
        # gotowe rozdziały zostają w manifeście (API odrzuca manifest, który je cofa); regenerowane są podmieniane po zatwierdzeniu
        for n, e in preserved_all.items():
            if not 1 <= n <= total:
                continue
            if n not in todo and n in recs_by_ch and len(recs_by_ch[n]) != e["sentence_count"]:
                raise CanonicalMismatch(f"rozdział {n}: gotowa wersja ma {e['sentence_count']} zdań, segmentacja daje {len(recs_by_ch[n])}")
            ready[n] = dict(e)
        if skipped_ready:
            log(f"[resume] pomijam gotowe rozdziały: {skipped_ready}")

        sources = _source_dict(book_num, fetched)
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

        manifest = write_manifest(None)  # lista rozdziałów od razu (gotowe zachowane, reszta `pending`), zanim ruszy pierwszy rozdział
        validation = ("nie uruchomiono", [])

        # --- fale: kilka rozdziałów w JEDNYM wywołaniu modelu (batch: jedna partia na falę, nie ≥2 kolejne na rozdział) --------
        per_wave = cfg.chapters_per_wave or (len(todo) if client.mode == "batch" else 1)
        per_wave = max(1, per_wave)
        for w0 in range(0, len(todo), per_wave):
            wave = todo[w0 : w0 + per_wave]
            jobs: list[ChapterJob] = []
            for ch_no in wave:
                chapter = clean.chapters[ch_no - 1]
                with timer.stage("segment", ch_no):
                    recs = recs_by_ch.get(ch_no) or segment_chapter(chapter, segmenter)
                with timer.stage("annotate", ch_no):
                    sents = annotate_sentences(recs, book_num, nlp)
                jobs.append(ChapterJob(ch_no, sents, BookState(), {s.sentence_id: s for s in sents}))
            with timer.stage("enrich"):
                enrich_wave(jobs, client, cfg, cache, nlp, lexicon)
            if lexicon is not None:
                lexicon.save(lexicon_path)  # po każdej fali: kolejne rozdziały (i przebiegi) nie płacą drugi raz za te same glosy
            for job in jobs:
                ch_no, sents, state = job.chapter, job.sents, job.state
                chapter = clean.chapters[ch_no - 1]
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
                processed.append(ch_no)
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
            "job_id": job_id,
            "mock": mock,
            "chapters_requested": chosen,
            "chapters_total": total,
            "chapters_processed": processed,
            "chapters_skipped_ready": skipped_ready,
            "chapters_ready": sorted(ready),
            "counts": {"sentences": sentence_total, "paragraphs_processed": sum(len(clean.chapters[n - 1].paragraphs) for n in processed),
                       "phrases": phrase_total, "games": game_totals},
            "chapter_bytes": _size_stats(chapter_sizes, len(dumps(manifest))),
            "schema_validation": {"status": validation[0], "errors": validation[1]},
            "timing": {**timer.as_dict(), "wall_total_s": round(time.perf_counter() - t_all, 3)},
            "llm": client.usage.report(cfg, client.mode, mock),
            "budget": {"limit_tokens": cfg.token_budget, "used_tokens": client.usage.total},
            "model": {"name": client.model_name, "version": client.model_version},
            "prompt_version": PROMPT_VERSION,
            "enrich_mode": cfg.enrich_mode,
            "warnings": warnings,
        }
        if lexicon is not None:
            report["lexicon"] = lexicon_report()
        if cache is not None:
            report["cache"] = {"hits": cache.hits, "writes": cache.writes, "truncated_hits": cache.truncated_hits, "dir": str(cache.dir)}
        (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        write_raw_samples()
        return RunResult(manifest, report, out_dir)
    except Exception as e:
        incomplete = isinstance(e, ResumableStop)
        missing = [n for n in range(1, len(clean.chapters) + 1) if n not in ready] if "clean" in locals() else []
        extra: dict = {"error": f"{type(e).__name__}: {e}"[:500]}
        if isinstance(e, BudgetExceeded):
            extra["budget_stop"] = e.report()
        if incomplete:
            extra.update({"incomplete": True, "resume": {"next_chapter": missing[0] if missing else None, "missing_chapters": missing,
                          "how": "uruchom ponownie ten sam przebieg (gotowe rozdziały i odpowiedzi modelu są zachowane); "
                                 "--from-chapter N pomija wcześniejsze"}})
        msg = (("PRZERWANO DO WZNOWIENIA: " if incomplete else "") + f"{type(e).__name__}: {e}")[:500]
        (out_dir / "report.json").write_text(json.dumps(partial_report(extra), ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            write_raw_samples()
        except Exception:  # noqa: BLE001
            pass
        if api:
            try:
                api.post_status(book_id, "error", job_id=job_id, message=msg, event_id=error_event_id)
                (out_dir / ".error_reported").write_text(msg, encoding="utf-8")  # workflow nie dubluje błędu
            except Exception as e2:  # noqa: BLE001
                log(f"[upload] nie udało się zgłosić błędu do API: {e2}")
        if incomplete:
            raise RunIncomplete(msg) from e
        raise
