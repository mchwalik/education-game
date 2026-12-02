import hashlib
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from eg_pipeline import cli
from eg_pipeline.config import LLMConfig, UploadConfig
from eg_pipeline.pipeline import parse_chapters, run
from eg_pipeline.prompts import PROMPT_VERSION
from eg_pipeline.upload import ApiClient, UploadError
from eg_pipeline.validate import validate_chapter_package, validate_manifest


class Recorder:
    def __init__(self):
        self.calls = []
        self.fail_next = []  # statusy do zwrócenia przed sukcesem
        self.status_response = {}  # odpowiedź na POST /status (np. ready_chapters)


@pytest.fixture()
def server():
    rec = Recorder()

    class H(BaseHTTPRequestHandler):
        def _go(self):
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n)
            rec.calls.append({"method": self.command, "path": self.path, "auth": self.headers.get("Authorization"), "headers": dict(self.headers), "body": body})
            if rec.fail_next:
                code = rec.fail_next.pop(0)
                self.send_response(code)
                self.end_headers()
                self.wfile.write(b'{"error":"x"}')
                return
            self.send_response(201 if self.command == "PUT" else 200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(rec.status_response).encode() if self.path.endswith("/status") else b"{}")

        do_PUT = do_POST = _go

        def log_message(self, *a):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    rec.url = f"http://127.0.0.1:{srv.server_port}"
    yield rec
    srv.shutdown()


def api(server, **kw):
    return ApiClient(UploadConfig(api_base_url=server.url, token="tok-test", **kw), sleep=lambda s: None)


def test_requires_url_and_token():
    with pytest.raises(UploadError):
        ApiClient(UploadConfig(api_base_url=None, token=None))


def test_put_chapter_headers_and_path(server):
    api(server).put_chapter("gutenberg:45", 4, b'{"a":1}', "ab" * 32, "cd" * 32, "2.0")
    c = server.calls[0]
    assert (c["method"], c["path"]) == ("PUT", "/v1/books/gutenberg%3A45/chapters/4")
    assert c["auth"] == "Bearer tok-test" and c["headers"]["Content-Type"] == "application/json"
    assert c["headers"]["X-Content-Sha256"] == "ab" * 32 and c["headers"]["X-Text-Hash"] == "cd" * 32 and c["headers"]["X-Schema-Version"] == "2.0"


def test_put_manifest_headers_and_path(server):
    api(server).put_manifest("gutenberg:45", b"{}", "0" * 64)
    c = server.calls[0]
    assert (c["method"], c["path"]) == ("PUT", "/v1/books/gutenberg%3A45/manifest")
    assert c["headers"]["X-Content-Sha256"] == "0" * 64 and "X-Text-Hash" not in c["headers"]


def test_access_service_token_headers_sent_only_when_configured(server):
    api(server).post_status("gutenberg:45", "started")
    assert not [k for k in server.calls[0]["headers"] if k.lower().startswith("cf-access")]
    ApiClient(UploadConfig(api_base_url=server.url, token="tok-test", cf_access_client_id="id-123.access", cf_access_client_secret="sekret-xyz"),
              sleep=lambda s: None).post_status("gutenberg:45", "started")
    h = {k.lower(): v for k, v in server.calls[1]["headers"].items()}  # urllib normalizuje wielkość liter nazw nagłówków
    assert h["cf-access-client-id"] == "id-123.access" and h["cf-access-client-secret"] == "sekret-xyz" and h["authorization"] == "Bearer tok-test"


def test_access_service_token_needs_both_values_and_is_never_printed(server):
    with pytest.raises(UploadError, match="razem"):
        ApiClient(UploadConfig(api_base_url=server.url, token="t", cf_access_client_id="only-id"))
    cfg = UploadConfig(api_base_url=server.url, token="tok-secret", cf_access_client_id="id-123", cf_access_client_secret="sekret-xyz")
    shown = repr(cfg)
    assert "tok-secret" not in shown and "sekret-xyz" not in shown and "id-123" not in shown
    server.fail_next = [400]
    with pytest.raises(UploadError) as e:
        ApiClient(cfg, sleep=lambda s: None).post_status("gutenberg:45", "started")
    assert "sekret-xyz" not in str(e.value) and "tok-secret" not in str(e.value)


def test_access_service_token_from_env(monkeypatch):
    monkeypatch.setenv("CF_ACCESS_CLIENT_ID", "env-id")
    monkeypatch.setenv("CF_ACCESS_CLIENT_SECRET", "env-secret")
    cfg = UploadConfig(api_base_url="http://x", token="t")
    assert (cfg.cf_access_client_id, cfg.cf_access_client_secret) == ("env-id", "env-secret")


def test_status_body_drops_none(server):
    api(server).post_status("gutenberg:45", "started", chapters_total=38, message=None)
    c = server.calls[0]
    assert c["path"] == "/v1/books/gutenberg%3A45/status" and json.loads(c["body"]) == {"state": "started", "chapters_total": 38}


def test_retry_on_503_then_success(server):
    server.fail_next = [503, 429]
    api(server).post_status("gutenberg:45", "started")
    assert len(server.calls) == 3


def test_client_error_not_retried(server):
    server.fail_next = [400]
    with pytest.raises(UploadError, match="HTTP 400"):
        api(server).post_status("gutenberg:45", "started")
    assert len(server.calls) == 1


def test_parse_chapters():
    assert parse_chapters(None, 3) == [1, 2, 3] and parse_chapters("1-2,5", 6) == [1, 2, 5]
    with pytest.raises(ValueError):
        parse_chapters("7", 3)


def _run(tmp_path, synth_file, segmenter, nlp, **kw):
    return run(999, out_dir=tmp_path, mock=True, source_file=synth_file, segmenter=segmenter, nlp=nlp, log=lambda *a: None,
               llm_cfg=LLMConfig(games_per_chapter=2), **kw)


def test_full_mock_run_validates_and_writes(tmp_path, synth_file, segmenter, nlp):
    res = _run(tmp_path, synth_file, segmenter, nlp)
    manifest = json.loads((tmp_path / "manifest.json").read_bytes())
    assert manifest["book"]["book_id"] == "gutenberg:999" and [c["n"] for c in manifest["chapters"]] == [1, 2, 3]
    assert all(c["status"] == "ready" for c in manifest["chapters"]) and manifest == res.manifest
    files = sorted(p.name for p in (tmp_path / "chapters").iterdir())
    assert files == ["01.json", "02.json", "03.json"]
    ids = []
    for c in manifest["chapters"]:
        raw = (tmp_path / "chapters" / f"{c['n']:02d}.json").read_bytes()
        pkg = json.loads(raw)
        # manifest wskazuje dokładnie te bajty
        assert c["package"] == {"sha256": hashlib.sha256(raw).hexdigest(), "size": len(raw), "schema_version": "2.0"}
        assert c["sentence_count"] == pkg["chapter"]["sentence_count"] == len(pkg["sentences"])
        assert pkg["provenance"]["model"]["name"] == "mock-llm" and pkg["provenance"]["prompt_version"] == PROMPT_VERSION
        assert pkg["text_hash"] == manifest["book"]["text_hash"] and {s["chapter"] for s in pkg["sentences"]} == {c["n"]}
        assert validate_chapter_package(pkg)[0] in ("ok", "pominięto (brak schematu)")
        ids += [s["sentence_id"] for s in pkg["sentences"]]
    assert validate_manifest(manifest)[0] in ("ok", "pominięto (brak schematu)")
    assert res.report["schema_validation"]["status"] in ("ok", "pominięto (brak schematu)")
    assert res.report["counts"]["sentences"] == len(ids) and len(ids) == len(set(ids)) and ids[0] == "g999:c01:s0001"
    assert set(res.report["timing"]["totals_s"]) >= {"fetch", "clean", "segment", "annotate", "enrich", "package"}
    stats = res.report["chapter_bytes"]
    assert stats["count"] == 3 and stats["min"] <= stats["median"] <= stats["max"] and stats["total"] == sum(stats["by_chapter"].values())


def test_chapter_packages_are_self_contained(tmp_path, synth_file, segmenter, nlp):
    _run(tmp_path, synth_file, segmenter, nlp)
    for n in (1, 2, 3):
        pkg = json.loads((tmp_path / "chapters" / f"{n:02d}.json").read_bytes())
        for s in pkg["sentences"]:
            for t in s["tokens"]:
                if "ph" in t:
                    assert 0 <= t["ph"] < len(pkg["phrases"])
        sids = {s["sentence_id"] for s in pkg["sentences"]}
        assert all(o["sentence_id"] in sids for p in pkg["phrases"] for o in p["occurrences"])
        assert all(it["sentence_id"] in sids for items in pkg["games"].values() for it in items)


def test_schema_validation_catches_broken_package(tmp_path, synth_file, segmenter, nlp):
    _run(tmp_path, synth_file, segmenter, nlp)
    pkg = json.loads((tmp_path / "chapters" / "01.json").read_bytes())
    pkg["sentences"][0]["tokens"][0]["upos"] = "ZZZ"
    status, errs = validate_chapter_package(pkg)
    if status != "pominięto (brak schematu)":
        assert status == "błędy" and errs
    man = json.loads((tmp_path / "manifest.json").read_bytes())
    man["chapters"][0]["package"] = None  # `ready` bez `package`
    status, errs = validate_manifest(man)
    if status != "pominięto (brak schematu)":
        assert status == "błędy" and any("manifest_chapter_state" in e for e in errs)


def test_run_with_upload_sends_only_one_chapter_and_manifest_each_time(tmp_path, synth_file, segmenter, nlp, server):
    _run(tmp_path, synth_file, segmenter, nlp, upload=True, api=api(server))
    seq = [(c["method"], c["path"].split("/v1/books/gutenberg%3A999")[1]) for c in server.calls]
    assert seq == [
        ("POST", "/status"), ("PUT", "/manifest"),
        ("PUT", "/chapters/1"), ("PUT", "/manifest"),
        ("PUT", "/chapters/2"), ("PUT", "/manifest"),
        ("PUT", "/chapters/3"), ("PUT", "/manifest"),
    ]
    first = json.loads(server.calls[0]["body"])
    assert first["state"] == "started" and first["chapters_total"] == 3 and first["title"] == "Tiny Tale" and first["schema_version"] == "2.0"
    manifests = [json.loads(c["body"]) for c in server.calls if c["path"].endswith("/manifest")]
    assert [[ch["status"] for ch in m["chapters"]] for m in manifests] == [
        ["pending"] * 3, ["ready", "pending", "pending"], ["ready", "ready", "pending"], ["ready"] * 3,
    ]
    # ruch rośnie liniowo: każdy rozdział wysłany dokładnie raz, rozdział przed manifestem, który go wymienia
    puts = [c for c in server.calls if "/chapters/" in c["path"]]
    assert [len(c["body"]) for c in puts] == [ch["package"]["size"] for ch in manifests[-1]["chapters"]]
    for c, n in zip(puts, (1, 2, 3)):
        assert c["headers"]["X-Content-Sha256"] == hashlib.sha256(c["body"]).hexdigest()
        assert c["headers"]["X-Text-Hash"] == manifests[-1]["book"]["text_hash"]


def test_job_id_from_env_goes_to_status_and_report(tmp_path, synth_file, segmenter, nlp, server, monkeypatch):
    job = "0B3F4A52-6C1E-4F0A-9D63-7A1F2F9C0E11"
    monkeypatch.setenv("EG_JOB_ID", job)
    _run(tmp_path, synth_file, segmenter, nlp, chapters_spec="1", upload=True, api=api(server))
    first = json.loads(server.calls[0]["body"])
    assert first["state"] == "started" and first["job_id"] == job.lower()
    assert json.loads((tmp_path / "report.json").read_text())["job_id"] == job.lower()


def test_job_id_missing_or_invalid_is_omitted(tmp_path, synth_file, segmenter, nlp, server, monkeypatch):
    monkeypatch.setenv("EG_JOB_ID", "nie-uuid")
    _run(tmp_path, synth_file, segmenter, nlp, chapters_spec="1", upload=True, api=api(server))
    assert "job_id" not in json.loads(server.calls[0]["body"])
    assert json.loads((tmp_path / "report.json").read_text())["job_id"] is None


def test_subset_run_leaves_other_chapters_pending(tmp_path, synth_file, segmenter, nlp, server):
    _run(tmp_path, synth_file, segmenter, nlp, chapters_spec="1-2", upload=True, api=api(server))
    last = [json.loads(c["body"]) for c in server.calls if c["path"].endswith("/manifest")][-1]
    assert [c["status"] for c in last["chapters"]] == ["ready", "ready", "pending"]
    assert sorted(p.name for p in (tmp_path / "chapters").iterdir()) == ["01.json", "02.json"]


def test_error_is_reported_to_api_and_reraised(tmp_path, synth_file, segmenter, nlp, server):
    class Boom:
        model_name, model_version, mode = "m", "", "mock"

        def complete(self, requests):
            raise RuntimeError("model padł")

    with pytest.raises(Exception, match="model padł"):
        run(999, out_dir=tmp_path, mock=True, source_file=synth_file, segmenter=segmenter, nlp=nlp, llm=Boom(), upload=True, api=api(server), log=lambda *a: None)
    last = server.calls[-1]
    body = json.loads(last["body"])
    assert last["path"].endswith("/status") and body["state"] == "error" and "model padł" in body["message"]
    assert json.loads((tmp_path / "report.json").read_text())["error"].endswith("model padł")


def test_cli_run_mock(tmp_path, synth_file, capsys, monkeypatch):
    monkeypatch.delenv("EG_LLM_MODEL", raising=False)
    rc = cli.main(["run", "--book", "999", "--mock", "--chapters", "1", "--out", str(tmp_path / "o"), "--source-file", str(synth_file)])
    out = json.loads(capsys.readouterr().out)
    assert rc == 0 and out["chapters_requested"] == [1] and (tmp_path / "o" / "manifest.json").exists() and (tmp_path / "o" / "chapters" / "01.json").exists()


def test_cli_real_run_without_model_fails_cleanly(tmp_path, synth_file, capsys, monkeypatch):
    monkeypatch.delenv("EG_LLM_MODEL", raising=False)
    rc = cli.main(["run", "--book", "999", "--out", str(tmp_path / "o"), "--source-file", str(synth_file)])
    assert rc == 1 and "EG_LLM_MODEL" in capsys.readouterr().err


def test_validation_runs_per_chapter_not_on_growing_package(tmp_path, synth_file, segmenter, nlp):
    res = _run(tmp_path, synth_file, segmenter, nlp)
    # 3 rozdziały + 4 zapisy manifestu (początkowy + po każdym rozdziale) = 7 walidacji, każda małego dokumentu
    assert res.report["timing"]["calls"]["validate"] == 7
