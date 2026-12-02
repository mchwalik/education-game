from pathlib import Path

import yaml

WF = Path(__file__).resolve().parents[2] / ".github" / "workflows" / "book.yml"


def load():
    return yaml.safe_load(WF.read_text(encoding="utf-8"))


def test_triggers():
    on = load()[True]  # PyYAML czyta klucz `on` jako True
    assert on["repository_dispatch"]["types"] == ["import_book"]
    assert "workflow_dispatch" in on and "book_id" in on["workflow_dispatch"]["inputs"]


def test_job_setup_and_secrets():
    wf = load()
    job = wf["jobs"]["build"]
    assert job["timeout-minutes"] > 0
    text = WF.read_text(encoding="utf-8")
    for name in ("ANTHROPIC_API_KEY", "PIPELINE_TOKEN", "API_BASE_URL", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"):
        assert f"secrets.{name}" in text
    py = [s for s in job["steps"] if str(s.get("uses", "")).startswith("actions/setup-python")][0]
    assert py["with"]["python-version"] == "3.13" and py["with"]["cache"] == "pip"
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
    # Zmienne dodane w rundzie 2, których `book.yml` (poza zakresem agenta PIPELINE) jeszcze nie przekazuje — do dopisania przez
    # koordynatora (patrz raport rundy 2). Jeśli są w workflow, muszą pochodzić z `vars.*`.
    pending = {"EG_CHAPTERS_PER_WAVE", "EG_RUN_DEADLINE_SECONDS", "EG_FIT_MODEL"}
    for n in sorted(names):
        if n in pending and n not in env:
            continue
        assert n in env and f"vars.{n}" in str(env[n]), n


def test_no_untrusted_expression_inside_run_scripts():
    """book_id z payloadu trafia do powłoki tylko przez zmienne środowiskowe."""
    for step in load()["jobs"]["build"]["steps"]:
        run = step.get("run", "")
        assert "client_payload" not in run and "inputs." not in run
