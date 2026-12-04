import json

import pytest

from eg_pipeline.annotate import annotate_sentences
from eg_pipeline.config import LLMConfig
from eg_pipeline.enrich import BookState, ChapterJob, EnrichError, enrich_chapter, enrich_sentences, enrich_wave, is_content
from eg_pipeline.llm import LLMResponse, MockLLM
from eg_pipeline.segment import SentenceRec

TEXTS = [
    "Mrs. Rachel lived near a quiet brook.",
    "She would never give up the old fight.",
    "Matthew looked on and saw nothing at all.",
    "The orchard was in a bridal flush of bloom.",
    "Anne ferreted out the secret of the garden.",
    "Marilla said nothing about the great plan.",
    "Diana ran quickly down the long hill road.",
]


@pytest.fixture()
def sents(nlp):
    recs = [SentenceRec(1, 0, i + 1, t) for i, t in enumerate(TEXTS)]
    return annotate_sentences(recs, 45, nlp)


def run(sents, llm=None, cfg=None):
    st = BookState()
    llm = llm or MockLLM()
    cfg = cfg or LLMConfig(sentences_per_request=3, games_per_chapter=3)
    enrich_chapter(sents, 1, llm, cfg, st, {s.sentence_id: s for s in sents})
    return st, llm


def test_mock_fills_translation_gloss_and_ctx(sents):
    st, llm = run(sents)
    assert all(s.pl.startswith("[PL] ") for s in sents)
    for s in sents:
        for t in s.tokens:
            assert (t.gl is not None) == is_content(t)
    assert llm.usage.by_stage["enrich_sentences"]["requests"] == 3  # 7 zdań po 3


def test_phrase_from_seventh_sentence_and_token_ph(sents):
    st, _ = run(sents)
    assert len(st.phrases) == 1
    p = st.phrases[0]
    assert p["key"] == p["label"] and not p["key"].startswith("en:")
    assert p["occurrences"][0]["sentence_id"] == "g45:c01:s0007"
    assert [t.ph for t in sents[6].tokens[:4]] == [0, 0, 0, None]


def test_phrasal_pair_gets_gloss_on_both_tokens(sents):
    run(sents)
    s = sents[4]
    verb = next(t for t in s.tokens if t.prt)
    assert verb.prt["gl"].startswith("gl(") and all(t.prt is verb.prt for t in s.tokens if t.prt)


def test_games_items_and_validator_state(sents):
    st, _ = run(sents)
    g = st.games
    assert len(g["gap"]) == len(g["definition"]) == len(g["substitution"]) == 3
    # rozsypanka: wszystkie pełne zdania rozdziału z 5–8 wyrazami (niezależnie od kandydatów gier)
    from eg_pipeline.enrich import word_count
    want = [s.sentence_id for s in sents if 5 <= word_count(s) <= 8]
    assert [it["sentence_id"] for it in g["scramble"]] == want and want
    assert all(it["validated"] for it in g["gap"]) and {it["validator"] for it in g["gap"]} == {"gap-ambiguity@2"}
    # gry 3 i 4: prawdziwe walidatory @1; atrapa modelu daje podstawienie `lemat-sub` (nieistniejące słowo) — walidator je odrzuca
    assert {it["validator"] for it in g["definition"]} == {"definition-leak@1"}
    assert {it["validator"] for it in g["substitution"]} == {"substitution-check@2"}
    assert not any(it["validated"] for it in g["substitution"])
    assert all(isinstance(it["validated"], bool) for it in g["definition"])
    gap = g["gap"][0]
    assert gap["opts"][0]["w"] == gap["answer"] and len(gap["opts"]) == 4 and len({o["w"] for o in gap["opts"]}) == 4
    assert all(len(d["dist"]) == 3 for d in g["definition"])


def test_gap_pre_post_with_italics_and_punctuation(nlp):
    recs = [SentenceRec(1, 0, 1, '"Come here," she said--and left it.', [(6, 10)])]
    ss = annotate_sentences(recs, 45, nlp)
    assert "_here_," in ss[0].text
    i = next(k for k, t in enumerate(ss[0].tokens) if t.k == "here")
    from eg_pipeline.enrich import _core, _pre_post

    pre, post = _pre_post(ss[0], i)
    assert _core(ss[0].tokens[i].t) == "here"
    assert pre + "here" + post == ss[0].text.replace("_", "") and pre == '"Come ' and post.startswith('," she')


def test_gap_pre_post_reconstruct_sentence(sents):
    st, _ = run(sents)
    by = {s.sentence_id: s for s in sents}
    assert st.games["gap"]
    for it in st.games["gap"]:
        s = by[it["sentence_id"]]
        assert it["pre"] + it["answer"] + it["post"] == s.text.replace("_", "")


class Flaky(MockLLM):
    """Pierwsza odpowiedź to śmieci, kolejne poprawne -> jedno powtórzenie ratuje przebieg."""

    def __init__(self, bad_first=1):
        super().__init__()
        self.n = 0
        self.bad_first = bad_first

    def complete(self, requests):
        out = super().complete(requests)
        self.n += 1
        if self.n <= self.bad_first:
            out[0] = LLMResponse(out[0].custom_id, "to nie jest JSON")
        return out


def test_one_retry_recovers(sents):
    st, llm = run(sents, Flaky(1))
    assert all(s.pl for s in sents)
    assert llm.usage.requests > 3  # powtórzone żądanie


def test_persistent_garbage_raises_enrich_error(sents):
    with pytest.raises(EnrichError, match="s-c01-0000"):
        run(sents, Flaky(99))


def test_model_returning_unknown_sentence_id_is_rejected(sents):
    class Liar(MockLLM):
        def complete(self, requests):
            out = super().complete(requests)
            d = json.loads(out[0].text)
            d["sentences"][0]["id"] = "g45:c09:s9999"
            out[0] = LLMResponse(out[0].custom_id, json.dumps(d))
            return out

    with pytest.raises(EnrichError):
        run(sents, Liar())


def test_word_index_pointing_at_function_word_is_skipped(sents):
    # od 02.12.2026: zły indeks słowa nie wywraca porcji (book #6) — wpis jest pomijany
    class Bad(MockLLM):
        def complete(self, requests):
            out = super().complete(requests)
            for k, r in enumerate(out):
                d = json.loads(r.text)
                if "sentences" in d:
                    d["sentences"][0]["words"].append({"i": 0, "gl": "x", "ctx": "y"})  # „Mrs.” to PROPN -> nietreściowy
                    out[k] = LLMResponse(r.custom_id, json.dumps(d))
            return out

    st = run(sents, Bad())
    assert sents[0].tokens[0].gl != "x" and st is not None


def test_same_phrase_in_two_sentences_merges_occurrences(sents):
    class SamePhrase(MockLLM):
        def complete(self, requests):
            out = super().complete(requests)
            for i, r in enumerate(out):
                d = json.loads(r.text)
                for s in d.get("sentences", []):
                    s["phrases"] = [{"a": 0, "b": 1, "label": "Same  Phrase", "gl": "g", "ctx": "c"}]
                out[i] = LLMResponse(r.custom_id, json.dumps(d))
            return out

    st, _ = run(sents, SamePhrase())
    assert len(st.phrases) == 1 and st.phrases[0]["key"] == "same phrase" and len(st.phrases[0]["occurrences"]) == 7


def test_bad_phrase_label_is_dropped_with_warning(sents):
    class ColonPhrase(MockLLM):
        def complete(self, requests):
            out = super().complete(requests)
            d = json.loads(out[0].text)
            if "sentences" in d:
                d["sentences"][0]["phrases"] = [{"a": 0, "b": 1, "label": "a:b", "gl": "g", "ctx": "c"}]
            out[0] = LLMResponse(out[0].custom_id, json.dumps(d))
            return out

    st, _ = run(sents, ColonPhrase())
    assert any("odrzucona fraza" in w for w in st.warnings)


class TruncatingLLM(MockLLM):
    """Atrapa, która ucina odpowiedź (stop_reason=max_tokens), gdy porcja ma więcej niż `max_sents` zdań
    albo gdy `max_tokens` żądania jest mniejszy niż `need_tokens`."""

    def __init__(self, max_sents=10**6, need_tokens=0):
        super().__init__()
        self.max_sents, self.need_tokens, self.seen = max_sents, need_tokens, []

    def complete(self, requests):
        ok, out = [], {}
        for rq in requests:
            self.seen.append((rq.custom_id, rq.max_tokens))
            n = len(json.loads(rq.user).get("sentences", [])) or 1
            if n > self.max_sents or rq.max_tokens < self.need_tokens:
                out[rq.custom_id] = LLMResponse(rq.custom_id, None, "odpowiedź ucięta (max_tokens)")
            else:
                ok.append(rq)
        for r in super().complete(ok):
            out[r.custom_id] = r
        return [out[rq.custom_id] for rq in requests]


def test_truncated_chunk_is_split_not_retried_identically(sents):
    llm = TruncatingLLM(max_sents=1)
    st = BookState()
    enrich_sentences(sents, 1, llm, LLMConfig(sentences_per_request=4, max_tokens=8000), st)
    assert all(s.pl.startswith("[PL] ") for s in sents)
    ids = [i for i, _ in llm.seen]
    # porcja 4 zdań -> 2+2 -> 1+1+1+1; porcja 3 zdań -> 1+2 -> 1+1; żadne żądanie nie jest powtórzone identycznie
    assert len(ids) == len(set(ids))
    assert {"s-c01-0000-a-a", "s-c01-0000-b-b", "s-c01-0001-a", "s-c01-0001-b-b"} <= set(ids)
    assert all(mt == 8000 for _, mt in llm.seen)


def test_single_sentence_gets_double_max_tokens_once_then_gives_up(sents):
    llm = TruncatingLLM(need_tokens=16000)
    enrich_sentences(sents[:1], 1, llm, LLMConfig(sentences_per_request=1, max_tokens=8000), BookState())
    assert llm.seen == [("s-c01-0000", 8000), ("s-c01-0000-x2", 16000)] and sents[0].pl.startswith("[PL] ")
    with pytest.raises(EnrichError, match="dalszy podział niemożliwy"):
        enrich_sentences(sents[:1], 1, TruncatingLLM(need_tokens=10**9), LLMConfig(sentences_per_request=1, max_tokens=8000), BookState())


def test_split_keeps_cache_keys_of_other_requests(sents, tmp_path):
    from eg_pipeline.cache import ResponseCache

    cfg = LLMConfig(sentences_per_request=3, max_tokens=8000, games_per_chapter=3)
    cache = ResponseCache(tmp_path, "mock-model", salt="t")
    jobs = [ChapterJob(1, sents, BookState(), {s.sentence_id: s for s in sents})]
    enrich_wave(jobs, TruncatingLLM(max_sents=2), cfg, cache)  # porcje 3-zdaniowe ucięte i podzielone, reszta zapisana w cache
    first_writes = cache.writes
    llm2 = TruncatingLLM(max_sents=2)
    cache2 = ResponseCache(tmp_path, "mock-model", salt="t")
    jobs2 = [ChapterJob(1, sents, BookState(), {s.sentence_id: s for s in sents})]
    enrich_wave(jobs2, llm2, cfg, cache2)
    # drugi przebieg: części i niepodzielone żądania są brane z cache, a oryginalne porcje 3-zdaniowe NIE są wysyłane ponownie
    # (fakt ucięcia jest zapamiętany w cache) — do modelu nie idzie nic
    assert first_writes > 0 and cache2.hits == first_writes
    assert llm2.seen == [] and cache2.truncated_hits > 0
    assert all(s.pl.startswith("[PL] ") for s in jobs2[0].sents)


class StopOnSplitLLM(TruncatingLLM):
    """Ucina porcje > `max_sents` zdań, a przy KOLEJNYM wywołaniu (podział) zatrzymuje przebieg jak budżet/limit czasu."""

    def __init__(self, max_sents):
        super().__init__(max_sents=max_sents)
        self.calls = 0

    def complete(self, requests):
        from eg_pipeline.llm import DeadlineReached

        self.calls += 1
        if self.calls > 1:
            raise DeadlineReached("limit czasu (test)")
        return super().complete(requests)


def test_truncated_chunk_remembered_before_split_is_not_resent_on_resume(sents, tmp_path):
    from eg_pipeline.cache import ResponseCache
    from eg_pipeline.llm import DeadlineReached

    cfg = LLMConfig(sentences_per_request=4, max_tokens=8000)
    first = StopOnSplitLLM(max_sents=2)
    with pytest.raises(DeadlineReached):
        enrich_sentences(sents, 1, first, cfg, BookState(), ResponseCache(tmp_path, "mock-model", salt="t"))
    sent_first = {i for i, _ in first.seen}
    assert "s-c01-0000" in sent_first  # porcja 4-zdaniowa wysłana raz i ucięta, potem przerwa przed podziałem
    assert list(tmp_path.glob("*.truncated.json")), "fakt ucięcia nie został zapamiętany"
    second = TruncatingLLM(max_sents=2)
    cache2 = ResponseCache(tmp_path, "mock-model", salt="t")
    enrich_sentences(sents, 1, second, cfg, BookState(), cache2)
    ids = [i for i, _ in second.seen]
    assert "s-c01-0000" not in ids and "s-c01-0000-a" in ids  # wznowienie: od razu połówki, bez drugiej płatnej próby całości
    assert cache2.truncated_hits >= 1 and all(s.pl.startswith("[PL] ") for s in sents)


def test_truncated_response_inside_interrupted_call_is_remembered(sents, tmp_path):
    """Ucięta odpowiedź, która przyszła w tym samym wywołaniu co przerwa (partial), też trafia do cache jako ucięta."""
    from eg_pipeline.cache import ResponseCache
    from eg_pipeline.llm import DeadlineReached, LLMRequest
    from eg_pipeline.enrich import run_json

    rq = LLMRequest("x", "s", "u", 10)

    class Interrupting:
        model_version = ""

        def complete(self, requests):
            raise DeadlineReached("stop", {"x": LLMResponse("x", None, "odpowiedź ucięta (max_tokens)")})

    cache = ResponseCache(tmp_path, "m")
    with pytest.raises(DeadlineReached):
        run_json(Interrupting(), [rq], lambda q, d: d, cache=cache, split=lambda q: None)
    assert cache.is_truncated(rq) and cache.get(rq) is None


# --- kontrola jakości 02.12.2026 ---------------------------------------------------------------
def test_games_pool_is_random_not_alphabetical(sents):
    from eg_pipeline.enrich import build_games_request
    from eg_pipeline.config import LLMConfig
    rq, _p, _c = build_games_request(sents, 1, LLMConfig())
    pool = json.loads(rq.user)["candidates"][0]["pool"]
    assert sorted(pool) != pool or len(pool) < 3
    rq2, _p, _c = build_games_request(sents, 1, LLMConfig())
    assert json.loads(rq2.user)["candidates"][0]["pool"] == pool  # deterministycznie (cache odpowiedzi zostaje ważny)


def test_phrase_label_without_punctuation(sents):
    from eg_pipeline.enrich import BookState, _apply_sentence
    s = sents[2]
    st = BookState()
    e = {"id": s.sentence_id, "pl": s.text, "words": [], "pairs": [],
         "phrases": [{"a": len(s.tokens) - 2, "b": len(s.tokens) - 1, "label": "At all.", "gl": "wcale", "ctx": "wcale"}]}
    _apply_sentence(s, e, st)
    ph = st.phrases[-1]
    assert ph["label"] == "at all" and ph["occurrences"][0]["label"] == "at all"


def test_empty_gloss_warns(sents):
    from eg_pipeline.enrich import BookState, _apply_sentence, is_content
    s = sents[1]
    i = next(k for k, t in enumerate(s.tokens) if is_content(t))
    for t in s.tokens:
        t.gl = ""
    st = BookState()
    _apply_sentence(s, {"id": s.sentence_id, "pl": "x", "words": [{"i": i, "gl": "", "ctx": "x"}], "pairs": [], "phrases": []}, st)
    assert any("pusty glos" in w for w in st.warnings)


def test_gap_synonym_distractor_is_ambiguous(sents):
    from eg_pipeline.validators import GapAmbiguityValidator, ValidationContext
    s = sents[2]
    i = next(k for k, t in enumerate(s.tokens) if t.lem == "see")
    item = {"sentence_id": s.sentence_id, "token_index": i, "lemma": "see", "pos": "verb", "answer": "saw",
            "opts": [{"w": "saw"}, {"w": "ate"}, {"w": "ran"}, {"w": "witnessed"}]}

    class NoFit:
        def lift(self, *a):
            return -99.0

    res = GapAmbiguityValidator().validate(item, ValidationContext({s.sentence_id: s}, fit_scorer=NoFit()))
    assert not res.ok and any(a["w"] == "witnessed" for a in res.detail["ambiguous"])
    item["opts"][3] = {"w": "sang"}
    assert GapAmbiguityValidator().validate(item, ValidationContext({s.sentence_id: s}, fit_scorer=NoFit())).ok


def test_bad_word_index_is_skipped_not_fatal(sents):
    # przebieg book #6: jedno słowo z indeksem słowa funkcyjnego wywracało całą porcję (s-c26-0010, s-c27-0013)
    from eg_pipeline.enrich import _parse_sentences
    s = sents[0]
    func_i = next(k for k, t in enumerate(s.tokens) if t.func)
    parse = _parse_sentences([s])
    got = parse(None, {"sentences": [{"id": s.sentence_id, "pl": "x", "words": [{"i": func_i, "gl": "a", "ctx": "a"}, {"i": 999, "gl": "b", "ctx": "b"}],
                                      "pairs": [], "phrases": [{"a": 0, "b": 999, "label": "z", "gl": "z", "ctx": "z"}]}]})
    assert got[s.sentence_id]["words"] == [] and got[s.sentence_id]["phrases"] == []


# --- przebieg Sonnet 03.12.2026 (47054209378): „phrase_occurrence /phrases/51/occurrences/0: token 41 nie ma ph=51” -------
def _assert_phrase_contract(s, st):
    """Jak eg_contracts.phrase_occurrence: każdy token każdego wystąpienia ma `ph` swojej frazy."""
    for pi, ph in enumerate(st.phrases):
        for o in ph["occurrences"]:
            if o["sentence_id"] == s.sentence_id:
                assert all(s.tokens[ti].ph == pi for ti in range(o["a"], o["b"] + 1)), (pi, o)


def test_overlapping_phrases_keep_contract(sents):
    from eg_pipeline.enrich import BookState, _apply_sentence
    s = sents[1]  # "She would never give up the old fight."
    gi = next(i for i, t in enumerate(s.tokens) if t.t == "give")
    st = BookState()
    e = {"id": s.sentence_id, "pl": s.text, "words": [], "pairs": [],
         "phrases": [{"a": gi, "b": gi + 1, "label": "give up", "gl": "poddać się", "ctx": "x"},           # krótsza, pierwsza
                     {"a": gi, "b": gi + 4, "label": "give up the fight", "gl": "poddać się", "ctx": "x"},  # dłuższa, nachodzi
                     {"a": gi + 1, "b": gi + 3, "label": "up the old", "gl": "x", "ctx": "x"}]}             # nachodzi na obie
    # (phrase-filter@1: „up the” kończy się rodzajnikiem i odpadłoby przed sprawdzeniem nakładania — stąd „up the old”)
    _apply_sentence(s, e, st)
    assert [p["label"] for p in st.phrases] == ["give up the fight"]  # zostaje dłuższa; frazy bez wystąpienia nie powstają
    _assert_phrase_contract(s, st)
    assert sum("nachodzi na inną frazę" in w for w in st.warnings) == 2


def test_overlap_with_phrase_from_earlier_split_part_keeps_contract(sents):
    """To samo zdanie przetworzone drugi raz (np. scalanie po podziale uciętej porcji) nie psuje wcześniejszych wystąpień."""
    from eg_pipeline.enrich import BookState, _apply_sentence
    s = sents[2]  # "Matthew looked on and saw nothing at all."
    n = len(s.tokens)
    st = BookState()
    _apply_sentence(s, {"id": s.sentence_id, "pl": s.text, "words": [], "pairs": [],
                        "phrases": [{"a": n - 3, "b": n - 1, "label": "nothing at all", "gl": "zupełnie nic", "ctx": "x"}]}, st)
    _apply_sentence(s, {"id": s.sentence_id, "pl": s.text, "words": [], "pairs": [],
                        "phrases": [{"a": n - 2, "b": n - 1, "label": "at all", "gl": "wcale", "ctx": "x"}]}, st)
    assert [p["label"] for p in st.phrases] == ["nothing at all"]
    _assert_phrase_contract(s, st)


def test_truncation_diagnostics_through_split_with_sync_client(sents, capsys):
    """Atrapa klienta Anthropic: porcja >1 zdania kończy się max_tokens (z kawałkiem surowej odpowiedzi), pojedyncze zdania
    przechodzą. Raport `llm` liczy każde ucięcie, wyrzucone tokeny i opisuje porcję; log ma jedną linię diagnostyki na ucięcie."""
    from types import SimpleNamespace as NS

    from eg_pipeline.llm import AnthropicSyncClient
    from eg_pipeline.mock_data import mock_answer

    def create(**kw):
        payload = json.loads(kw["messages"][0]["content"])
        n = len(payload["sentences"])
        if n > 1:
            text, stop = '{"sentences": [{"id": "x", "words": [{"i": 0, "gl": "ab', "max_tokens"
        else:
            text, stop = json.dumps(mock_answer(payload)), "end_turn"
        return NS(content=[NS(type="text", text=text)], model="m-1", stop_reason=stop,
                  usage=NS(input_tokens=10, output_tokens=40 if stop == "max_tokens" else 5,
                           cache_read_input_tokens=0, cache_creation_input_tokens=0))

    cfg = LLMConfig(model="m", sentences_per_request=4, max_tokens=8000, token_budget=10**9)
    llm = AnthropicSyncClient(cfg, client=NS(messages=NS(create=create)))
    enrich_sentences(sents, 1, llm, cfg, BookState())
    assert all(s.pl.startswith("[PL] ") for s in sents)
    rep = llm.usage.report(cfg, llm.mode, False)
    n = rep["truncated_count"]
    assert n >= 2 and rep["truncated_output_tokens"] == 40 * n and len(rep["truncated"]) == n
    first = rep["truncated"][0]
    assert first["custom_id"] == "s-c01-0000" and first["sentences_in_chunk"] == 4 and first["max_tokens"] == 8000
    assert first["words_keys"] == 1 and first["id_keys"] == 1 and first["tail"].endswith('"gl": "ab')
    lines = [ln for ln in capsys.readouterr().err.splitlines() if ln.startswith("[llm] ucięta")]
    assert len(lines) == n


def test_gap_distractor_equal_to_answer_form_is_dropped(sents):
    # 03.12.2026, Haiku rozdz. 2: dystraktor = forma odpowiedzi („Saw” przy odpowiedzi „saw”) -> kontrakt gap_options odrzucał paczkę
    from eg_pipeline.enrich import BookState, apply_games
    from eg_pipeline.validate import validate_chapter_package  # noqa: F401 (kontrakt liczy to samo co asercja niżej)
    s = sents[2]
    i = next(k for k, t in enumerate(s.tokens) if t.lem == "see")
    data = {"gap": [{"sentence_id": s.sentence_id, "token_index": i, "distractors": ["Saw", "ate", "ATE", "ran", "sang"]}]}
    st = BookState()
    apply_games(data, [s], 1, st, {s.sentence_id: s})
    words = [o["w"].lower() for o in st.games["gap"][0]["opts"]]
    assert words.count("saw") == 1 and len(set(words)) == len(words) == 4


def test_substitution_equal_to_orig_is_dropped(sents):
    # 03.12.2026, książka 45 batch 3: sub == orig (niezwalidowany element) -> kontrakt game_token_mismatch odrzucał cały batch
    from eg_pipeline.enrich import BookState, apply_games
    s = sents[2]
    i = next(k for k, t in enumerate(s.tokens) if t.lem == "see")
    orig = s.tokens[i].t
    data = {"substitution": [{"sentence_id": s.sentence_id, "token_index": i, "sub": orig.upper(), "bad": False}]}
    st = BookState()
    apply_games(data, [s], 1, st, {s.sentence_id: s})
    assert st.games["substitution"] == [] and any("sub == orig" in w for w in st.warnings)
