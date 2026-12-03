"""Testy align.py — bez sieci: atrapa embeddera (słownik słowo -> wektor). Test na prawdziwym modelu
jest pomijany, gdy modelu nie ma w lokalnym cache Hugging Face (oznaczony `model`)."""

import numpy as np
import pytest

from eg_pipeline import align as A

# „pojęcia” = osie; słowa EN i PL tego samego pojęcia dostają ten sam kierunek (+ mały szum własny)
CONCEPTS = {
    "matthew": 0, "mateusz": 0,
    "enjoyed": 1, "cieszył": 1,
    "drive": 2, "przejażdżką": 2,
    "the": 3, "his": 4, "own": 5, "własny": 5, "fashion": 6, "sposób": 6,
    "się": 7, "na": 8, "swój": 9, "after": 10,
    "black": 11, "czarny": 11, "cat": 12, "kot": 12,
}
DIM = 32


def fake_embed(words):
    out = []
    for w in words:
        v = np.zeros(DIM, dtype="float32")
        k = CONCEPTS.get(w.casefold())
        if k is None:
            k = 13 + (sum(map(ord, w)) % (DIM - 13))
        v[k] = 1.0
        v[31] = 0.05  # wspólna składowa — jak w prawdziwych osadzeniach
        out.append(v * 10.0)  # skala jak w prawdziwych stanach ukrytych (softmax z iloczynów skalarnych)
    return np.stack(out)


@pytest.fixture(params=["softmax", "argmax", "itermax"])
def fake(request):
    A.set_aligner(A.Aligner(fake_embed, method=request.param))
    yield request.param
    A.set_aligner(None)


def test_basic_alignment_with_clitic(fake):
    toks = ["Matthew", "enjoyed", "the", "drive", "after", "his", "own", "fashion,"]
    pl = "Mateusz cieszył się przejażdżką na swój własny sposób."
    mask = [False, True, False, True, False, False, True, True]
    out = A.align_ctx(toks, pl, mask)
    assert out == [None, "cieszył się", None, "przejażdżką", None, None, "własny", "sposób"]
    assert all(c is None or c in pl for c in out)


def test_non_content_always_none(fake):
    out = A.align_ctx(["Matthew", "enjoyed"], "Mateusz cieszył się.", [False, False])
    assert out == [None, None]


def test_empty_inputs(fake):
    assert A.align_ctx([], "Kot.", []) == []
    assert A.align_ctx(["cat"], "", [True]) == [None]
    assert A.align_ctx(["--", "cat"], "Kot.", [True, True]) == [None, "Kot"]  # sama interpunkcja -> None


def test_contiguous_span_is_literal_substring():
    al = A.Aligner(fake_embed, method="softmax")
    out = al.align(["black", "cat"], "Czarny, kot!", [True, True])
    assert out == ["Czarny", "kot"]


def test_mask_length_mismatch():
    al = A.Aligner(fake_embed)
    with pytest.raises(ValueError):
        al.align(["a", "b"], "x y", [True])


def test_helpers():
    assert A.en_core("fashion,") == "fashion"
    assert A.en_core("--for") == "for"
    assert A.en_core("one's") == "one's"
    assert [w for w, _, _ in A.pl_words("Biało-czerwony kot — tak.")] == ["Biało-czerwony", "kot", "tak"]


def _model_cached() -> bool:
    try:
        from huggingface_hub import try_to_load_from_cache
        import transformers  # noqa: F401
        import torch  # noqa: F401
    except ImportError:
        return False
    for f in ("model.safetensors", "pytorch_model.bin"):
        if isinstance(try_to_load_from_cache(A.ALIGN_MODEL, f), str):
            return True
    return False


@pytest.mark.skipif(not _model_cached(), reason="model dopasowania nie jest w lokalnym cache HF (test wymaga pobrania)")
def test_real_model_smoke(monkeypatch):
    monkeypatch.setenv("HF_HUB_OFFLINE", "1")
    A.set_aligner(None)
    try:
        toks = ["Matthew", "dreaded", "all", "women", "except", "Marilla."]
        pl = "Matthew bał się wszystkich kobiet z wyjątkiem Marilli."
        out = A.align_ctx(toks, pl, [False, True, False, True, False, False])
        assert out[0] is None and out[2] is None
        assert out[3] == "kobiet"
        assert out[1] is not None and out[1] in pl and "bał" in out[1]
    finally:
        A.set_aligner(None)


def test_does_not_mutate_embedder_output():
    store = {}

    def cached(words):
        k = tuple(words)
        if k not in store:
            store[k] = fake_embed(words)
        return store[k]

    al = A.Aligner(cached, method="softmax")
    first = al.align(["black", "cat"], "Czarny kot.", [True, True])
    before = {k: v.copy() for k, v in store.items()}
    assert al.align(["black", "cat"], "Czarny kot.", [True, True]) == first
    assert all(np.array_equal(store[k], before[k]) for k in store)
