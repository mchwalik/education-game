"""Tor H (04.12.2026): pierwszy dźwięk NOWEJ książki bez czekania na manifest. Worker zleca batch 1 z from_sid =
g<num>:c01:s0001; manifest powstaje dopiero po odpowiedziach modelu językowego, więc szybki start audio bierze batch 1
z definicji (pierwsze zdanie książki), a tekst okna z pliku częściowego EN joba tekstu (zapis przed manifestem).
Atrapa modelu językowego, bez sieci."""

import json
import subprocess
from pathlib import Path

import pytest
import yaml

from eg_pipeline import audio_build as ab
from eg_pipeline import audio_text as at
from eg_pipeline import quick_text as qt
from tests.test_audio_from_en import Br, Clock
from tests.test_text_window import Sink, _run, _sents

ROOT = Path(__file__).resolve().parents[2]
WF = ROOT / ".github" / "workflows"


def test_is_book_start():
    assert ab.is_book_start(113, "g113:c01:s0001") and ab.is_book_start("113", "g113:c1:s1")
    assert not ab.is_book_start(113, "g114:c01:s0001")  # inna książka
    assert not ab.is_book_start(113, "g113:c01:s0002") and not ab.is_book_start(113, "g113:c02:s0001")
    assert not ab.is_book_start(113, "") and not ab.is_book_start(113, "g113:c01:s0001;x")


@pytest.fixture
def qtarget(monkeypatch, tmp_path):
    out = tmp_path / "out.txt"
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    monkeypatch.setenv("REPO", "o/r")
    monkeypatch.setenv("GH_TOKEN", "t")
    from eg_pipeline import ghbranch

    state = {"m": None}
    monkeypatch.setattr(ghbranch.GitHubBranch, "get_json", lambda self, path: (state["m"], "sha" if state["m"] else None))

    def run(*args):
        out.write_text("")
        assert ab.main(["quick-target", "--book", "113", *args]) == 0
        return dict(line.split("=", 1) for line in out.read_text().splitlines())

    return run, state, tmp_path


def test_quick_target_new_book_without_manifest(qtarget):
    run, state, tmp = qtarget
    r = run("--batches", "1", "--from-sid", "g113:c01:s0001", "--wait-text", "--save-manifest", str(tmp / "m.json"))
    assert (r["skip"], r["batch"], r["text"], r["newbook"]) == ("false", "1", "wait", "true")
    assert not (tmp / "m.json").exists()  # brak manifestu -> tekst lokalny (tor K) pomijany w workflow
    # bez --wait-text (wywołanie ręczne / pełne audio): jak dotąd — brak batcha -> pominięcie
    assert run("--batches", "1", "--from-sid", "g113:c01:s0001")["skip"] == "true"
    # inne miejsce niż początek książki: bez manifestu nie wiadomo, który to batch
    assert run("--batches", "1", "--from-sid", "g113:c03:s0010", "--wait-text")["skip"] == "true"
    # batch 1 spoza zlecenia (np. run '2-3' Workera)
    assert run("--batches", "2-3", "--from-sid", "g113:c01:s0001", "--wait-text")["reason"] == "not-in-range"
    # manifest już jest -> zwykła ścieżka (granice z manifestu), bez znacznika newbook
    state["m"] = {"batches": [{"n": 1, "first_sid": "g113:c01:s0001", "last_sid": "g113:c01:s0056", "status": "processing"}]}
    r = run("--batches", "1", "--from-sid", "g113:c01:s0001", "--wait-text", "--save-manifest", str(tmp / "m.json"))
    assert (r["batch"], r["text"]) == ("1", "wait") and "newbook" not in r and (tmp / "m.json").exists()


def test_wait_full_only_ignores_partial():
    sids = [f"g16:c06:s{i:04d}" for i in range(100, 112)]
    from tests.test_audio_from_en import _doc

    part, full = "books/16/batches/006.partial.json", "books/16/batches/006.json"
    br = Br([(1, part, _doc(sids, en_only=True))])
    clk = Clock()
    doc, kind, _ = at.wait_for_text(br, 16, 6, sids[0], 30, now=clk.now, sleep=clk.sleep, log=lambda m: None, full_only=True)
    assert doc is None and kind == "timeout" and all(c == full for c in br.calls)
    br = Br([(0, full, _doc(sids, partial=False))])
    br.calls = [part]  # licznik prób Br liczy odczyty pliku częściowego; pełny od razu
    doc, kind, _ = at.wait_for_text(br, 16, 6, sids[0], 30, now=clk.now, sleep=clk.sleep, log=lambda m: None, full_only=True)
    assert kind == "full" and doc is not None


def test_new_book_en_partial_before_manifest_and_same_sids(tmp_path, synth_file, segmenter, nlp):
    """Nowa książka (gałąź bez manifestu), from_sid = pierwsze zdanie: plik częściowy EN trafia na gałąź PRZED manifestem
    (szybki start nie czeka na model językowy), a jego zdania = początek pełnego batcha 1 (sid, text, tokeny)."""
    sink = Sink()
    res = _run(tmp_path, synth_file, segmenter, nlp, sink=sink, from_sid="g999:c01:s0001", window=3)
    part, man, full = "books/999/batches/001.partial.json", "books/999/manifest.json", "books/999/batches/001.json"
    first = {p: next(i for i, (_op, q) in enumerate(sink.ops) if q == p) for p in (part, man, full)}
    assert first[part] < first[man] < first[full]
    full_doc = json.loads(sink.files[full])
    # pierwsza wersja pliku częściowego = EN (kolejne: okno z tłumaczeniem)
    en = json.loads(_first_put(sink, part))
    assert en["partial"]["en_only"] and en["partial"]["from_sid"] == "g999:c01:s0001"
    sids_full = [s["sentence_id"] for s in _sents(full_doc)]
    sids_en = [s["sentence_id"] for s in _sents(en)]
    assert sids_full[0] == "g999:c01:s0001" and sids_en == sids_full[: len(sids_en)]
    assert res.manifest["batches"][0]["first_sid"] == "g999:c01:s0001"
    assert qt.compare(en, full_doc) == []  # ta sama kontrola co krok workflow „Zgodność okna nowej książki z pełnym batchem”
    # okno audio z pliku EN mieści się w zakresie batcha 1 z manifestu (first_sid..last_sid)
    b1 = res.manifest["batches"][0]
    from eg_pipeline.batches import _sid_order

    assert all(_sid_order(b1["first_sid"]) <= _sid_order(s) <= _sid_order(b1["last_sid"]) for s in sids_en)


def _first_put(sink, path):
    return sink.first_puts[path]


def test_workflow_new_book_steps():
    text = (WF / "audio.yml").read_text(encoding="utf-8")
    quick = yaml.safe_load(text)["jobs"]["quick"]
    by = {st.get("name", ""): st for st in quick["steps"]}
    names = list(by)
    wait = by["Czekaj na manifest (nowa książka)"]["run"]
    assert "c0*1:s0*1" in wait and "BASH_REMATCH[1]" in wait  # początek książki -> bez czekania
    for n in ("Cache segmentacji książki (tekst okna w jobie audio)", "Tekst okna w tle (bez torcha)"):
        assert "steps.t.outputs.newbook != 'true'" in by[n]["if"]
    chk = by["Zgodność okna nowej książki z pełnym batchem"]
    assert "steps.t.outputs.newbook == 'true'" in chk["if"] and "--full" in chk["run"]
    assert names.index("Zgodność okna nowej książki z pełnym batchem") > names.index("Metadane szybkiego startu (partial)")


def test_wait_step_shell_regex():
    """Regex kroku czekania (bash): początek książki tylko dla tej samej książki."""
    step = yaml.safe_load((WF / "audio.yml").read_text(encoding="utf-8"))["jobs"]["quick"]["steps"]
    run = next(s for s in step if s.get("name") == "Czekaj na manifest (nowa książka)")["run"]
    line = next(x for x in run.splitlines() if "BASH_REMATCH" in x).strip()
    script = f'num=113; FROM_SID="$1"\n{line}\n  echo skip; exit 0\nfi\necho wait\n'

    def out(sid):
        return subprocess.run(["bash", "-c", script, "_", sid], capture_output=True, text=True, check=True).stdout.strip()

    assert out("g113:c01:s0001") == "skip" and out("g113:c1:s1") == "skip"
    assert out("g11:c01:s0001") == "wait" and out("g113:c01:s0002") == "wait" and out("g1130:c01:s0001") == "wait"
