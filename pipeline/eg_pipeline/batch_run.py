"""Przebieg w trybie batchy (`run --batches 3-4`): fetch -> clean -> segmentacja CAŁEJ książki (granice batchy) ->
dla każdego wybranego batcha: annotate fragmentów rozdziałów -> enrich (jedno wywołanie na batch: słownik glos + zdania + gry)
-> batches/NNN.json (fragmenty rozdziałów w formacie paczki rozdziału) -> walidacja -> manifest (status ready).

Kontekst pierwszej porcji batcha = ostatnie zdania poprzedniego batcha (`CONTEXT_BEFORE`). Słownik glos (tryb lite) jest
wspólny dla książki (`EG_LEXICON_PATH`; w workflow pobierany z gałęzi i dopisywany po każdym batchu). Gry liczone per batch
(gęstość jak w trybie rozdziałów, przydział między fragmenty proporcjonalny do liczby zdań).
Z `sink` (GitHubBranch) manifest na gałęzi dostaje `processing` na starcie, `ready` po zapisaniu pliku batcha, a przy błędzie
niedokończone batche wracają do `pending`.
"""

from __future__ import annotations

import json
import statistics
import sys
import time
from pathlib import Path

from . import SCHEMA_VERSION, __version__
from .annotate import annotate_sentences, load_spacy
from .batches import (FIRST_SENTENCES, TARGET_SENTENCES, batch_filename, batch_ranges, check_plan, games_for_batch, games_split,
                      paragraph_units, parse_batches, plan_batches, set_status, with_batches)
from .cache import ResponseCache
from .clean import clean_book
from .config import LLMConfig
from .enrich import CONTEXT_BEFORE, BookState, ChapterJob, enrich_wave
from .fetch import fetch_book
from .ghbranch import book_path, merge_lexicon
from .lexicon import Lexicon
from .llm import BudgetExceeded, LLMClient, ResumableStop, make_client
from .package import build_chapter_package, build_manifest, dumps, sha256_hex
from .prompts import prompt_version
from .segment import StanzaSegmenter, load_segment_cache, save_segment_cache, segment_chapter
from .timing import StageTimer
from .validate import validate_batch_file, validate_batch_manifest
from .verify import CANON


class BatchPlanMismatch(RuntimeError):
    """Granice batchy z manifestu (ten sam text_hash) nie pasują do bieżącej segmentacji — inna wersja segmentera."""


def _load_source(book_num: int, out_dir: Path, source_file: Path | None, http, log):
    if source_file:
        return None, Path(source_file).read_bytes()
    src_cache = out_dir / ".cache" / f"{book_num}.txt"
    if src_cache.exists():
        log(f"[fetch] z cache: {src_cache}")
        return None, src_cache.read_bytes()
    fetched = fetch_book(book_num, http)
    src_cache.parent.mkdir(parents=True, exist_ok=True)
    src_cache.write_bytes(fetched.content)
    log(f"[fetch] {fetched.url} ({len(fetched.content)} B)")
    return fetched, fetched.content


def _preload_models_async(log) -> None:
    """Ładuje w wątku tła model align (ctx, tryb lite) i model gry 4 — oba leniwe singletony; błąd = ładowanie w miejscu użycia."""
    import threading

    def work():
        t0 = time.perf_counter()
        try:
            from .align import get_aligner
            from .validators import default_fit_scorer

            get_aligner()
            default_fit_scorer()
            log(f"[preload] modele align i gry 4 gotowe w tle po {time.perf_counter() - t0:.1f} s")
        except Exception as e:  # noqa: BLE001 — brak pakietu/sieci: model załaduje się (albo nie) przy pierwszym użyciu
            log(f"[preload] pominięto: {type(e).__name__}")

    threading.Thread(target=work, name="eg-preload", daemon=True).start()


def _plan_only(b: dict) -> dict:
    return {k: b[k] for k in ("n", "first_sid", "last_sid", "sentences", "chapters")}


def run_batches(
    book_num: int,
    *,
    out_dir: Path,
    batches_spec: str | None,
    mock: bool = False,
    ignore_canonical: bool = False,
    use_cache: bool | None = None,
    cache_dir: Path | None = None,
    source_file: Path | None = None,
    llm: LLMClient | None = None,
    llm_cfg: LLMConfig | None = None,
    sink=None,
    http=None,
    segmenter=None,
    nlp=None,
    log=None,
    target: int = TARGET_SENTENCES,
    first: int = FIRST_SENTENCES,
    preload_models: bool = True,
):
    from .pipeline import CanonicalMismatch, RunIncomplete, RunResult, _source_dict, job_id_from_env

    log = log or (lambda m: print(m, file=sys.stderr, flush=True))
    timer = StageTimer()
    cfg = llm_cfg or LLMConfig()
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "batches").mkdir(parents=True, exist_ok=True)
    book_id = f"gutenberg:{book_num}"
    t_all = time.perf_counter()
    PROMPT_VERSION = prompt_version(cfg.enrich_mode)
    warnings: list[str] = []
    done: list[int] = []
    wanted: list[int] = []
    sizes: dict[int, int] = {}
    batch_timing: dict[str, float] = {}
    client = cache = lexicon = None
    cache_path = Path(cache_dir) if cache_dir else out_dir / "llm-cache"
    lexicon_path = Path(cfg.lexicon_path) if cfg.lexicon_path else out_dir / "lexicon.json"
    manifest_path = book_path(book_num, "manifest.json")
    local_manifest: dict | None = None

    def pick_base(remote: dict | None) -> dict:
        """Manifest z gałęzi, jeśli dotyczy tego samego tekstu i ma batche; inaczej lokalny (granice z tego przebiegu)."""
        if remote and remote.get("book", {}).get("text_hash") == local_manifest["book"]["text_hash"] and remote.get("batches"):
            return remote
        return json.loads(json.dumps(local_manifest))

    def sync(ns: list[int], status: str, only_from: tuple[str, ...] | None, msg: str) -> None:
        set_status(local_manifest, ns, status, only_from)
        write_local()
        if sink is None:
            return

        def fn(remote):
            m = pick_base(remote)
            set_status(m, ns, status, only_from)
            m["provenance"] = local_manifest["provenance"]
            return m

        with timer.stage("upload"):
            sink.update_json(manifest_path, fn, msg)

    def write_local() -> None:
        st, errs = validate_batch_manifest(local_manifest)
        if st == "błędy":
            raise RuntimeError("manifest batchy niezgodny z kontraktem: " + "; ".join(errs[:5]))
        (out_dir / "manifest.json").write_bytes(dumps(local_manifest))

    try:
        client = llm or make_client(cfg, mock, state_dir=cache_path / "batches")
        if (cfg.run_deadline_seconds or 0) > 0 and not mock:
            client.deadline = time.monotonic() + cfg.run_deadline_seconds  # type: ignore[attr-defined]
        if use_cache if use_cache is not None else not mock:
            cache = ResponseCache(cache_path, client.model_name, salt=PROMPT_VERSION)
        if cfg.enrich_mode == "lite":
            lexicon = Lexicon.load(lexicon_path)
            log(f"[lexicon] {lexicon_path}: {len(lexicon)} znanych glos (lemat|UPOS)")
        with timer.stage("fetch"):
            fetched, raw = _load_source(book_num, out_dir, source_file, http, log)
        with timer.stage("clean"):
            clean = clean_book(raw)
        warnings += clean.warnings
        total_ch = len(clean.chapters)
        # modele align i gry 4 ładują się w tle (ok. 20 s), równolegle z segmentacją i zapytaniami do modelu językowego
        if preload_models and not mock and llm is None:
            _preload_models_async(log)
        # segmentacja całej książki: z cache (ten sam tekst i segmenter) albo stanza (ok. 20 s) — tylko przy prawdziwym
        # segmenterze (wstrzyknięta atrapa w testach liczy zawsze)
        seg_cache_dir = out_dir / ".cache"
        recs_by_ch = load_segment_cache(seg_cache_dir, clean.text_hash) if segmenter is None else None
        with timer.stage("load_models"):
            if recs_by_ch is None:
                segmenter = segmenter or StanzaSegmenter()
            nlp = nlp or load_spacy()
        with timer.stage("segment"):
            if recs_by_ch is None:
                recs_by_ch = {c.n: segment_chapter(c, segmenter) for c in clean.chapters}
                if isinstance(segmenter, StanzaSegmenter):
                    save_segment_cache(seg_cache_dir, clean.text_hash, recs_by_ch)
            else:
                log(f"[segment] z cache ({sum(len(r) for r in recs_by_ch.values())} zdań)")
        sent_total = sum(len(r) for r in recs_by_ch.values())
        canon = CANON.get(str(book_num))
        if canon and not ignore_canonical:
            got = {"chapters": total_ch, "paragraphs": clean.paragraph_count, "sentences": sent_total}
            bad = {k: (got[k], canon[k]) for k in got if got[k] != canon[k]}
            if bad:
                raise CanonicalMismatch(f"liczby kanoniczne różnią się: {bad} (otrzymano, kanoniczne)")
        elif canon:
            warnings.append("pominięto kontrolę liczb kanonicznych (--ignore-canonical)")
        else:
            warnings.append(f"brak liczb kanonicznych dla {book_id} — kontrola pominięta")

        # --- granice batchy: z manifestu (ten sam text_hash) albo wyliczone -------------------------------------------------
        units = paragraph_units(recs_by_ch, book_num)
        plan = plan_batches(units, target, first, warnings=warnings)
        if sink is not None:
            with timer.stage("upload"):
                prev, _sha = sink.get_json(manifest_path)
        else:
            mp = out_dir / "manifest.json"
            prev = json.loads(mp.read_text(encoding="utf-8")) if mp.exists() else None
        reused = bool(prev and prev.get("book", {}).get("text_hash") == clean.text_hash and prev.get("batches"))
        if reused:
            errs = check_plan(prev["batches"], units)
            if errs:
                raise BatchPlanMismatch("granice batchy z manifestu nie pasują do segmentacji: " + "; ".join(errs[:3]))
            if [_plan_only(b) for b in prev["batches"]] != [_plan_only(b) for b in plan]:
                warnings.append("granice batchy wzięte z manifestu (ten sam text_hash) — różnią się od wyliczonych teraz")
            plan = [dict(b) for b in prev["batches"]]
            target = prev.get("batching", {}).get("target_sentences", target)
            first = prev.get("batching", {}).get("first_sentences", first)
        base = (prev if reused else None) or build_manifest(
            gutenberg_id=book_num, clean=clean, source=_source_dict(book_num, fetched), ready={},
            model_name=client.model_name, model_version=client.model_version, prompt_version=PROMPT_VERSION)
        local_manifest = with_batches(
            {k: v for k, v in base.items() if k not in ("batching", "batches", "batches_total", "batches_ready", "progress_pct")},
            plan, target, first)
        local_manifest["provenance"] = build_manifest(
            gutenberg_id=book_num, clean=clean, source=_source_dict(book_num, fetched), ready={},
            model_name=client.model_name, model_version=client.model_version, prompt_version=PROMPT_VERSION)["provenance"]
        wanted = parse_batches(batches_spec, len(plan))
        log(f"[batches] {len(plan)} batchy ({'z manifestu' if reused else 'wyliczone'}); do przetworzenia: {wanted}")
        sync(wanted, "processing", ("pending",), f"książka {book_num}: batche {batches_spec or 'wszystkie'} -> processing")

        recs_in_order = [r for ch in sorted(recs_by_ch) for r in recs_by_ch[ch]]
        ranges = batch_ranges(plan, recs_in_order, book_num)
        game_totals: dict[str, int] = {}
        phrase_total = sentence_done = 0
        for n in wanted:
            t0 = time.perf_counter()
            a, z = ranges[n]
            recs = recs_in_order[a:z]
            lead = [r.text for r in recs_in_order[max(0, a - CONTEXT_BEFORE):a]]
            frags: list[tuple[int, list]] = []
            for r in recs:
                if not frags or frags[-1][0] != r.chapter:
                    frags.append((r.chapter, []))
                frags[-1][1].append(r)
            g_total = games_for_batch(cfg.games_per_chapter, len(recs), sent_total, total_ch)
            g_split = games_split(g_total, [len(f[1]) for f in frags])
            jobs: list[ChapterJob] = []
            for k, ((ch, frecs), g) in enumerate(zip(frags, g_split)):
                with timer.stage("annotate", n):
                    sents = annotate_sentences(frecs, book_num, nlp)
                jobs.append(ChapterJob(ch, sents, BookState(), {s.sentence_id: s for s in sents},
                                       lead=lead if k == 0 else None, games=g))
            with timer.stage("enrich"):
                enrich_wave(jobs, client, cfg, cache, nlp, lexicon)
            if lexicon is not None:
                lexicon.save(lexicon_path)
            parts = []
            for job in jobs:
                warnings += job.state.warnings
                with timer.stage("package", n):
                    pkg = build_chapter_package(
                        gutenberg_id=book_num, chapter_no=job.chapter, chapter_title=clean.chapters[job.chapter - 1].title,
                        text_hash=clean.text_hash, sentences=job.sents, state=job.state, model_name=client.model_name,
                        model_version=client.model_version, prompt_version=PROMPT_VERSION)
                parts.append(pkg)
                phrase_total += len(pkg["phrases"])
                for gname, items in pkg["games"].items():
                    game_totals[gname] = game_totals.get(gname, 0) + len(items)
            doc = {"schema_version": SCHEMA_VERSION, "book_id": book_id, "text_hash": clean.text_hash, "batch": n, "chapters": parts}
            with timer.stage("validate", n):
                st, errs = validate_batch_file(doc, local_manifest)
            if st == "błędy":
                raise RuntimeError(f"batch {n} niezgodny z kontraktem: " + "; ".join(errs[:5]))
            data = dumps(doc)
            (out_dir / "batches" / batch_filename(n)).write_bytes(data)
            sizes[n] = len(data)
            if sink is not None:
                with timer.stage("upload", n):
                    sink.put_file(book_path(book_num, "batches", batch_filename(n)), data,
                                  f"książka {book_num}: batch {n} ({len(recs)} zdań, sha256 {sha256_hex(data)[:12]})")
                    if lexicon is not None:
                        sink.update_json(book_path(book_num, "meta", "lexicon.json"), lambda cur: merge_lexicon(cur, lexicon.to_dict()),
                                         f"książka {book_num}, batch {n}: słownik glos")
            sync([n], "ready", None, f"książka {book_num}: batch {n} ready")
            done.append(n)
            sentence_done += len(recs)
            batch_timing[str(n)] = round(time.perf_counter() - t0, 3)
            log(f"[batch {n}] {len(recs)} zdań, rozdziały {[f[0] for f in frags]}, gry {g_total}, plik {len(data)} B")

        vals = sorted(b["sentences"] for b in plan)
        report = {
            "pipeline_version": __version__, "book_id": book_id, "job_id": job_id_from_env(), "mock": mock, "mode": "batches",
            "batches_requested": wanted, "batches_processed": done, "batches_total": len(plan),
            "plan": {"reused_from_manifest": reused, "target_sentences": target, "first_sentences": first,
                     "sizes": [b["sentences"] for b in plan], "min": vals[0], "median": statistics.median(vals), "max": vals[-1],
                     "split_chapters": sum(1 for b in plan if len(b["chapters"]) > 1)},
            "progress_pct": local_manifest["progress_pct"],
            "counts": {"sentences": sentence_done, "phrases": phrase_total, "games": game_totals},
            "batch_bytes": {str(k): v for k, v in sorted(sizes.items())},
            "timing": {**timer.as_dict(), "per_batch_s": batch_timing, "wall_total_s": round(time.perf_counter() - t_all, 3)},
            "llm": client.usage.report(cfg, client.mode, mock),
            "budget": {"limit_tokens": cfg.token_budget, "used_tokens": client.usage.total},
            "model": {"name": client.model_name, "version": client.model_version},
            "prompt_version": PROMPT_VERSION, "enrich_mode": cfg.enrich_mode, "warnings": warnings,
            "schema_validation": {"status": "ok", "errors": []},
        }
        if lexicon is not None:
            report["lexicon"] = {"path": str(lexicon_path), "known_before": lexicon.loaded, "added": lexicon.added, "total": len(lexicon)}
        if cache is not None:
            report["cache"] = {"hits": cache.hits, "writes": cache.writes, "truncated_hits": cache.truncated_hits, "dir": str(cache.dir)}
        (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        return RunResult(local_manifest, report, out_dir)
    except Exception as e:
        rest = [n for n in wanted if n not in done]
        if local_manifest is not None and rest:
            try:
                sync(rest, "pending", ("processing",), f"książka {book_num}: batche {rest} -> pending (błąd przebiegu)")
            except Exception as e2:  # noqa: BLE001
                log(f"[batches] nie udało się cofnąć statusu processing: {e2}")
        extra = {"error": f"{type(e).__name__}: {e}"[:500], "mode": "batches", "batches_requested": wanted, "batches_processed": done,
                 "warnings": warnings}
        if isinstance(e, BudgetExceeded):
            extra["budget_stop"] = e.report()
        if client is not None and getattr(client, "usage", None) is not None:
            extra["llm"] = client.usage.report(cfg, client.mode, mock)
        (out_dir / "report.json").write_text(json.dumps({"book_id": book_id, "mock": mock, **extra}, ensure_ascii=False, indent=2),
                                             encoding="utf-8")
        if isinstance(e, ResumableStop):
            raise RunIncomplete(str(e)[:500]) from e
        raise
