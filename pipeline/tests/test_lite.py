"""Tryb lite (EG_ENRICH_MODE=lite, „wariant A”): model zwraca tylko pl + pary + frazy, `ctx` z align_ctx, `gl` ze słownika."""

import json

import pytest

from eg_pipeline import enrich as enrich_mod
from eg_pipeline.config import LLMConfig
from eg_pipeline.lexicon import Lexicon, lex_key
from eg_pipeline.pipeline import run
from eg_pipeline.prompts import PROMPT_VERSION, PROMPT_VERSION_LITE, SYSTEM_SENTENCES_LITE, prompt_version
from eg_pipeline.validate import validate_chapter_package


@pytest.fixture(autouse=True)
def _atrapa_align(monkeypatch):
    """Bez sieci i bez modelu HF: domyślnie atrapa align (same None); testy ctx podstawiają własną funkcję."""
    from eg_pipeline import _align_stub

    monkeypatch.setattr(enrich_mod, "align_ctx", _align_stub.align_ctx)


def _lite_cfg(**kw) -> LLMConfig:
    cfg = LLMConfig()
    cfg.enrich_mode = "lite"
    for k, v in kw.items():
        setattr(cfg, k, v)
    return cfg


def _run(tmp_path, synth_file, segmenter, nlp, cfg, **kw):
    return run(999, out_dir=tmp_path, mock=True, source_file=synth_file, segmenter=segmenter, nlp=nlp, log=lambda *a: None,
               llm_cfg=cfg, **kw)


def test_prompt_versions():
    assert PROMPT_VERSION == "enrich-v3.4" and PROMPT_VERSION_LITE == "enrich-lite-v4"
    assert prompt_version("full") == PROMPT_VERSION
    assert prompt_version("lite") == PROMPT_VERSION_LITE != PROMPT_VERSION
    assert '"task": "sentences_lite"' in SYSTEM_SENTENCES_LITE


def test_lite_v3_shares_v33_rules_with_full():
    """enrich-lite-v3: reguły tłumaczenia i fraz z enrich-v3.3 — te same stałe w obu promptach."""
    from eg_pipeline import prompts as P

    lite, full = P.SYSTEM_SENTENCES_LITE, P.SYSTEM_SENTENCES
    for const in (P._RULES_PL, P._PHRASES_ALWAYS, P._PHRASES_INFLECTED, P._PHRASES_BANNED, P._PHRASE_LABEL):
        assert const in lite and const in full
    for needle in ('"wie pan"/"widzi pan"', '"Mrs." -> "pani", "Mr." -> "pan", "Miss" -> "panna"', "LOWER CASE",
                   "NEVER keep quotation marks", 'EACH of them that is direct speech starts with "— "',
                   '"felt sorry" ->\n  "feel sorry"', '"in this case", "just as"', "question tags", "at least 2 words"):
        assert needle in lite, needle
    # zakazy zawężone jak w v3.3: bez starych przykładów lite-v2
    for gone in ('"very much"', '"because of"', '"in the middle"', '"be glad to see"', "never skip them"):
        assert gone not in lite, gone


def test_config_mode(monkeypatch):
    monkeypatch.delenv("EG_ENRICH_MODE", raising=False)
    assert LLMConfig().enrich_mode == "lite"  # domyślnie lite (decyzja Marcina 03.12.2026)
    monkeypatch.setenv("EG_ENRICH_MODE", "FULL")
    assert LLMConfig().enrich_mode == "full"
    monkeypatch.setenv("EG_ENRICH_MODE", "LITE")
    assert LLMConfig().enrich_mode == "lite"
    monkeypatch.setenv("EG_ENRICH_MODE", "cheap")
    with pytest.raises(ValueError):
        LLMConfig()


def test_lite_mock_run_validates_and_uses_lexicon(tmp_path, synth_file, segmenter, nlp):
    lex_path = tmp_path / "shared" / "lexicon.json"
    res = _run(tmp_path / "a", synth_file, segmenter, nlp, _lite_cfg(lexicon_path=str(lex_path), lexicon_per_request=5))
    rep = res.report
    assert rep["enrich_mode"] == "lite" and rep["prompt_version"] == PROMPT_VERSION_LITE
    stages = rep["llm"]["by_stage"]
    assert stages["enrich_lexicon"]["requests"] >= 2  # porcje po 5 lematów
    assert rep["lexicon"]["known_before"] == 0 and rep["lexicon"]["added"] == rep["lexicon"]["total"] > 0
    lex = json.loads(lex_path.read_text(encoding="utf-8"))["entries"]
    for n in res.report["chapters_processed"]:
        pkg = json.loads((tmp_path / "a" / "chapters" / f"{n:02d}.json").read_text(encoding="utf-8"))
        assert validate_chapter_package(pkg)[0] != "błędy"
        for s in pkg["sentences"]:
            assert s["pl"].startswith("[PL] ")
            for t in s["tokens"]:
                if not t["func"] and not t.get("pn") and t["upos"] in enrich_mod.CONTENT_UPOS:
                    assert t["gl"] == f"gl({t['lem']})" == lex[lex_key(t["lem"], t["upos"])]["gl"]
    # drugi przebieg z tym samym słownikiem: zero zapytań o glosy (wszystkie lematy znane)
    res2 = _run(tmp_path / "b", synth_file, segmenter, nlp, _lite_cfg(lexicon_path=str(lex_path)))
    assert "enrich_lexicon" not in res2.report["llm"]["by_stage"]
    assert res2.report["lexicon"]["added"] == 0


def test_lite_ctx_from_align(tmp_path, synth_file, segmenter, nlp, monkeypatch):
    calls = []

    def fake_align(en_tokens, pl, content_mask):
        calls.append((en_tokens, pl, content_mask))
        assert len(en_tokens) == len(content_mask)
        return [pl.split()[1] if m else None for m in content_mask]  # słowo z `pl` -> ctx jest podciągiem tłumaczenia

    monkeypatch.setattr(enrich_mod, "align_ctx", fake_align)
    res = _run(tmp_path, synth_file, segmenter, nlp, _lite_cfg())
    assert calls
    pkg = json.loads((tmp_path / "chapters" / "01.json").read_text(encoding="utf-8"))
    content = [(s, t) for s in pkg["sentences"] for t in s["tokens"] if "gl" in t]
    assert content and all(t["ctx"] in s["pl"] for s, t in content)
    assert not any("nie występuje dosłownie" in w for w in res.report["warnings"])


def test_lite_align_failure_is_warning_not_crash(tmp_path, synth_file, segmenter, nlp, monkeypatch):
    def broken(en_tokens, pl, content_mask):
        raise RuntimeError("boom")

    monkeypatch.setattr(enrich_mod, "align_ctx", broken)
    res = _run(tmp_path, synth_file, segmenter, nlp, _lite_cfg())
    assert any("align_ctx" in w for w in res.report["warnings"])
    pkg = json.loads((tmp_path / "chapters" / "01.json").read_text(encoding="utf-8"))
    assert all("ctx" not in t for s in pkg["sentences"] for t in s["tokens"])


def test_parse_lite_compact_format():
    class T:
        def __init__(self, t):
            self.t, self.prt = t, None

    class S:
        sentence_id = "g1:c01:s0001"
        tokens = [T("He"), T("made"), T("up"), T("his"), T("mind.")]

    parse = enrich_mod._parse_sentences_lite([S()])
    got = parse(None, {"s": [{"id": "g1:c01:s0001", "pl": "Zdecydował się.", "pairs": [[1, 2, "zmyślić"], [None, 2, "x"]],
                               "phrases": [[1, 4, "make up one's mind", "zdecydować się", "Zdecydował się"], [3, 9, "x", "y", "z"],
                                           [None, 2, "x", "y", "z"], [2, 2, "up", "w górę", "się"]]}, ]})
    e = got["g1:c01:s0001"]
    assert e["pairs"] == [{"a": 1, "b": 2, "gl": "zmyślić"}]
    assert [p["label"] for p in e["phrases"]] == ["make up one's mind"]  # indeks poza zdaniem odrzucony
    with pytest.raises(ValueError):
        parse(None, {"s": []})


def test_parse_lexicon_coverage():
    items = [(f"w{i}", "NOUN", f"w{i}") for i in range(10)]
    parse = enrich_mod._parse_lexicon(items)
    ok = parse(None, {str(i): f"g{i}" for i in range(9)})  # 90%: przyjęte, brak -> ostrzeżenie „pusty glos” później
    assert len(ok) == 9 and ok["w0|NOUN"] == "g0"
    with pytest.raises(ValueError):
        parse(None, {str(i): f"g{i}" for i in range(5)})


def test_lexicon_merge_keeps_existing(tmp_path):
    a = Lexicon({"run|VERB": {"gl": "biec"}})
    b = Lexicon({"run|VERB": {"gl": "uciekać"}, "dog|NOUN": {"gl": "pies"}})
    assert a.merge(b) == 1 and a.gl("run|VERB") == "biec" and a.gl("dog|NOUN") == "pies"
    p = tmp_path / "lex.json"
    a.save(p)
    c = Lexicon.load(p)
    assert c.loaded == 2 and "dog|NOUN" in c and Lexicon.load(tmp_path / "brak.json").loaded == 0


def test_thinking_param_from_docs(monkeypatch):
    from eg_pipeline.llm import thinking_param

    assert thinking_param("claude-sonnet-5-5", "off") == {"type": "between_tools"}  # Sonnet 5.5 odrzuca "disabled"
    assert thinking_param("claude-haiku-5-5", "off") == {"type": "disabled"}
    assert thinking_param("claude-sonnet-5", "off") == {"type": "disabled"}
    assert thinking_param("claude-opus-5-5", "off") is None  # nie da się wyłączyć
    assert thinking_param("claude-haiku-5-5", "default") is None
    monkeypatch.delenv("EG_LLM_THINKING", raising=False)
    # po scaleniu z feat/prompt-v3: myślenie domyślnie off w obu trybach
    assert _lite_cfg().thinking_effective == "off" and LLMConfig(enrich_mode="full").thinking_effective == "off"
    assert LLMConfig(thinking="default").thinking_effective == "default"


def test_sync_client_sends_thinking(monkeypatch):
    from eg_pipeline.llm import AnthropicSyncClient, LLMRequest

    sent = {}

    class Msg:
        model, stop_reason, content = "claude-haiku-5-5", "end_turn", []
        usage = None

    class Fake:
        class messages:
            @staticmethod
            def create(**kw):
                sent.update(kw)
                return Msg()

    cfg = _lite_cfg(model="claude-haiku-5-5", token_budget=10**9, sync_concurrency=1)
    AnthropicSyncClient(cfg, client=Fake())._call_once(LLMRequest("x", "sys", "{}", 10))
    assert sent["thinking"] == {"type": "disabled"}



def test_real_align_module_present():
    """Po scaleniu feat/align enrich importuje prawdziwy align (atrapa _align_stub tylko awaryjnie)."""
    from eg_pipeline import align

    assert callable(align.align_ctx)
