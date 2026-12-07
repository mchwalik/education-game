"""Zdania „z codziennego języka” (games.daily): wybór lematów, walidacja odpowiedzi modelu, zapis w batchu, cache, tryb mock."""

import json
from types import SimpleNamespace

import pytest

from eg_pipeline import daily as D
from eg_pipeline import enrich as enrich_mod
from eg_pipeline.batch_run import run_batches
from eg_pipeline.cache import ResponseCache
from eg_pipeline.config import LLMConfig
from eg_pipeline.llm import LLMResponse, MockLLM, request_key
from eg_pipeline.prompts import DAILY_PROMPT_VERSION, SYSTEM_DAILY
from eg_pipeline.validate import validate_batch_file

from .daily_book import DAILY_TEXT


@pytest.fixture(autouse=True)
def _atrapa_align(monkeypatch):
    from eg_pipeline import _align_stub

    monkeypatch.setattr(enrich_mod, "align_ctx", _align_stub.align_ctx)


def S(text, pn=()):
    """Atrapa zdania książki do BookGuard: tokeny z flagą pn."""
    toks = [SimpleNamespace(t=w, pn=(w in pn)) for w in text.replace(".", "").split()]
    return SimpleNamespace(text=text, tokens=toks)


PICK = ("forget", "VERB", "zapomnieć")


def good(**kw):
    e = {"k": 1, "en": "I forgot my umbrella at home today.", "pl": "Dziś zostawiłem parasol w domu.", "f": "forgot",
         "x": ["painted", "swam", "folded"], "s": ["ladder", "Nie da się zapomnieć drabiny.", "narzędzia", "zapomniał", "drabina"]}
    e.update(kw)
    return e


def one(e, nlp=None, sents=(), pick=PICK):
    res = D.build_items({1: e}, [pick], 45, 3, list(sents), nlp)
    return res


# --- prompt / wersja -------------------------------------------------------------------------------------------------------
def test_prompt_has_contract_rules():
    assert DAILY_PROMPT_VERSION == "daily-v2" and f'"v": "{DAILY_PROMPT_VERSION}"' in SYSTEM_DAILY
    for needle in ("5 to 12 words", "A2-B1", "neither the first nor the last word", "no proper names", "exactly 3 distractors",
                   "exactly ONE of the 4 words may fit", "CLEARLY DIFFERENT", '"s":null', "NOT from a book"):
        assert needle in SYSTEM_DAILY, needle


def test_request_key_contains_prompt_version_and_system():
    cfg = LLMConfig()
    rq = D.build_request([PICK], 3, cfg)
    assert json.loads(rq.user)["v"] == DAILY_PROMPT_VERSION and rq.stage == "enrich_daily"
    rq2 = D.build_request([PICK], 3, cfg)
    assert request_key("m", rq, "s") == request_key("m", rq2, "s")
    rq2.system = rq2.system + " zmiana"  # inna treść promptu => inny klucz cache
    assert request_key("m", rq, "s") != request_key("m", rq2, "s")
    rq3 = D.build_request([PICK], 3, cfg)
    rq3.user = rq3.user.replace(DAILY_PROMPT_VERSION, "daily-v9")  # inna wersja w payloadzie => inny klucz
    assert request_key("m", rq, "s") != request_key("m", rq3, "s")


def test_want_count():
    assert D.want_count(3) == 12 and D.want_count(0) == 12 and D.want_count(20) == 20 and D.want_count(999) == D.DAILY_MAX


# --- wybór lematów ---------------------------------------------------------------------------------------------------------
def _tok(lem, upos, gl="gl", pn=False, func=False, t=None):
    return SimpleNamespace(t=t or lem, lem=lem, upos=upos, gl=gl, pn=pn, func=func)


def _sent(*toks):
    return SimpleNamespace(tokens=list(toks), text=" ".join(t.t for t in toks))


def test_select_lemmas_even_deterministic_and_filters():
    words = [f"word{chr(97 + i // 26)}{chr(97 + i % 26)}" for i in range(50)]
    words = [w.replace("word", "w") + "xx" for w in words]
    toks = [_tok(w, "NOUN", "gl_" + w) for w in words]
    toks += [_tok("Anne", "PROPN"), _tok("the", "DET", func=True), _tok("go", "VERB", func=False, gl=""), _tok("be", "AUX"),
             _tok("ab", "NOUN"), _tok("kill", "VERB"), _tok("tw0x", "NOUN"), _tok("quick", "ADJ", pn=True)]
    sents = [_sent(*toks[i : i + 5]) for i in range(0, len(toks), 5)]
    a = D.select_lemmas(sents, None, 10)
    assert a == D.select_lemmas(sents, None, 10) and len(a) == 10
    lems = [x[0] for x in a]
    assert all(w in words for w in lems) and len(set(lems)) == 10
    idx = [words.index(w) for w in lems]
    assert idx == sorted(idx) and idx[0] == 0 and idx[-1] >= 40  # równomiernie po całym batchu
    assert D.select_lemmas(sents, None, 500)[0][2] == "gl_" + words[0] and len(D.select_lemmas(sents, None, 500)) == 50
    assert D.select_lemmas([], None, 5) == []


def test_select_lemmas_uses_lexicon_gloss():
    from eg_pipeline.lexicon import Lexicon, lex_key

    lex = Lexicon()
    lex.add(lex_key("garden", "NOUN"), "ogród")
    out = D.select_lemmas([_sent(_tok("garden", "NOUN", gl=""), _tok("table", "NOUN", gl=""))], lex, 5)
    assert out == [("garden", "NOUN", "ogród")]  # „table” bez glosy odpada


# --- walidacja elementu ----------------------------------------------------------------------------------------------------
def test_valid_item_structure_with_spacy(nlp):
    res = one(good(), nlp)
    assert res.warnings == [] and len(res.items) == 1
    it = res.items[0]
    assert it["id"] == "d45-b003-01"
    assert it["toks"] == [["I", 1], ["forgot", 0], ["my", 1], ["umbrella", 0], ["at", 1], ["home", 0], ["today", 0]]
    assert it["target"] == {"i": 1, "form": "forgot", "lemma": "forget", "pos": "verb", "gl": "zapomnieć"}
    g = it["gap"]
    assert (g["pre"], g["answer"], g["post"]) == ("I", "forgot", "my umbrella at home today.")
    assert " ".join([g["pre"], g["answer"], g["post"]]) == it["en"]
    assert len(g["opts"]) == 4 and len(set(g["opts"])) == 4 and "forgot" in g["opts"]
    assert it["sub"]["orig"] == "forgot" and it["sub"]["sub"] == "ladder"
    assert [w for w, _f in it["toks"]] == [w.strip(".") for w in it["en"].split()]


def test_func_flags_fallback_without_spacy():
    res = one(good(), None)
    assert [f for _w, f in res.items[0]["toks"]] == [1, 0, 1, 0, 1, 0, 0]


def test_options_order_is_deterministic():
    a, b = one(good()).items[0], one(good()).items[0]
    assert a["gap"]["opts"] == b["gap"]["opts"]


def test_func_target_rejected(nlp):
    res = one(good(en="We can forget about it today.", f="about", x=["table", "green", "bread"]), nlp, pick=("about", "ADV", "o"))
    assert not res.items and "słowo docelowe jest funkcyjne" in res.rejected


def test_lemma_mismatch_rejected_with_spacy(nlp):
    res = one(good(en="She walked home after the long day.", f="walked", x=["painted", "swam", "folded"]), nlp)
    assert not res.items and any("nie pochodzi od lematu" in k for k in res.rejected)


BAD = [
    ("za krótkie", dict(en="I forgot it.", f="forgot"), "liczba wyrazów poza 5–12"),
    ("za długie", dict(en="I forgot my umbrella at home today and then went out to the shop again."), "liczba wyrazów poza 5–12"),
    ("brak kropki", dict(en="I forgot my umbrella at home today"), "zdanie bez kropki/?/! na końcu"),
    ("cyfra", dict(en="I forgot my 2 umbrellas at home today."), "wyraz z cyfrą, znakiem specjalnym lub pusty"),
    ("przecinek", dict(en="I forgot, my umbrella at home today."), "interpunkcja wewnątrz zdania (poza kropką na końcu)"),
    ("forma nieobecna", dict(f="remember"), "forma docelowa nie występuje w zdaniu"),
    ("target pierwszy", dict(en="Forgot my umbrella at home today again.", f="Forgot"), "słowo docelowe pierwsze lub ostatnie"),
    ("target ostatni", dict(en="I left my umbrella at home, forgot.", f="forgot"), "interpunkcja wewnątrz zdania (poza kropką na końcu)"),
    ("target ostatni 2", dict(en="My umbrella is at home I forgot.", f="forgot"), "słowo docelowe pierwsze lub ostatnie"),
    ("wielka litera", dict(en="I forgot my umbrella at Home today."), "wielka litera w środku (nazwa własna?)"),
    ("słowo zakazane", dict(en="I forgot my gun at home today."), "słowo niedozwolone (przemoc/używki/dorosłe)"),
    ("dystraktor = odpowiedź", dict(x=["forgot", "swam", "folded"]), "dystraktory: powtórzone, nieproste albo ta sama rodzina form"),
    ("dystraktory powtórzone", dict(x=["swam", "swam", "folded"]), "dystraktory: powtórzone, nieproste albo ta sama rodzina form"),
    ("dystraktor ta sama rodzina", dict(x=["forgots", "swam", "folded"]), "dystraktory: powtórzone, nieproste albo ta sama rodzina form"),
    ("dystraktory 2", dict(x=["swam", "folded"]), "dystraktory: potrzebne dokładnie 3 napisy"),
    ("pl = en", dict(pl="I forgot my umbrella at home today."), "złe tłumaczenie pl"),
    ("brak pl", dict(pl=""), "brak pola en/pl/f"),
]


@pytest.mark.parametrize("name,patch,reason", BAD, ids=[b[0] for b in BAD])
def test_rejections(name, patch, reason):
    res = one(good(**patch))
    assert not res.items, name
    assert res.rejected == {reason: 1}, res.rejected
    assert any("odrzucono zdanie" in w for w in res.warnings)  # ostrzeżenie, nie wyjątek


def test_copy_of_book_sentence_and_names_rejected():
    book = [S("She forgot her umbrella at home today again and again.")]
    res = one(good(en="She forgot her umbrella at home today again."), None, book)  # wspólny ciąg ≥ 6 wyrazów
    assert res.rejected == {"kopia zdania z książki": 1}
    res = one(good(en="I forgot my umbrella at home today."), None, [S("I forgot my umbrella at home today.")])
    assert res.rejected == {"kopia zdania z książki": 1}
    res = one(good(en="I forgot my umbrella at marilla today."), None, [S("Marilla walked home.", pn=("Marilla",))])
    assert res.rejected == {"nazwa własna z książki": 1}
    ok = one(good(), None, [S("The weather was cold and grey.")])
    assert len(ok.items) == 1


@pytest.mark.parametrize("s", [None, ["forgot", "x", "y", "a", "b"], ["seven", "x", "y", "a", "b"], ["red", "x", "y", "a", "b"],
                               ["ladders ", "x", "y"], "nope", ["ladder", "", "y", "a", "b"]])
def test_bad_sub_keeps_item_with_null_sub(s):
    res = one(good(s=s))
    assert len(res.items) == 1 and res.items[0]["sub"] is None and res.warnings == []


def test_missing_and_duplicate_items_pass_with_what_is_valid():
    picked = [("forget", "VERB", "zapomnieć"), ("wash", "VERB", "myć"), ("cook", "VERB", "gotować"), ("open", "VERB", "otwierać")]
    raw = {1: good(),
           2: good(k=2, en="I forgot my umbrella at home today.", f="forgot"),  # to samo zdanie (powtórka)
           3: good(k=3, en="They cook dinner every evening together.", f="cook", x=["paint", "swim", "fold"])}
    res = D.build_items(raw, picked, 45, 3, [], None)
    assert [i["id"] for i in res.items] == ["d45-b003-01", "d45-b003-03"]  # k=2 odrzucony (kopia zdania z k=1... i forma/lemat), k=4 brak
    assert res.requested == 4 and res.rejected.get("model nie zwrócił elementu") == 1
    assert any("2 z 4 zdań" in w for w in res.warnings)


def test_parse_shape():
    rq = D.build_request([PICK], 1, LLMConfig())
    assert D.parse(rq, {"d": [{"k": 1}, {"k": 1}, "x"]}) == {1: {"k": 1}}
    for bad in ({}, {"d": "x"}, [], {"d": [{"nok": 1}]}):
        with pytest.raises(ValueError):
            D.parse(rq, bad)


def test_split_halves_items():
    rq = D.build_request([(f"w{i}xx", "NOUN", "g") for i in range(6)], 2, LLMConfig())
    parts = D.make_split(LLMConfig())(rq)
    assert [len(json.loads(q.user)["items"]) for q, _ in parts] == [3, 3] and parts[0][0].custom_id.endswith("a")
    assert D.make_split(LLMConfig())(D.build_request([PICK], 2, LLMConfig())) is None


# --- przebieg batchy (atrapa) ----------------------------------------------------------------------------------------------
@pytest.fixture(scope="module")
def book_file(tmp_path_factory):
    p = tmp_path_factory.mktemp("daily") / "998.txt"
    p.write_text(DAILY_TEXT, encoding="utf-8", newline="")
    return p


def _rb(tmp_path, book_file, segmenter, nlp, spec="2", llm=None, cfg=None, **kw):
    cfg = cfg or LLMConfig()
    cfg.enrich_mode = "lite"
    cfg.lexicon_path = str(tmp_path / "lex.json")
    return run_batches(998, out_dir=tmp_path / "out", batches_spec=spec, mock=True, source_file=book_file, segmenter=segmenter, nlp=nlp,
                       log=lambda *a: None, llm_cfg=cfg, target=30, first=20, llm=llm, **kw)


def test_run_batches_mock_writes_daily(tmp_path, book_file, segmenter, nlp):
    res = _rb(tmp_path, book_file, segmenter, nlp, "1-3")
    for n in (1, 2, 3):
        doc = json.loads((tmp_path / "out" / "batches" / f"{n:03d}.json").read_text(encoding="utf-8"))
        assert validate_batch_file(doc, res.manifest)[0] == "ok"
        daily = doc["chapters"][0]["games"]["daily"]
        assert all("daily" not in c["games"] for c in doc["chapters"][1:])  # cała lista w pierwszym fragmencie
        assert len(daily) >= 12
        ids = [d["id"] for d in daily]
        assert len(set(ids)) == len(ids) and all(i.startswith(f"d998-b{n:03d}-") for i in ids)
        sents = {s["text"].lower() for c in doc["chapters"] for s in c["sentences"]}
        lex = {l for c in doc["chapters"] for l in c["lexicon"]}
        for d in daily:
            assert 5 <= len(d["toks"]) <= 12 and d["en"].lower() not in sents
            assert d["target"]["lemma"] in lex  # słowo docelowe ze słownika batcha
            assert " ".join(x for x in (d["gap"]["pre"], d["gap"]["answer"], d["gap"]["post"]) if x) == d["en"]
            assert d["toks"][d["target"]["i"]][0] == d["gap"]["answer"] == d["target"]["form"]
            assert len(set(d["gap"]["opts"])) == 4 and d["gap"]["answer"] in d["gap"]["opts"]
            assert d["sub"] is None or d["sub"]["sub"] != d["sub"]["orig"]
    assert res.report["daily"]["enabled"] is True and res.report["daily"]["accepted"] == res.report["daily"]["requested"] >= 36
    assert res.report["llm"]["by_stage"]["enrich_daily"]["requests"] == 3


def test_daily_count_follows_game_candidates(tmp_path, book_file, segmenter, nlp):
    cfg = LLMConfig()
    cfg.games_per_chapter = 40  # dużo kandydatów gier -> więcej zdań niż minimum 12
    res = _rb(tmp_path, book_file, segmenter, nlp, "2", cfg=cfg)
    doc = json.loads((tmp_path / "out" / "batches" / "002.json").read_text(encoding="utf-8"))
    n_daily = len(doc["chapters"][0]["games"]["daily"])
    base = _rb(tmp_path / "b", book_file, segmenter, nlp, "2")  # domyślnie 8 gier na rozdział -> minimum 12 zdań
    assert n_daily > 12 and base.report["daily"]["accepted"] == 12 and res.report["daily"]["accepted"] == n_daily


def test_daily_disabled(tmp_path, book_file, segmenter, nlp):
    cfg = LLMConfig()
    cfg.daily_enabled = False
    res = _rb(tmp_path, book_file, segmenter, nlp, "2", cfg=cfg)
    doc = json.loads((tmp_path / "out" / "batches" / "002.json").read_text(encoding="utf-8"))
    assert all("daily" not in c["games"] for c in doc["chapters"]) and validate_batch_file(doc, res.manifest)[0] == "ok"
    assert "enrich_daily" not in res.report["llm"]["by_stage"] and res.report["daily"]["enabled"] is False


class FlakyLLM(MockLLM):
    """Atrapa, której zadanie „daily” zwraca: garbage / połowę elementów z błędami."""

    def __init__(self, mode):
        super().__init__()
        self.how = mode
        self.calls = []

    def complete(self, requests):
        out = []
        for rq in requests:
            if rq.stage != "enrich_daily":
                out += super().complete([rq])
                continue
            self.calls.append(rq.custom_id)
            if self.how == "garbage":
                r = LLMResponse(rq.custom_id, "to nie jest JSON")
            else:  # tylko co trzeci element + jeden zepsuty
                data = json.loads(super().complete([rq])[0].text)["d"]
                keep = [e for i, e in enumerate(data) if i % 3 == 0]
                keep[0]["en"] = "Too short."
                r = LLMResponse(rq.custom_id, json.dumps({"d": keep}))
            out.append(r)
        return out


def test_model_garbage_batch_passes_without_daily(tmp_path, book_file, segmenter, nlp):
    llm = FlakyLLM("garbage")
    res = _rb(tmp_path, book_file, segmenter, nlp, "2", llm=llm)
    doc = json.loads((tmp_path / "out" / "batches" / "002.json").read_text(encoding="utf-8"))
    assert all("daily" not in c["games"] for c in doc["chapters"]) and validate_batch_file(doc, res.manifest)[0] == "ok"
    assert any("batch bez games.daily" in w for w in res.report["warnings"]) and len(llm.calls) == 2  # 2 próby


def test_too_few_items_batch_passes_with_what_is_valid(tmp_path, book_file, segmenter, nlp):
    res = _rb(tmp_path, book_file, segmenter, nlp, "2", llm=FlakyLLM("partial"))
    doc = json.loads((tmp_path / "out" / "batches" / "002.json").read_text(encoding="utf-8"))
    daily = doc["chapters"][0]["games"]["daily"]
    assert 1 <= len(daily) < 12 and validate_batch_file(doc, res.manifest)[0] == "ok"
    assert any("odrzucono zdanie" in w for w in res.report["warnings"]) and any("zdań (reszta odrzucona)" in w for w in res.report["warnings"])
    assert res.report["daily"]["rejected"]


class CountingMock(MockLLM):
    def __init__(self):
        super().__init__()
        self.daily_calls = 0

    def complete(self, requests):
        self.daily_calls += sum(1 for r in requests if r.stage == "enrich_daily")
        return super().complete(requests)


def test_daily_response_is_cached(tmp_path):
    from eg_pipeline.enrich import run_json

    cfg = LLMConfig()
    picked = [("garden", "NOUN", "ogród"), ("walk", "VERB", "chodzić")]
    rq = D.build_request(picked, 1, cfg)
    cache = ResponseCache(tmp_path / "c", "mock-llm", salt="x")
    llm = CountingMock()
    a = run_json(llm, [rq], D.parse, cache=cache)[rq.custom_id]
    b = run_json(llm, [D.build_request(picked, 1, cfg)], D.parse, cache=cache)[rq.custom_id]
    assert llm.daily_calls == 1 and cache.hits == 1 and a == b
    # inna lista lematów = inne żądanie = brak trafienia
    rq2 = D.build_request(picked[:1], 1, cfg)
    run_json(llm, [rq2], D.parse, cache=cache)
    assert llm.daily_calls == 2


def test_mock_daily_all_pos_valid(nlp):
    from eg_pipeline.mock_data import mock_answer

    picked = [("garden", "NOUN", "ogród"), ("walk", "VERB", "chodzić"), ("quiet", "ADJ", "cichy"), ("slowly", "ADV", "wolno")]
    payload = json.loads(D.build_request(picked, 1, LLMConfig()).user)
    res = D.build_items(D.parse(None, mock_answer(payload)), picked, 1, 1, [], nlp)
    assert len(res.items) == 4 and res.warnings == [], res.warnings


def test_gls_kept_only_when_list_matches_words():
    words = good()["en"].rstrip(".").split(" ")
    gl = [f"p{i}" for i in range(len(words))]
    r1 = one(good(w=gl))
    assert r1.items and r1.items[0]["gls"] == gl
    r2 = one(good(w=["a", "b"]))          # zła długość: element zostaje, bez glos
    assert r2.items and "gls" not in r2.items[0]
    r3 = one(good())                      # brak pola w
    assert r3.items and "gls" not in r3.items[0]
