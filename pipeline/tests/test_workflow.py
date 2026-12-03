from pathlib import Path

import yaml

WF = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "book.yml"


def load():
    return yaml.safe_load(WF.read_text(encoding="utf-8"))


def test_triggers():
    on = load()[True]  # PyYAML czyta klucz `on` jako True
    assert on["repository_dispatch"]["types"] == ["import_book", "process_batches"]
    assert "workflow_dispatch" in on and "book_id" in on["workflow_dispatch"]["inputs"]
    inputs = on["workflow_dispatch"]["inputs"]
    assert "batches" in inputs
    assert len(inputs) <= 25  # limit pól workflow_dispatch: 25 (GitHub changelog 2025-12-04; wcześniej 10)


def test_batches_mode():
    """Tryb batchy: macierz po batchach, lite, zapis na gałąź (Contents API) i status processing/pending."""
    wf = load()
    text = WF.read_text(encoding="utf-8")
    params = wf["jobs"]["params"]
    assert "client_payload.batches" in params["env"]["INPUT_BATCHES"]
    assert "client_payload.mock" in params["env"]["PAYLOAD_MOCK"]  # process_batches: atrapa na żądanie (bezpiecznik kosztów)
    assert params["outputs"]["mode"] and params["outputs"]["target"]
    job = wf["jobs"]["build"]
    assert "'lite'" in job["env"]["EG_ENRICH_MODE"] and "mode == 'batches'" in job["env"]["EG_ENRICH_MODE"]
    names = [s.get("name", "") for s in job["steps"]]
    start = names.index("Status batcha -> processing (gałąź docelowa)")
    assert start < names.index("Pipeline") and start <= 2  # na starcie joba, przed instalacją zależności
    # strażnik duplikatów: przed „processing”; batch już ready -> wszystkie kroki po strażniku pominięte (0 USD)
    guard = names.index("Batch już gotowy? (strażnik duplikatów)")
    assert guard == start - 1 and "ghbranch check" in job["steps"][guard]["run"] and job["steps"][guard]["id"] == "guard"
    for s in job["steps"][guard + 1:]:
        assert "steps.guard.outputs.skip != 'true'" in s.get("if", ""), s.get("name") or s.get("uses")
    assert "--to processing" in job["steps"][start]["run"]
    fail = [s for s in job["steps"] if s.get("name") == "Status batcha -> pending (błąd / anulowanie)"][0]
    assert "cancelled()" in fail["if"] and "--only-from processing" in fail["run"]
    pipe = [s for s in job["steps"] if s.get("name") == "Pipeline"][0]
    assert '--batches "$CHAPTER"' in pipe["run"] and "--branch-sink" in pipe["run"]
    old = [s for s in job["steps"] if s.get("name") == "Zapisz rozdział na gałęzi books"][0]
    assert "mode != 'batches'" in old["if"]
    assert "pipeline/out/book/batches/*.json" in text


def test_job_setup_and_secrets():
    wf = load()
    job = wf["jobs"]["build"]
    assert job["timeout-minutes"] > 0
    text = WF.read_text(encoding="utf-8")
    for name in ("ANTHROPIC_API_KEY", "PIPELINE_TOKEN", "API_BASE_URL", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"):
        assert f"secrets.{name}" in text
    py = [s for s in job["steps"] if str(s.get("uses", "")).startswith("actions/setup-python")][0]
    assert py["with"]["python-version"] == "3.13"
    # zależności w zapamiętanym środowisku (~/.venv-eg) zamiast cache pip
    assert any("venv-eg" in str(s.get("with", {}).get("path", "")) for s in job["steps"])
    # ta sama wersja Pythona co w CI repozytorium
    ci = yaml.safe_load((WF.parent / "ci.yml").read_text(encoding="utf-8"))
    ci_py = [s for s in ci["jobs"]["pipeline"]["steps"] if str(s.get("uses", "")).startswith("actions/setup-python")][0]
    assert str(ci_py["with"]["python-version"]) == py["with"]["python-version"]
    assert any(str(s.get("uses", "")).startswith("actions/cache") for s in job["steps"])


def test_config_variables_from_readme_are_passed():
    """Każda zmienna EG_* z tabeli konfiguracji README pipeline'u jest przekazana z `vars.*` (poza wymuszanymi w kodzie)."""
    readme = (WF.parents[2] / "pipeline" / "README.md").read_text(encoding="utf-8")
    import re

    names = set(re.findall(r"^\| `(EG_[A-Z_]+)`", readme, flags=re.M)) | set(
        n for row in re.findall(r"^\| ((?:`EG_[A-Z_]+`,? ?)+) \|", readme, flags=re.M) for n in re.findall(r"EG_[A-Z_]+", row)
    )
    env = load()["jobs"]["build"]["env"]
    assert names, "nie znaleziono zmiennych EG_* w README"
    for n in sorted(names):
        assert n in env and f"vars.{n}" in str(env[n]), n


def test_no_untrusted_expression_inside_run_scripts():
    """book_id z payloadu trafia do powłoki tylko przez zmienne środowiskowe."""
    for step in load()["jobs"]["build"]["steps"]:
        run = step.get("run", "")
        assert "client_payload" not in run and "inputs." not in run


def test_batches_fast_start():
    """Tor A (03.12.2026): w trybie batchy bez pytest na jobie i z cache segmentacji książki."""
    job = load()["jobs"]["build"]
    tests = [s for s in job["steps"] if str(s.get("name", "")).startswith("Testy")][0]
    assert "mode != 'batches'" in tests["if"]
    seg = [s for s in job["steps"] if s.get("name") == "Cache segmentacji książki (tryb batchy)"][0]
    assert seg["with"]["path"] == "pipeline/out/book/.cache" and "segment.py" in seg["with"]["key"]
