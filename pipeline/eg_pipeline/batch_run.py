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
import math
import statistics
import sys
import time
from pathlib import Path

from . import SCHEMA_VERSION, __version__
from .annotate import annotate_sentences, load_spacy
from .batches import (FIRST_SENTENCES, TAIL_EXTRA, TARGET_SENTENCES, TEXT_WINDOW, TOLERANCE, batch_filename, batch_partial_filename, batch_ranges,
                      check_plan, games_for_batch, games_split, paragraph_units, parse_batches, plan_batches, set_status, with_batches)
from .cache import ResponseCache
from .clean import clean_book
from .config import LLMConfig
from .daily import run_daily
from .enrich import CONTEXT_BEFORE, BookState, ChapterJob, enrich_wave
from .fetch import fetch_book
from .ghbranch import book_path, merge_lexicon
from .lexicon import Lexicon
from .llm import BudgetExceeded, LLMClient, ResumableStop, make_client
from .package import build_chapter_package, build_manifest, dumps, sha256_hex
from .prompts import prompt_version
from .quick_text import en_window_doc
from .segment import StanzaSegmenter, load_segment_cache, save_segment_cache, segment_chapter
from .timing import StageTimer
from .validate import validate_batch_file, validate_batch_manifest, validate_batch_partial
from .verify import CANON

EN_WINDOW_MIN = 8  # plik EN obejmuje co najmniej tyle zdań, ile szybki start audio (EG_AUDIO_QUICK_SENTENCES = 8)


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
    """Ładuje w wątkach tła model align (ctx, tryb lite) i model gry 4 — oba leniwe singletony; błąd = ładowanie w miejscu użycia.
    Od 03.12.2026 (tor G): dwa wątki naraz — w trybie batchy workflow nie przywraca cache Hugging Face, więc modele są
    pobierane z Hub (align 1,1 GB, gra 4 0,34 GB) równolegle z segmentacją i zapytaniami do modelu językowego."""
    import threading

    def work(name, fn):
        t0 = time.perf_counter()
        try:
            fn()
            log(f"[preload] model {name} gotowy w tle po {time.perf_counter() - t0:.1f} s")
        except Exception as e:  # noqa: BLE001 — brak pakietu/sieci: model załaduje się (albo nie) przy pierwszym użyciu
            log(f"[preload] {name}: pominięto ({type(e).__name__})")

    def align():
        from .align import get_aligner

        get_aligner()

    def fit():
        from .validators import default_fit_scorer

        if default_fit_scorer() is None:
            raise RuntimeError("brak modelu gry 4")

    for name, fn in (("align", align), ("gry 4", fit)):
        threading.Thread(target=work, args=(name, fn), name=f"eg-preload-{name}", daemon=True).start()


def _chapters_for(plan: list[dict], wanted: list[int], total_ch: int) -> set[int]:
    """Rozdziały potrzebne dla zleconych batchy: ich rozdziały + rozdział poprzedni (kontekst `lead` z końca batcha wcześniej)."""
    need: set[int] = set()
    for b in plan:
        if b["n"] in wanted:
            chs = b["chapters"]
            need.update(chs)
            if chs[0] > 1:
                need.add(chs[0] - 1)
    return {c for c in need if 1 <= c <= total_ch}


def _prefix_enough(part: dict, book_num: int, spec: str | None, target: int, first: int) -> bool:
    """Czy prefiks książki (rozdziały 1..k) wyznacza granice zleconych batchy tak samo jak cała książka.
    plan_batches idzie od początku: batch n zależy od akapitów do swojego końca i od reguły ogona (pozostało <= próg).
    Gdy w prefiksie od startu batcha n zostaje > max(górna granica okna, próg ogona) zdań, ani skan okna, ani reguła ogona
    nie zobaczą różnicy między prefiksem a całą książką (w całej książce zostaje co najmniej tyle samo) — także dla batchy < n."""
    if not spec or not str(spec).strip():
        return False  # wszystkie batche = cała książka
    units = paragraph_units(part, book_num)
    plan = plan_batches(units, target, first)
    try:
        n = max(parse_batches(spec, 10**6))
    except ValueError:
        return False
    if n > len(plan):
        return False
    b = plan[n - 1]
    goal = first if n == 1 else target
    hi = math.floor(goal * (1 + TOLERANCE))
    tail = hi if n == 1 else math.floor(goal * (1 + TAIL_EXTRA))
    start = next(k for k, u in enumerate(units) if u.first_sid == b["first_sid"])
    remaining = sum(u.count for u in units[start:])
    return remaining > max(hi, tail)


def _segment_rest_async(chapters: list, segmenter):
    import threading

    out: dict = {"recs": {}}

    def work():
        try:
            for c in chapters:
                out["recs"][c.n] = segment_chapter(c, segmenter)
        except BaseException as e:  # noqa: BLE001 — przekazywany do wątku głównego przy dołączaniu
            out["error"] = e

    th = threading.Thread(target=work, name="eg-segment-rest", daemon=True)
    th.start()
    return th, out


def _estimate_sentences(clean, part: dict) -> int:
    """Szacunek liczby zdań książki z prefiksu (proporcja znaków) — tylko do gęstości gier nowej książki przed końcem segmentacji."""
    chars = {c.n: sum(len(p.text) for p in c.paragraphs) for c in clean.chapters}
    done_chars = sum(chars[k] for k in part) or 1
    done_sent = sum(len(v) for v in part.values())
    return max(done_sent, round(done_sent * sum(chars.values()) / done_chars))


def _plan_only(b: dict) -> dict:
    return {k: b[k] for k in ("n", "first_sid", "last_sid", "sentences", "chapters")}


def _window_writer(n: int, book_num: int, book_id: str, clean, client, prompt_version: str, manifest_ref, out_dir: Path, sink,
                   report: dict, t_all: float, log, before=None):
    """Callback `on_window` dla enrich_wave: paczki fragmentów okna -> batches/NNN.partial.json (lokalnie i na gałęzi).
    Wywoływany w wątku okna; każdy błąd tylko w logu i raporcie (pełny batch idzie dalej normalnie)."""

    def write(parts) -> None:
        if before is not None:
            before()  # plik z samym angielskim (audio-from-en) musi być zapisany PRZED wersją z tłumaczeniem
        t0 = time.perf_counter()
        report.update({"batch": n, "written": False})
        try:
            pkgs = []
            for ch, sents, st in parts:
                pkgs.append(build_chapter_package(
                    gutenberg_id=book_num, chapter_no=ch, chapter_title=clean.chapters[ch - 1].title, text_hash=clean.text_hash,
                    sentences=sents, state=st, model_name=client.model_name, model_version=client.model_version,
                    prompt_version=prompt_version))
            sids = [s["sentence_id"] for p in pkgs for s in p["sentences"]]
            doc = {"schema_version": SCHEMA_VERSION, "book_id": book_id, "text_hash": clean.text_hash, "batch": n,
                   "partial": {"from_sid": sids[0], "last_sid": sids[-1], "sentences": len(sids)}, "chapters": pkgs}
            st_, errs = validate_batch_partial(doc, manifest_ref())
            report.update({"from_sid": sids[0], "last_sid": sids[-1], "sentences": len(sids), "validation": st_})
            if st_ == "błędy":
                report["errors"] = errs[:5]
                log(f"[window] plik częściowy niezgodny z kontraktem — pominięto: {'; '.join(errs[:3])}"[:400])
                return
            data = dumps(doc)
            (out_dir / "batches" / batch_partial_filename(n)).write_bytes(data)
            report["bytes"] = len(data)
            report["built_s"] = round(time.perf_counter() - t_all, 3)
            if sink is not None:
                sink.put_file(book_path(book_num, "batches", batch_partial_filename(n)), data,
                              f"książka {book_num}: batch {n} — szybkie okno {len(sids)} zdań od {sids[0]} (plik częściowy)")
            report["written"] = True
            report["ready_s"] = round(time.perf_counter() - t_all, 3)
            report["write_s"] = round(time.perf_counter() - t0, 3)
            log(f"[window] batch {n}: plik częściowy {batch_partial_filename(n)} ({len(sids)} zdań, {len(data)} B) gotowy "
                f"po {report['ready_s']} s od startu pipeline'u")
        except Exception as e:  # noqa: BLE001
            report["error"] = f"{type(e).__name__}: {e}"[:300]
            log(f"[window] błąd zapisu pliku częściowego: {report['error']}")

    return write


def _en_window_doc(n: int, book_id: str, clean, jobs, win_ids: set[str], client, prompt_version: str) -> dict:
    """Plik częściowy z SAMYM angielskim (od 04.12.2026, audio-from-en): zdania okna zaraz po segmentacji i anotacji —
    te same sentence_id, text i tokeny (t, upos, ...) co później w pełnym batchu, bez tłumaczeń (`pl` = "", bez fraz, glos
    i gier); `partial.en_only = true`. Budowany SYNCHRONICZNIE przed enrich_wave (enrich zmienia tokeny w miejscu).
    Kod dokumentu wspólny z tekstem okna liczonym w jobie audio (quick_text.en_window_doc, tor K)."""
    groups = [(job.chapter, [s for s in job.sents if s.sentence_id in win_ids]) for job in jobs]
    return en_window_doc(n, book_id, clean.text_hash, {c.n: c.title for c in clean.chapters}, groups, client.model_name,
                         client.model_version, prompt_version)


def _en_window_write(doc: dict, n: int, book_num: int, manifest, out_dir: Path, sink, report: dict, t_all: float, log):
    """Walidacja + zapis pliku częściowego z samym angielskim (lokalnie i na gałęzi) W TLE — zapytania do modelu językowego
    startują od razu. Zwraca wątek (okno z tłumaczeniem czeka na niego przed nadpisaniem pliku)."""
    import threading

    def work() -> None:
        try:
            st_, errs = validate_batch_partial(doc, manifest)
            report.update({"from_sid": doc["partial"]["from_sid"], "sentences": doc["partial"]["sentences"], "validation": st_,
                           "written": False})
            if st_ == "błędy":
                report["errors"] = errs[:5]
                log(f"[window-en] plik częściowy (EN) niezgodny z kontraktem — pominięto: {'; '.join(errs[:3])}"[:400])
                return
            data = dumps(doc)
            (out_dir / "batches" / batch_partial_filename(n)).write_bytes(data)
            report["bytes"] = len(data)
            if sink is not None:
                sink.put_file(book_path(book_num, "batches", batch_partial_filename(n)), data,
                              f"książka {book_num}: batch {n} — okno {doc['partial']['sentences']} zdań od "
                              f"{doc['partial']['from_sid']} (tylko angielski, dla szybkiego startu audio)")
            report["written"] = True
            report["ready_s"] = round(time.perf_counter() - t_all, 3)
            log(f"[window-en] batch {n}: plik częściowy (EN, {doc['partial']['sentences']} zdań) gotowy po {report['ready_s']} s")
        except Exception as e:  # noqa: BLE001 — błąd tylko w raporcie; batch idzie dalej
            report["error"] = f"{type(e).__name__}: {e}"[:300]
            log(f"[window-en] błąd zapisu pliku częściowego (EN): {report['error']}")

    th = threading.Thread(target=work, name="eg-window-en", daemon=True)
    th.start()
    return th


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
    from_sid: str | None = None,
    window: int | None = None,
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
    window_report: dict = {}  # szybkie okno tekstu (from_sid): kiedy plik częściowy był gotowy
    en_report: dict = {}  # plik częściowy z samym angielskim (audio-from-en): kiedy był gotowy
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
        # kontrakt F↔G p. 6: książka nieangielska = błąd PRZED etapem modelu językowego (0 USD)
        if clean.language and not clean.language.lower().startswith("english"):
            raise ValueError(f"książka nie jest po angielsku (Language: {clean.language}) — przerwano przed zapytaniami do modelu")
        total_ch = len(clean.chapters)
        # modele align i gry 4 ładują się w tle (ok. 20 s), równolegle z segmentacją i zapytaniami do modelu językowego
        if preload_models and not mock and llm is None:
            _preload_models_async(log)
        # segmentacja: z cache (ten sam tekst i segmenter) albo stanza. Od 03.12.2026 (tor G, czas startu) NIE czekamy na
        # segmentację całej książki przed zapytaniami do modelu: synchronicznie liczymy tylko rozdziały potrzebne dla
        # zleconych batchy (granice z manifestu) albo — dla nowej książki — prefiks wystarczający do wyznaczenia ich granic
        # (patrz _prefix_enough); resztę liczy wątek tła w czasie zapytań do modelu. Pełna segmentacja (kontrola liczb
        # kanonicznych, check_plan, cały plan do manifestu) jest dołączana PRZED pierwszym zapisem batcha — wynik i kontrole
        # są takie same jak przy segmentacji z góry, zmienia się tylko kolejność pracy.
        seg_cache_dir = out_dir / ".cache"
        recs_by_ch = load_segment_cache(seg_cache_dir, clean.text_hash) if segmenter is None else None
        with timer.stage("load_models"):
            if recs_by_ch is None:
                segmenter = segmenter or StanzaSegmenter()
            nlp = nlp or load_spacy()
        if sink is not None:
            with timer.stage("upload"):
                prev, _sha = sink.get_json(manifest_path)
        else:
            mp = out_dir / "manifest.json"
            prev = json.loads(mp.read_text(encoding="utf-8")) if mp.exists() else None
        reused = bool(prev and prev.get("book", {}).get("text_hash") == clean.text_hash and prev.get("batches"))
        if reused:
            target = prev.get("batching", {}).get("target_sentences", target)
            first = prev.get("batching", {}).get("first_sentences", first)
        bg = None  # (wątek, wynik) segmentacji reszty książki
        part: dict[int, list] = {}
        with timer.stage("segment"):
            if recs_by_ch is not None:
                log(f"[segment] z cache ({sum(len(r) for r in recs_by_ch.values())} zdań)")
            else:
                if reused:
                    wanted0 = parse_batches(batches_spec, len(prev["batches"]))
                    need = _chapters_for(prev["batches"], wanted0, total_ch)
                    for c in clean.chapters:
                        if c.n in need:
                            part[c.n] = segment_chapter(c, segmenter)
                else:
                    for c in clean.chapters:
                        part[c.n] = segment_chapter(c, segmenter)
                        if _prefix_enough(part, book_num, batches_spec, target, first):
                            break
                rest = [c for c in clean.chapters if c.n not in part]
                if rest:
                    bg = _segment_rest_async(rest, segmenter)
                    log(f"[segment] {len(part)} rozdz. od razu, {len(rest)} w tle (w czasie zapytań do modelu)")
                else:
                    recs_by_ch = dict(part)

        def finish_segmentation() -> None:
            """Dołącza wątek tła; zapis cache segmentacji i kontrola liczb kanonicznych (jak przed 03.12.2026)."""
            nonlocal recs_by_ch, bg
            if recs_by_ch is None:
                with timer.stage("segment_wait"):
                    full = dict(part)
                    if bg is not None:
                        th, out = bg
                        th.join()
                        if "error" in out:
                            raise out["error"]
                        full.update(out["recs"])
                        bg = None
                recs_by_ch = {k: full[k] for k in sorted(full)}
                if isinstance(segmenter, StanzaSegmenter):
                    save_segment_cache(seg_cache_dir, clean.text_hash, recs_by_ch)
            sent_all = sum(len(r) for r in recs_by_ch.values())
            canon = CANON.get(str(book_num))
            if canon and not ignore_canonical:
                got = {"chapters": total_ch, "paragraphs": clean.paragraph_count, "sentences": sent_all}
                bad = {k: (got[k], canon[k]) for k in got if got[k] != canon[k]}
                if bad:
                    raise CanonicalMismatch(f"liczby kanoniczne różnią się: {bad} (otrzymano, kanoniczne)")
            elif canon:
                warnings.append("pominięto kontrolę liczb kanonicznych (--ignore-canonical)")
            else:
                warnings.append(f"brak liczb kanonicznych dla {book_id} — kontrola pominięta")

        def build_local(plan_: list[dict]) -> dict:
            base = (prev if reused else None) or build_manifest(
                gutenberg_id=book_num, clean=clean, source=_source_dict(book_num, fetched), ready={},
                model_name=client.model_name, model_version=client.model_version, prompt_version=PROMPT_VERSION)
            m = with_batches(
                {k: v for k, v in base.items() if k not in ("batching", "batches", "batches_total", "batches_ready", "progress_pct")},
                plan_, target, first)
            m["provenance"] = build_manifest(
                gutenberg_id=book_num, clean=clean, source=_source_dict(book_num, fetched), ready={},
                model_name=client.model_name, model_version=client.model_version, prompt_version=PROMPT_VERSION)["provenance"]
            return m

        def final_plan() -> list[dict]:
            """Plan z pełnej segmentacji; przy manifestcie z tym samym text_hash — jego granice po kontroli check_plan."""
            units_all = paragraph_units(recs_by_ch, book_num)
            plan_all = plan_batches(units_all, target, first, warnings=warnings)
            if not reused:
                return plan_all
            errs = check_plan(prev["batches"], units_all)
            if errs:
                raise BatchPlanMismatch("granice batchy z manifestu nie pasują do segmentacji: " + "; ".join(errs[:3]))
            if [_plan_only(b) for b in prev["batches"]] != [_plan_only(b) for b in plan_all]:
                warnings.append("granice batchy wzięte z manifestu (ten sam text_hash) — różnią się od wyliczonych teraz")
            return [dict(b) for b in prev["batches"]]

        # --- granice batchy: z manifestu (ten sam text_hash) albo wyliczone -------------------------------------------------
        if recs_by_ch is not None:
            finish_segmentation()
            plan = final_plan()
        elif reused:
            plan = [dict(b) for b in prev["batches"]]
        else:
            plan = plan_batches(paragraph_units(part, book_num), target, first)  # prefiks: zlecone batche mają już granice ostateczne
        wanted = parse_batches(batches_spec, len(plan))
        if recs_by_ch is not None or reused:
            local_manifest = build_local(plan)
            log(f"[batches] {len(plan)} batchy ({'z manifestu' if reused else 'wyliczone'}); do przetworzenia: {wanted}")
            sync(wanted, "processing", ("pending",), f"książka {book_num}: batche {batches_spec or 'wszystkie'} -> processing")
        else:
            log(f"[batches] nowa książka: granice batchy {wanted} z prefiksu ({sum(len(r) for r in part.values())} zdań); "
                f"pełny plan po segmentacji w tle")
        # liczba zdań książki do gęstości gier: z pełnej segmentacji, z manifestu albo (nowa książka, segmentacja w tle)
        # szacunek z prefiksu proporcjonalnie do długości tekstu
        if recs_by_ch is not None:
            sent_total = sum(len(r) for r in recs_by_ch.values())
        elif reused:
            sent_total = sum(b["sentences"] for b in plan)
        else:
            sent_total = _estimate_sentences(clean, part)
        avail = recs_by_ch if recs_by_ch is not None else part
        recs_in_order = [r for ch in sorted(avail) for r in avail[ch]]
        ranges = batch_ranges([b for b in plan if b["n"] in wanted], recs_in_order, book_num)
        game_totals: dict[str, int] = {}
        daily_totals: dict = {"requested": 0, "accepted": 0, "rejected": {}}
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
            # Szybkie okno (od 04.12.2026, text-speedup): przeskok czytelnika do batcha bez tekstu — `from_sid` w tym batchu ->
            # porcja `window` zdań od tego miejsca idzie osobnym, małym zapytaniem (obok reszty), a zaraz po odpowiedzi
            # zapisujemy plik częściowy batches/NNN.partial.json (te same pola co plik batcha + `partial`; pełny plik bez zmian).
            win_ids: set[str] | None = None
            on_win = None
            all_sids = [s.sentence_id for job in jobs for s in job.sents]
            en_thread = None
            if from_sid and from_sid in all_sids:
                k0 = all_sids.index(from_sid)
                size = max(1, int(window or TEXT_WINDOW))
                # audio-from-en (04.12.2026): od razu plik częściowy z samym angielskim (tokeny gotowe) — szybki start audio
                # nie czeka na tłumaczenie; zapis w tle, równolegle z zapytaniami do modelu językowego
                en_ids = set(all_sids[k0 : k0 + max(size, EN_WINDOW_MIN)])
                try:
                    en_doc = _en_window_doc(n, book_id, clean, jobs, en_ids, client, PROMPT_VERSION)
                    en_report["batch"] = n
                    en_thread = _en_window_write(en_doc, n, book_num, local_manifest, out_dir, sink, en_report, t_all, log)
                except Exception as e:  # noqa: BLE001
                    en_report["error"] = f"{type(e).__name__}: {e}"[:300]
                    log(f"[window-en] {en_report['error']}")
            if from_sid and from_sid in all_sids and cfg.enrich_mode == "lite":
                win_ids = set(all_sids[k0 : k0 + size])
                on_win = _window_writer(n, book_num, book_id, clean, client, PROMPT_VERSION, lambda: local_manifest, out_dir, sink,
                                        window_report, t_all, log, before=en_thread.join if en_thread else None)
                log(f"[window] batch {n}: szybkie okno {len(win_ids)} zdań od {from_sid}")
            elif from_sid and n == wanted[0] and from_sid not in all_sids:
                log(f"[window] {from_sid} nie należy do batcha {n} — bez szybkiego okna")
            with timer.stage("enrich"):
                enrich_wave(jobs, client, cfg, cache, nlp, lexicon, window=win_ids, on_window=on_win)
            if en_thread is not None:
                en_thread.join()  # zapis EN przed pełnym batchem (kolejność na gałęzi: EN -> okno z pl -> pełny -> usunięcie)
            if lexicon is not None:
                lexicon.save(lexicon_path)
            daily_res = None
            if cfg.daily_enabled:  # zdania z codziennego języka (games.daily): po zbudowaniu słownika batcha, jedno żądanie na batch
                with timer.stage("daily", n):
                    daily_res = run_daily(jobs, lexicon, client, cfg, cache, nlp, book_num, n, g_total)
                warnings += daily_res.warnings
                for kk, vv in daily_res.report().items():
                    if kk == "rejected":
                        for why, c in vv.items():
                            daily_totals["rejected"][why] = daily_totals["rejected"].get(why, 0) + c
                    else:
                        daily_totals[kk] += vv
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
            if local_manifest is None or recs_by_ch is None:
                # segmentacja w tle: dołącz przed pierwszym zapisem (kontrole jak przy segmentacji z góry)
                finish_segmentation()
                full_plan = final_plan()
                if [_plan_only(x) for x in full_plan if x["n"] in wanted] != [_plan_only(x) for x in plan if x["n"] in wanted]:
                    raise BatchPlanMismatch("granice batchy z prefiksu różnią się od pełnego planu (błąd _prefix_enough)")
                plan = full_plan
                if local_manifest is None:
                    local_manifest = build_local(plan)
                    log(f"[batches] {len(plan)} batchy (wyliczone po segmentacji w tle)")
                    sync(wanted, "processing", ("pending",), f"książka {book_num}: batche {batches_spec or 'wszystkie'} -> processing")
            if daily_res is not None and daily_res.items:
                parts[0]["games"]["daily"] = daily_res.items  # cała lista batcha w pierwszym fragmencie (aplikacja skleja tablice gier)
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
            partial_written = (window_report.get("batch") == n and window_report.get("written")) or \
                (en_report.get("batch") == n and en_report.get("written"))
            if partial_written and sink is not None:
                try:  # plik częściowy nie jest już potrzebny (pełny batch ready); błąd tylko w logu
                    with timer.stage("upload", n):
                        sink.delete_file(book_path(book_num, "batches", batch_partial_filename(n)),
                                         f"książka {book_num}: batch {n} — usunięto plik częściowy (pełny batch ready)")
                except Exception as e:  # noqa: BLE001
                    log(f"[window] nie udało się usunąć pliku częściowego: {e}"[:300])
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
            "daily": {"enabled": cfg.daily_enabled, **daily_totals},
            "batch_bytes": {str(k): v for k, v in sorted(sizes.items())},
            "timing": {**timer.as_dict(), "per_batch_s": batch_timing, "wall_total_s": round(time.perf_counter() - t_all, 3)},
            "llm": client.usage.report(cfg, client.mode, mock),
            "budget": {"limit_tokens": cfg.token_budget, "used_tokens": client.usage.total},
            **({"window": window_report} if window_report else {}),
            **({"window_en": en_report} if en_report else {}),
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
        if local_manifest is None and bg is not None and not isinstance(e, (CanonicalMismatch, BatchPlanMismatch)):
            # nowa książka, błąd w czasie segmentacji w tle: manifest i tak powstaje (statusy pending) — kontrakt F↔G p. 4
            try:
                finish_segmentation()
                local_manifest = build_local(final_plan())
                sync([], "pending", None, f"książka {book_num}: manifest (przebieg przerwany błędem)")
            except Exception as e2:  # noqa: BLE001
                log(f"[batches] nie udało się zapisać manifestu po błędzie: {e2}")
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
