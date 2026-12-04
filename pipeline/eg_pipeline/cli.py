from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .config import LLMConfig
from .llm import LLMError


# kod wyjścia 3 = przebieg przerwany do wznowienia (limit czasu / anulowana partia); workflow może uruchomić go ponownie
EXIT_INCOMPLETE = 3


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="eg_pipeline", description="Pipeline przygotowania książki (Education game)")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="przebieg: pobranie -> manifest + paczki rozdziałów (-> upload po każdym rozdziale)")
    r.add_argument("--book", type=int, required=True, help="numer Project Gutenberg, np. 45")
    r.add_argument("--mock", action="store_true", help="atrapa modelu językowego (bez API, deterministyczna)")
    r.add_argument("--chapters", help="zakres rozdziałów, np. 1-2 albo 1,4-5 (domyślnie wszystkie)")
    r.add_argument("--from-chapter", type=int, help="wznowienie: przetwarzaj rozdziały od N do końca (wcześniejsze pomijane)")
    r.add_argument("--reimport", action="store_true", help="regeneruj też rozdziały już gotowe w API (domyślnie są pomijane i zachowane w manifeście)")
    r.add_argument("--ignore-canonical", action="store_true", help="NIE przerywaj przy rozbieżności z liczbami kanonicznymi (świadomie nowa edycja tekstu)")
    r.add_argument("--cache-dir", type=Path, help="cache odpowiedzi modelu (domyślnie <out>/llm-cache)")
    r.add_argument("--out", type=Path, default=Path("out/book"), help="katalog wyjściowy (manifest.json, chapters/NN.json, report.json)")
    r.add_argument("--upload", action="store_true", help="wyślij do API (API_BASE_URL, PIPELINE_TOKEN)")
    r.add_argument("--llm-mode", choices=["sync", "batch"], help="nadpisuje EG_LLM_MODE")
    r.add_argument("--source-file", type=Path, help="lokalny plik tekstu zamiast pobierania (testy offline)")
    r.add_argument("--from-sid", help="tryb batchy: zdanie czytelnika (np. g45:c06:s0103) — szybkie okno tekstu od niego "
                   "(batches/NNN.partial.json zaraz po odpowiedzi modelu dla okna); puste = bez")
    r.add_argument("--window", type=int, help="liczba zdań szybkiego okna (domyślnie EG_TEXT_WINDOW albo 12)")
    r.add_argument("--batches", help="tryb batchy (kontrakt batchy): zakres numerów batchy, np. 3-4 albo 1,5-6 -> batches/NNN.json")
    r.add_argument("--branch-sink", action="store_true",
                   help="tryb batchy: manifest/batche/słownik na gałąź repo przez Contents API (GH_TOKEN, REPO, TARGET_BRANCH, BASE_SHA)")
    sub.add_parser("models", help="pobierz modele stanza (tokenizer) do pamięci podręcznej")
    v = sub.add_parser("verify", help="porównanie liczb (zdania/akapity/rozdziały) z kanonicznymi")
    v.add_argument("--book", type=int, required=True)
    v.add_argument("--source-file", type=Path)
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.cmd == "models":
        import stanza

        stanza.download("en", processors="tokenize", verbose=False)
        print("stanza: model tokenize (en) gotowy")
        return 0
    if args.cmd == "verify":
        from .verify import verify

        res = verify(args.book, args.source_file)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res["match"] in (True, None) else 2
    from .pipeline import RunIncomplete, run

    cfg = LLMConfig()
    if args.llm_mode:
        cfg.mode = args.llm_mode
    if args.batches is not None or args.branch_sink:
        if args.upload:
            print("BŁĄD: --upload (API Workera) nie obsługuje trybu batchy; wyniki idą na gałąź (--branch-sink)", file=sys.stderr)
            return 2
        if args.chapters or args.from_chapter or args.reimport:
            print("BŁĄD: --batches wyklucza --chapters / --from-chapter / --reimport", file=sys.stderr)
            return 2
        from .batch_run import run_batches
        from .ghbranch import GitHubBranch

        try:
            res = run_batches(args.book, out_dir=args.out, batches_spec=args.batches, mock=args.mock, source_file=args.source_file,
                              llm_cfg=cfg, ignore_canonical=args.ignore_canonical, cache_dir=args.cache_dir,
                              sink=GitHubBranch.from_env() if args.branch_sink else None,
                              from_sid=(args.from_sid or "").strip() or None,
                              window=args.window or int(os.environ.get("EG_TEXT_WINDOW") or 0) or None)
        except RunIncomplete as e:
            print(f"WZNOWIENIE: {e}", file=sys.stderr)
            return EXIT_INCOMPLETE
        except Exception as e:  # noqa: BLE001
            print(f"BŁĄD: {type(e).__name__}: {e}", file=sys.stderr)
            return 1
        print(json.dumps(res.report, ensure_ascii=False, indent=2))
        return 0
    try:
        res = run(
            args.book, out_dir=args.out, mock=args.mock, chapters_spec=args.chapters, upload=args.upload,
            source_file=args.source_file, llm_cfg=cfg, from_chapter=args.from_chapter, reimport=args.reimport,
            ignore_canonical=args.ignore_canonical, cache_dir=args.cache_dir,
        )
    except RunIncomplete as e:
        print(f"WZNOWIENIE: {e}", file=sys.stderr)
        return EXIT_INCOMPLETE
    except Exception as e:  # noqa: BLE001
        print(f"BŁĄD: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    print(json.dumps(res.report, ensure_ascii=False, indent=2))
    return 0
