"""Dopasowanie słów EN→PL (word alignment) do pola `ctx` — bez LLM, na CPU.

`ctx` słowa treściowego to polskie słowo/słowa z tłumaczenia zdania (`pl`), które odpowiadają tokenowi angielskiemu.
Zamiast prosić o to LLM, liczymy je modelem wielojęzycznym metodą w stylu SimAlign (Jalili Sabet i in., 2020):
osadzenia słów z warstwy pośredniej enkodera (średnia z pod-słów), macierz podobieństwa cosinusowego i ekstrakcja
dopasowań (domyślnie: „softmax w obu kierunkach + próg 1e-6” jak w awesome-align; także `argmax` i `itermax` z SimAlign).
Domyślny model: `aneuraz/awesome-align-with-co` (mBERT dostrojony do dopasowań, BSD-3) — wybrany pomiarem na
books/45 rozdz. 2 (684 zdania, 4650 słów, ctx z LLM jako wzorzec): 78% ctx identycznych, 10% częściowo zgodnych,
4% błędnych, 8% None; mBERT 65%, XLM-R 71% identycznych. Wagi ok. 0,7 GB pobierane z Hugging Face przy pierwszym użyciu
(w Actions cache `~/.cache/huggingface`).

Interfejs (uzgodniony z etapem enrich):
    align_ctx(en_tokens, pl, content_mask) -> list[str | None]
Wynik: dla każdego tokenu angielskiego dosłowny fragment `pl` (jedno słowo albo kilka sąsiednich słów, np. „cieszył się”)
albo None (słowa nie-treściowe zawsze None; None także gdy brak wiarygodnego dopasowania).

Zmienne środowiskowe: EG_ALIGN_MODEL (nazwa modelu HF), EG_ALIGN_LAYER (warstwa, domyślnie 8),
EG_ALIGN_METHOD (softmax | argmax | itermax), EG_ALIGN_THRESHOLD (próg softmax, domyślnie 1e-6),
EG_ALIGN_FALLBACK (minimalny cosinus dla słów bez dopasowania; domyślnie wyłączony),
EG_ALIGN_THREADS (torch.set_num_threads dla align; domyślnie 1, 0 = ustawienie torch bez zmian).
"""

from __future__ import annotations

import os
import re
import threading
from dataclasses import dataclass
from typing import Callable, Sequence

ALIGN_MODEL = "aneuraz/awesome-align-with-co"
# Od 03.12.2026 (tor G, czas startu): repozytorium modelu ma w gałęzi głównej tylko pytorch_model.bin (1,1 GB), a transformers
# dociągał DODATKOWO model.safetensors z gałęzi konwersji (refs/pr) — razem 2,2 GB pobierania/cache. Przypięta rewizja z
# safetensors = jedno pobranie 1,1 GB; wagi i osadzenia identyczne (sprawdzone na warstwie 8). Inny model: EG_ALIGN_REVISION.
ALIGN_SAFETENSORS_REVISION = {"aneuraz/awesome-align-with-co": "421117c14db8e34573986e6450361bbdf4abcbb4"}
ALIGN_LAYER = 8
ALIGN_METHOD = "softmax"
ALIGN_THRESHOLD = 1e-6

# słowo = litery/cyfry, z łącznikiem lub apostrofem w środku („biało-czerwony”, „one's”)
_WORD = re.compile(r"\w+(?:[-'’]\w+)*", re.UNICODE)
# polskie klityki/partykuły dołączane do czasownika w ctx („cieszył się”, „bał się”), gdy nie są dopasowane gdzie indziej
_CLITICS = {"się", "sobie"}

# Embedder: lista słów -> macierz [len(words), dim] (numpy). Wstrzykiwalny w testach (bez sieci i bez torch).
Embedder = Callable[[Sequence[str]], "object"]


def pl_words(pl: str) -> list[tuple[str, int, int]]:
    """Słowa polskiego zdania z pozycjami znaków (start, koniec) — z nich budujemy dosłowne fragmenty `pl`."""
    return [(m.group(0), m.start(), m.end()) for m in _WORD.finditer(pl)]


def en_core(tok: str) -> str:
    """Rdzeń tokenu angielskiego bez interpunkcji na brzegach („fashion,” -> „fashion”, „--for” -> „for”)."""
    words = _WORD.findall(tok)
    return " ".join(words)


class HFEmbedder:
    """Osadzenia słów z warstwy `layer` modelu HF (średnia z pod-słów), na CPU, bez gradientów."""

    def __init__(self, model: str, layer: int):
        import torch
        from transformers import AutoModel, AutoTokenizer
        from transformers.utils import logging as hf_logging

        self.torch = torch
        # align liczy krótkie zdania na CPU z wątków puli zapytań (EG_SYNC_CONCURRENCY): wielowątkowy torch na każdym z nich
        # przeciąża rdzenie runnera — jeden wątek obliczeń na wywołanie (EG_ALIGN_THREADS, domyślnie 1; 0 = bez zmian)
        threads = int(os.environ.get("EG_ALIGN_THREADS", "1") or 1)
        if threads > 0:
            torch.set_num_threads(threads)
        self.tok = AutoTokenizer.from_pretrained(model)
        level = hf_logging.get_verbosity()
        hf_logging.set_verbosity_error()  # raport o głowicach MLM/pooler nieużywanych przy osadzeniach — szum w logu
        try:
            rev = os.environ.get("EG_ALIGN_REVISION") or ALIGN_SAFETENSORS_REVISION.get(model)
            kw = {"revision": rev, "use_safetensors": True} if rev else {}
            self.model = AutoModel.from_pretrained(model, output_hidden_states=True, **kw).eval()
        finally:
            hf_logging.set_verbosity(level)
        enc = getattr(self.model, "encoder", None)
        if enc is not None and hasattr(enc, "layer") and len(enc.layer) > layer:
            enc.layer = enc.layer[:layer]  # warstwy powyżej `layer` nie wpływają na jej wynik: ok. 1/3 mniej obliczeń
        self.layer = layer

    def __call__(self, words: Sequence[str]):
        import numpy as np

        enc = self.tok(list(words), is_split_into_words=True, return_tensors="pt", truncation=True, max_length=512)
        with self.torch.no_grad():
            hs = self.model(**enc).hidden_states[self.layer][0].float().numpy()
        wid = enc.word_ids(0)
        out = np.zeros((len(words), hs.shape[1]), dtype="float32")
        cnt = np.zeros(len(words), dtype="float32")
        for k, w in enumerate(wid):
            if w is not None:
                out[w] += hs[k]
                cnt[w] += 1
        cnt[cnt == 0] = 1
        return out / cnt[:, None]


def _extract(sim, method: str, threshold: float, dot=None):
    """Zbiór par (i_en, j_pl) z macierzy podobieństwa (`dot` = surowe iloczyny skalarne, dla metody softmax)."""
    import numpy as np

    n, m = sim.shape
    if n == 0 or m == 0:
        return set()
    if method == "softmax":  # awesome-align: softmax po wierszach i kolumnach, część wspólna powyżej progu
        z = dot if dot is not None else sim * 10.0  # jak awesome-align: softmax z surowych iloczynów skalarnych
        a = np.exp(z - z.max(axis=1, keepdims=True))
        a /= a.sum(axis=1, keepdims=True)
        b = np.exp(z - z.max(axis=0, keepdims=True))
        b /= b.sum(axis=0, keepdims=True)
        return {(int(i), int(j)) for i, j in zip(*np.nonzero((a > threshold) & (b > threshold)))}
    if method == "argmax":  # wzajemne maksimum (SimAlign „Argmax”)
        r, c = sim.argmax(axis=1), sim.argmax(axis=0)
        return {(i, int(r[i])) for i in range(n) if c[r[i]] == i}
    if method == "itermax":  # SimAlign „IterMax”: powtarzane wzajemne maksimum dla jeszcze niedopasowanych
        pairs: set = set()
        s = sim.copy()
        for _ in range(2):
            mask_i = np.ones(n, dtype=bool)
            mask_j = np.ones(m, dtype=bool)
            for a, b in pairs:
                mask_i[a] = False
                mask_j[b] = False
            if not mask_i.any() or not mask_j.any():
                break
            t = np.where(mask_i[:, None] | mask_j[None, :], s, -np.inf)
            # parę, gdzie oba słowa już są dopasowane, wykluczamy; jedno może być (SimAlign z alfa=0.9 dopuszcza)
            t = np.where(~mask_i[:, None] & ~mask_j[None, :], -np.inf, t)
            r, c = t.argmax(axis=1), t.argmax(axis=0)
            new = {(i, int(r[i])) for i in range(n) if np.isfinite(t[i, r[i]]) and c[r[i]] == i}
            if not new:
                break
            pairs |= new
        return pairs
    raise ValueError(f"nieznana metoda dopasowania {method!r}")


@dataclass
class Aligner:
    embed: Embedder
    method: str = ALIGN_METHOD
    threshold: float = ALIGN_THRESHOLD
    clitics: bool = True
    # słowo treściowe bez dopasowania: najbliższe (cosinus) polskie słowo spoza innych fragmentów, gdy podobieństwo >= progu
    fallback: float | None = None

    def align(self, en_tokens: Sequence[str], pl: str, content_mask: Sequence[bool]) -> list[str | None]:
        import numpy as np

        if len(content_mask) != len(en_tokens):
            raise ValueError("content_mask musi mieć długość en_tokens")
        out: list[str | None] = [None] * len(en_tokens)
        plw = pl_words(pl)
        en_idx = [i for i, t in enumerate(en_tokens) if en_core(t)]
        if not plw or not en_idx or not any(content_mask[i] for i in en_idx):
            return out
        e = np.asarray(self.embed([en_core(en_tokens[i]) for i in en_idx]), dtype="float32")
        p = np.asarray(self.embed([w for w, _, _ in plw]), dtype="float32")
        dot = e @ p.T
        e = e / (np.linalg.norm(e, axis=1, keepdims=True) + 1e-9)  # bez zmian w miejscu: embedder może zwracać tablice z cache
        p = p / (np.linalg.norm(p, axis=1, keepdims=True) + 1e-9)
        sim = e @ p.T
        pairs = _extract(sim, self.method, self.threshold, dot)
        by_en: dict[int, list[int]] = {}
        for a, j in pairs:
            by_en.setdefault(a, []).append(j)
        spans: dict[int, list[int]] = {}
        for a, i in enumerate(en_idx):
            if not content_mask[i] or a not in by_en:
                continue
            js = sorted(set(by_en[a]))
            best = max(js, key=lambda j: sim[a, j])
            lo = hi = best  # najdłuższy ciąg sąsiednich dopasowanych słów wokół najlepszego (ctx musi być ciągły)
            while lo - 1 in js:
                lo -= 1
            while hi + 1 in js:
                hi += 1
            spans[i] = [lo, hi]
        if self.fallback is not None:
            covered = {k for lo, hi in spans.values() for k in range(lo, hi + 1)}
            for a, i in enumerate(en_idx):
                if not content_mask[i] or i in spans:
                    continue
                cand = [j for j in range(len(plw)) if j not in covered and plw[j][0].casefold() not in _CLITICS]
                if cand:
                    j = max(cand, key=lambda j: sim[a, j])
                    if sim[a, j] >= self.fallback:
                        spans[i] = [j, j]
                        covered.add(j)
        if self.clitics:  # niedopasowane „się” dołączamy do sąsiedniego fragmentu: najpierw z lewej („cieszył się”), potem z prawej
            covered = {k for lo, hi in spans.values() for k in range(lo, hi + 1)}
            for k, (w, _, _) in enumerate(plw):
                if w.casefold() not in _CLITICS or k in covered:
                    continue
                left = [sp for sp in spans.values() if sp[1] == k - 1]
                right = [sp for sp in spans.values() if sp[0] == k + 1]
                for sp in left or right:
                    sp[0], sp[1] = min(sp[0], k), max(sp[1], k)
        for i, (lo, hi) in spans.items():
            out[i] = pl[plw[lo][1]:plw[hi][2]]
        return out


_lock = threading.Lock()
_default: Aligner | None = None


def get_aligner() -> Aligner:
    """Domyślny aligner — model ładowany leniwie, raz na proces."""
    global _default
    with _lock:
        if _default is None:
            # puste zmienne (np. nieustawione zmienne repozytorium w workflow) = wartości domyślne
            model = os.environ.get("EG_ALIGN_MODEL") or ALIGN_MODEL
            layer = int(os.environ.get("EG_ALIGN_LAYER") or ALIGN_LAYER)
            method = os.environ.get("EG_ALIGN_METHOD") or ALIGN_METHOD
            thr = float(os.environ.get("EG_ALIGN_THRESHOLD") or ALIGN_THRESHOLD)
            fb = os.environ.get("EG_ALIGN_FALLBACK", "")
            _default = Aligner(HFEmbedder(model, layer), method=method, threshold=thr, fallback=float(fb) if fb else None)
        return _default


def set_aligner(aligner: Aligner | None) -> None:
    """Podmiana domyślnego alignera (testy: atrapa modelu; None = ponowne leniwe ładowanie)."""
    global _default
    with _lock:
        _default = aligner


def align_ctx(en_tokens: list[str], pl: str, content_mask: list[bool]) -> list[str | None]:
    """ctx dla każdego tokenu angielskiego: dosłowny fragment `pl` albo None (nie-treściowe zawsze None)."""
    if not any(content_mask) or not pl.strip():
        return [None] * len(en_tokens)
    return get_aligner().align(en_tokens, pl, content_mask)
