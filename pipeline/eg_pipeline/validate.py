"""Walidacja manifestu i paczek rozdziałów (packages/contracts): schemat JSON + spójność międzypolowa + kontrola krzyżowa.

Wołana PER ROZDZIAŁ (paczka rozdziału + manifest), więc koszt rośnie liniowo z liczbą rozdziałów, nie kwadratowo.
Preferuje `eg_contracts` (schemat + reguły spójności); gdy go brak, a jest plik schematu — sam JSON Schema; w ostateczności pomija.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCHEMA_DIR = REPO_ROOT / "packages" / "contracts" / "schemas"
SKIPPED = "pominięto (brak schematu)"


def _contracts_module():
    """Moduł `eg_contracts` z packages/contracts/python, jeśli jest."""
    import importlib
    import sys

    d = str(REPO_ROOT / "packages" / "contracts" / "python")
    if not (Path(d) / "eg_contracts.py").exists():
        return None
    if d not in sys.path:
        sys.path.insert(0, d)
    return importlib.import_module("eg_contracts")


def _plain_schema_errors(name: str, doc: dict, schema_dir: Path) -> tuple[str, list[str]]:
    from jsonschema import Draft202012Validator
    from referencing import Registry, Resource

    path = schema_dir / f"{name}.schema.json"
    if not path.exists():
        return SKIPPED, []
    schema = json.loads(path.read_text(encoding="utf-8"))
    resources = []
    for p in schema_dir.glob("*.json"):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
        if isinstance(d, dict) and "$id" in d:
            resources.append((d["$id"], Resource.from_contents(d)))
    v = Draft202012Validator(schema, registry=Registry().with_resources(resources))
    errs = [f"{'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message[:200]}" for e in v.iter_errors(doc)]
    return ("ok" if not errs else "błędy"), errs[:50]


def _validate(name: str, doc: dict, fn_name: str, schema_dir: Path | None) -> tuple[str, list[str]]:
    """Zwraca (status, błędy): status ∈ {"ok", "błędy", "pominięto (brak schematu)"}."""
    d = schema_dir or Path(os.environ.get("EG_SCHEMA_DIR", SCHEMA_DIR))
    if schema_dir is None and not os.environ.get("EG_SCHEMA_DIR"):
        mod = _contracts_module()
        if mod is not None and (d / f"{name}.schema.json").exists():
            errors, issues = getattr(mod, fn_name)(doc)
            msgs = list(errors) + [f"{i['code']} {i['path']}: {i['message']}" for i in issues]
            return ("ok" if not msgs else "błędy"), msgs[:50]
    return _plain_schema_errors(name, doc, d)


def validate_chapter_package(pkg: dict, schema_dir: Path | None = None) -> tuple[str, list[str]]:
    return _validate("chapter-package", pkg, "validate_chapter_package", schema_dir)


def validate_manifest(manifest: dict, schema_dir: Path | None = None) -> tuple[str, list[str]]:
    return _validate("book-manifest", manifest, "validate_book_manifest", schema_dir)


def check_against_manifest(manifest: dict, pkg: dict) -> list[str]:
    """Kontrola krzyżowa rozdział ↔ manifest (kod `chapter_manifest_mismatch`); pusta lista = zgodne."""
    mod = _contracts_module()
    if mod is None:
        return []
    return [f"{i['code']} {i['path']}: {i['message']}" for i in mod.check_chapter_against_manifest(manifest, pkg)]


def _contract_call(fn_name: str, *args) -> tuple[str, list[str]]:
    mod = _contracts_module()
    if mod is None or not hasattr(mod, fn_name):
        return SKIPPED, []
    errors, issues = getattr(mod, fn_name)(*args)
    msgs = list(errors) + [f"{i['code']} {i['path']}: {i['message']}" for i in issues]
    return ("ok" if not msgs else "błędy"), msgs[:50]


def validate_batch_manifest(manifest: dict) -> tuple[str, list[str]]:
    """Manifest z polami batchy (kontrakt batchy): schemat części bazowej + reguły batchy z eg_contracts."""
    return _contract_call("validate_batch_manifest", manifest)


def validate_batch_file(doc: dict, manifest: dict | None = None) -> tuple[str, list[str]]:
    """Plik batches/NNN.json: każdy fragment rozdziału jak paczka rozdziału + zgodność z wpisem batcha w manifeście."""
    return _contract_call("validate_batch_file", doc, manifest)


def validate_batch_partial(doc: dict, manifest: dict | None = None) -> tuple[str, list[str]]:
    """Plik batches/NNN.partial.json (szybkie okno tekstu, od 04.12.2026): koperta batcha + `partial`, zdania okna."""
    return _contract_call("validate_batch_partial", doc, manifest)
