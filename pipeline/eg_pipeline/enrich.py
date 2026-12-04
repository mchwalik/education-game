"""Etap 5: wzbogacenie modelem językowym — tłumaczenia zdań (wsadowo), `gl`/`ctx` słów, frazy, materiały gier.

Adapter modelu (`llm.py`) jest wstrzykiwany: prawdziwy klient (sync/batch) albo atrapa `MockLLM` (--mock).
Wynik modelu jest ZAWSZE walidowany i scalany tym samym kodem — atrapa odpowiada w tym samym formacie JSON.
"""

from __future__ import annotations

import copy
import json
import os
import random
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace

from .annotate import ASentence, AToken
from .config import LLMConfig
from .labels import LEMMA_POS
from .cache import ResponseCache
from .phrase_filter import judge as judge_phrase
from .llm import LLMClient, LLMRequest, LLMResponse, StopWithPartial, parse_json_text
from .lexicon import Lexicon, clean_gloss, lex_key
from .prompts import LEXICON_REPAIR_NOTE, PROMPT_VERSION_LITE, SYSTEM_GAMES, SYSTEM_LEXICON, SYSTEM_SENTENCES, SYSTEM_SENTENCES_LITE
from .validators import REGISTRY, ValidationContext, default_fit_scorer
from .validators import apply as apply_validator

try:  # prawdziwy moduł wyrównania (gałąź feat/align, W6a); do czasu scalenia — atrapa o tej samej sygnaturze
    from . import align as _align_mod
    from .align import align_ctx
except ImportError:  # pragma: no cover - zależy od stanu gałęzi
    _align_mod = None
    from ._align_stub import align_ctx

CONTENT_UPOS = set(LEMMA_POS)


class EnrichError(RuntimeError):
    pass


def is_content(t: AToken) -> bool:
    return (not t.func) and (not t.pn) and t.upos in CONTENT_UPOS


@dataclass
class BookState:
    """Stan akumulowany między rozdziałami (frazy i gry mają indeksy/klucze globalne w książce)."""

    phrases: list[dict] = field(default_factory=list)
    phrase_index: dict[str, int] = field(default_factory=dict)
    games: dict[str, list[dict]] = field(default_factory=lambda: {"gap": [], "scramble": [], "definition": [], "substitution": []})
    warnings: list[str] = field(default_factory=list)


def _plain(t: str) -> str:
    return t.replace("_", "")


_SPLIT = re.compile(r"^([^A-Za-z0-9_]*)(.*?)([^A-Za-z0-9_']*)$", re.S)


def _split_token(t: str) -> tuple[str, str, str]:
    """Jak `splitToken` z packages/contracts/src/text.ts: interpunkcja przed i po rdzeniu."""
    m = _SPLIT.match(t)
    lead, core, trail = (m.group(1), m.group(2), m.group(3)) if m else ("", t, "")
    return (lead, core, trail) if core else ("", t, "")


def _core(t: str) -> str:
    return _plain(_split_token(t)[1])


# --- wspólny przebieg: żądania -> JSON -> parsowanie, z jednym powtórzeniem błędnych ---------------
_PARSE_ERRORS = (ValueError, KeyError, TypeError, IndexError)  # JSONDecodeError dziedziczy po ValueError


def _truncated(r: LLMResponse) -> bool:
    return bool(r.error) and "max_tokens" in r.error


def run_json(llm: LLMClient, requests: list[LLMRequest], parse, attempts: int = 2, cache: ResponseCache | None = None,
             split=None) -> dict:
    """Żądania -> odpowiedzi -> `parse`. Z `cache` (wznawianie): gotowe, już sparsowane odpowiedzi są brane z dysku bez płacenia,
    a każda NOWA odpowiedź trafia do cache dopiero PO udanym sparsowaniu (zła odpowiedź nigdy nie jest zapamiętana).
    Przy zatrzymaniu (budżet / limit czasu / anulowana partia) poprawne odpowiedzi z przerwanego wywołania też są zapisywane.

    `split(rq)` (opcjonalnie): odpowiedź UCIĘTA na limicie `max_tokens` nie jest ponawiana identycznie (musiałaby paść tak samo),
    tylko zastępowana mniejszymi żądaniami: lista par (żądanie, parser albo None = parser oryginału) albo None = poddaj się.
    Wyniki części są scalane pod `custom_id` oryginału, więc wywołujący nie widzi podziału. Pozostałe żądania są niezmienione,
    więc ich klucze w cache też (podział nie unieważnia zapisanych odpowiedzi). Fakt ucięcia trafia do cache (`mark_truncated`),
    więc wznowiony przebieg dzieli takie żądanie od razu, zamiast wysyłać je drugi raz w całości."""
    results: dict = {}
    errors: dict[str, str] = {}
    pending: list[LLMRequest] = []
    pre_truncated: list[LLMRequest] = []
    for rq in requests:
        hit = cache.get(rq) if cache else None
        if hit:
            try:
                results[rq.custom_id] = parse(rq, parse_json_text(hit["text"]))
                cache.hits += 1
                if hit.get("model_version") and not getattr(llm, "model_version", ""):
                    llm.model_version = hit["model_version"]
                continue
            except _PARSE_ERRORS:
                pass  # uszkodzony wpis: traktuj jak brak
        if cache and split is not None and cache.is_truncated(rq):
            # w poprzednim (przerwanym) przebiegu ta sama odpowiedź została ucięta: od razu do podziału, bez drugiej płatnej próby
            errors[rq.custom_id] = "odpowiedź ucięta (max_tokens) w poprzednim przebiegu — z cache"
            pre_truncated.append(rq)
            cache.truncated_hits += 1
            continue
        pending.append(rq)

    def accept(rq: LLMRequest, r: LLMResponse) -> bool:
        try:
            if r.error or r.text is None:
                raise ValueError(r.error or "pusta odpowiedź")
            results[rq.custom_id] = parse(rq, parse_json_text(r.text))
        except _PARSE_ERRORS as e:
            errors[rq.custom_id] = f"{type(e).__name__}: {e}"
            return False
        if cache:
            cache.put(rq, r, getattr(llm, "model_version", ""))
        return True

    truncated: list[LLMRequest] = list(pre_truncated)

    def note_truncated(rq: LLMRequest, r: LLMResponse) -> None:
        truncated.append(rq)
        if cache:
            cache.mark_truncated(rq, r)  # zapamiętane PRZED podziałem: wznowienie po przerwie nie wyśle tego żądania drugi raz

    for _ in range(attempts):
        if not pending:
            break
        try:
            resps: list[LLMResponse] = llm.complete(pending)
        except StopWithPartial as stop:
            for rq in pending:
                r = stop.partial.get(rq.custom_id)
                if r is not None and not accept(rq, r) and split is not None and _truncated(r) and cache:
                    cache.mark_truncated(rq, r)
            raise
        nxt = []
        for rq, r in zip(pending, resps):
            if accept(rq, r):
                continue
            if split is not None and _truncated(r):
                note_truncated(rq, r)
            else:
                nxt.append(rq)
        pending = nxt
    if pending:
        raise EnrichError("model nie zwrócił poprawnej odpowiedzi dla: " + "; ".join(f"{rq.custom_id} ({errors[rq.custom_id]})" for rq in pending))
    if not truncated:
        return results
    # odpowiedzi ucięte: wszystkie podziały w JEDNYM wywołaniu (w trybie batch: jedna dodatkowa partia na poziom podziału)
    subs_all: list[LLMRequest] = []
    sub_parse: dict = {}
    groups: list[tuple[LLMRequest, list[str]]] = []
    for rq in truncated:
        subs = split(rq)
        if not subs:
            raise EnrichError(f"model nie zwrócił poprawnej odpowiedzi dla: {rq.custom_id} ({errors[rq.custom_id]}; dalszy podział niemożliwy)")
        print(f"[enrich] {rq.custom_id}: odpowiedź ucięta (max_tokens) -> " + ", ".join(f"{q.custom_id} (max_tokens {q.max_tokens})" for q, _ in subs),
              file=sys.stderr)
        for q, qp in subs:
            sub_parse[q.custom_id] = qp if qp is not None else (lambda _q, d, _orig=rq: parse(_orig, d))
            subs_all.append(q)
        groups.append((rq, [q.custom_id for q, _ in subs]))
    sub_res = run_json(llm, subs_all, lambda q, d: sub_parse[q.custom_id](q, d), attempts, cache, split)
    for rq, ids in groups:
        if len(ids) == 1:
            results[rq.custom_id] = sub_res[ids[0]]
        else:
            merged: dict = {}
            for i in ids:
                merged.update(sub_res[i])
            results[rq.custom_id] = merged
    return results


# --- zdania: tłumaczenia, gl/ctx, frazy ----------------------------------------------------------
def _sentence_payload(s: ASentence) -> dict:
    return {
        "id": s.sentence_id,
        "text": s.text.replace("_", ""),
        "tokens": [[i, _plain(t.t), t.lem, t.upos, 1 if is_content(t) else 0] for i, t in enumerate(s.tokens)],
        "pairs": [
            {"a": t.prt["a"], "b": t.prt["b"], "key": t.prt["key"]}
            for i, t in enumerate(s.tokens)
            if t.prt and t.prt["a"] == i
        ],
    }


def _parse_sentences(chunk: list[ASentence]):
    by_id = {s.sentence_id: s for s in chunk}

    def parse(rq: LLMRequest, data: dict) -> dict:
        got = {}
        for e in data["sentences"]:
            sid = e["id"]
            if sid not in by_id:
                raise ValueError(f"nieznane id {sid}")
            pl = e["pl"]
            if not isinstance(pl, str) or not pl.strip():
                raise ValueError(f"puste tłumaczenie {sid}")
            toks = by_id[sid].tokens
            kept = []
            for w in e.get("words", []):
                i = int(w["i"])
                if not (0 <= i < len(toks)) or not is_content(toks[i]):
                    # pojedynczy zły indeks (np. słowo funkcyjne) nie wywraca całej porcji — wpis pomijamy;
                    # brakujące glosy słów treściowych i tak zgłasza ostrzeżenie „pusty glos” przy zastosowaniu wyniku
                    continue
                if not isinstance(w["gl"], str) or not isinstance(w["ctx"], str):
                    raise ValueError(f"{sid}: gl/ctx muszą być tekstem")
                kept.append(w)
            e["words"] = kept
            e["phrases"] = [p for p in e.get("phrases", []) if 0 <= int(p["a"]) <= int(p["b"]) < len(toks)]  # zła fraza: pomijamy
            got[sid] = e
        missing = set(by_id) - set(got)
        if missing:
            raise ValueError(f"brak zdań w odpowiedzi: {sorted(missing)[:3]}")
        return got

    return parse


_PUNCT = re.compile(r"[.,;:!?\"“”‘()\[\]—–]+|(?<![A-Za-z])'|'(?![A-Za-z])")  # bez apostrofu wewnątrz słowa (one's)
_EDGE = " .,;:!?\"'“”‘’()[]—–-_"
_BRACKETS = re.compile(r"\s*[\(\[][^\)\]]*[\)\]]")


def clean_ctx(ctx: str) -> str:
    """`ctx` ma być dokładnie słowem/słowami z tłumaczenia: zdejmuje komentarze w nawiasach („zatrzymała (się)”, „dom [tu: …]”),
    puste nawiasy i interpunkcję na brzegach; zwraca '' gdy po zdjęciu nic nie zostało."""
    out = _BRACKETS.sub("", ctx)
    out = re.sub(r"\s+", " ", out).strip()
    return out.strip(" ,;:.!?\"'—-–")


def _in_translation(ctx: str, pl: str) -> bool:
    return bool(ctx) and ctx.casefold() in pl.casefold()


def _apply_sentence(s: ASentence, e: dict, state: BookState) -> None:
    s.pl = e["pl"].strip()
    for w in e.get("words", []):
        t = s.tokens[int(w["i"])]
        if w.get("ctx") is None:  # tryb lite: align nie wskazał słów w `pl` — samo `gl`, `ctx` zostaje puste (bez zgadywania)
            t.gl = (w.get("gl") or "").strip()
            continue
        raw = w["ctx"].strip()
        ctx = clean_ctx(raw)
        if ctx != raw and raw:
            if _in_translation(raw, s.pl):
                ctx = raw  # nawias jest częścią tłumaczenia — zostaje
            elif ctx and _in_translation(ctx, s.pl):
                state.warnings.append(f"{s.sentence_id}: ctx {raw!r} -> {ctx!r} (zdjęty komentarz w nawiasie)")
            else:
                state.warnings.append(f"{s.sentence_id}: ctx {raw!r} -> {ctx!r} (zdjęty komentarz; nie występuje w tłumaczeniu)")
        elif raw and not _in_translation(raw, s.pl):
            state.warnings.append(f"{s.sentence_id}: ctx {raw!r} słowa {_core(t.t)!r} nie występuje dosłownie w tłumaczeniu")
        t.gl, t.ctx, t.pl = w["gl"].strip(), ctx, ctx
    for t in s.tokens:  # puste glosy słów treściowych (np. c02:s0008 „looked”) — do raportu jakości
        if is_content(t) and not (t.gl or "").strip():
            state.warnings.append(f"{s.sentence_id}: pusty glos słowa {_core(t.t)!r}")
    for p in e.get("pairs", []):
        a, b = int(p["a"]), int(p["b"])
        if 0 <= a < len(s.tokens) and s.tokens[a].prt and s.tokens[a].prt["b"] == b:
            s.tokens[a].prt["gl"] = str(p["gl"]).strip()  # ten sam słownik jest też w tokenie cząstki
    # Kontrakt (phrase_occurrence / phrase_index): token należy do co najwyżej JEDNEJ frazy, a każdy token wystąpienia
    # ma `ph` tej frazy. Model potrafi oddać frazy nachodzące na siebie (np. „make up one's mind” i „make up”) —
    # wtedy zostaje dłuższa (przy równej długości: wcześniejsza w odpowiedzi), a pozostałe trafiają do ostrzeżeń.
    cand = []
    for p in e.get("phrases", []):
        raw_label = str(p["label"])
        label = re.sub(r"\s+", " ", _PUNCT.sub("", raw_label).strip().lower())  # etykieta bez interpunkcji
        if not label or ":" in raw_label or "#" in raw_label:
            state.warnings.append(f"{s.sentence_id}: odrzucona fraza {label!r}")
            continue
        a, b = int(p["a"]), int(p["b"])
        # phrase-filter@1 (U035/U036): fraza = utrwalone wyrażenie w minimalnej formie — zakres przycięty do słów klucza,
        # wolne grupy wyrazów odrzucone (ten sam algorytm co EG.phrases w aplikacji)
        span = [{"t": t.t, "lem": t.lem, "upos": t.upos, "gl": t.gl or ""} for t in s.tokens[a : b + 1]]
        r = judge_phrase(label, span, str(p.get("gl", "")), str(p.get("ctx", "")))
        if not r["keep"]:
            state.warnings.append(f"{s.sentence_id}: odrzucona fraza {label!r} (grupa wyrazów, nie wyrażenie: {r['reason']})")
            continue
        a, b = a + r["a"], a + r["b"]
        cand.append((p, label, a, b))
    taken = {i for i, t in enumerate(s.tokens) if t.ph is not None}
    keep = set()
    for ci in sorted(range(len(cand)), key=lambda k: (-(cand[k][3] - cand[k][2]), k)):
        _p, label, a, b = cand[ci]
        span = set(range(a, b + 1))
        if span & taken:
            state.warnings.append(f"{s.sentence_id}: odrzucona fraza {label!r} (nachodzi na inną frazę w zdaniu)")
            continue
        taken |= span
        keep.add(ci)
    for ci, (p, label, a, b) in enumerate(cand):
        if ci not in keep:
            continue
        key = label  # D1: klucz frazy = sam tekst (lemma_key = `en:phrase:<klucz>` powstaje po stronie aplikacji)
        idx = state.phrase_index.get(key)
        surface = " ".join(_plain(t.t) for t in s.tokens[a : b + 1]).strip(_EDGE)
        occ = {"sentence_id": s.sentence_id, "a": a, "b": b, "label": surface}
        if idx is None:
            idx = len(state.phrases)
            state.phrase_index[key] = idx
            state.phrases.append(
                {"key": key, "label": label, "gl": str(p["gl"]).strip(), "ctx": str(p.get("ctx", p["gl"])).strip(), "occurrences": [occ]}
            )
        else:
            ph = state.phrases[idx]
            if str(p.get("ctx", "")).strip() and str(p["ctx"]).strip() != ph["ctx"]:
                occ["ctx"] = str(p["ctx"]).strip()
            ph["occurrences"].append(occ)
        for t in s.tokens[a : b + 1]:
            t.ph = idx  # zakres jest rozłączny z innymi frazami (wyżej), więc nic nie nadpisujemy


CONTEXT_BEFORE = 2  # ile zdań poprzedzających porcję idzie w żądaniu jako kontekst (spójność rejestru i nazw między porcjami)


def _names(chunk: list[ASentence]) -> list[str]:
    """Nazwy własne porcji (rdzenie tokenów `pn`, bez dzierżawczego 's), posortowane — do reguły „nazwy w oryginalnej pisowni”."""
    out = set()
    for s in chunk:
        for t in s.tokens:
            if t.pn:
                c = re.sub(r"'s$", "", _core(t.t))
                if c:
                    out.add(c)
    return sorted(out)


def _sentence_payload_lite(s: ASentence) -> dict:
    d = {"id": s.sentence_id, "text": s.text.replace("_", ""), "tokens": [[i, _plain(t.t)] for i, t in enumerate(s.tokens)]}
    pairs = [[t.prt["a"], t.prt["b"], t.prt["key"]] for i, t in enumerate(s.tokens) if t.prt and t.prt["a"] == i]
    if pairs:
        d["pairs"] = pairs
    return d


def _sentence_request(cid: str, chunk: list[ASentence], max_tokens: int, before: list[str] | None = None,
                      lite: bool = False) -> LLMRequest:
    if lite:
        payload = {"task": "sentences_lite", "context_before": list(before or []), "names": _names(chunk),
                   "sentences": [_sentence_payload_lite(s) for s in chunk]}
        return LLMRequest(cid, SYSTEM_SENTENCES_LITE, json.dumps(payload, ensure_ascii=False, separators=(",", ":")), max_tokens,
                          "enrich_sentences")
    payload = {"task": "sentences", "context_before": list(before or []), "names": _names(chunk),
               "sentences": [_sentence_payload(s) for s in chunk]}
    return LLMRequest(cid, SYSTEM_SENTENCES, json.dumps(payload, ensure_ascii=False), max_tokens, "enrich_sentences")


def _parse_sentences_lite(chunk: list[ASentence]):
    """Parser odpowiedzi lite: {"s": [{"id", "pl", "pairs": [[a, b, gl]], "phrases": [[a, b, label, gl, ctx]]}]} ->
    ten sam znormalizowany kształt co w trybie full (bez `words`: gl/ctx słów dokłada `apply_sentence_results_lite`)."""
    by_id = {s.sentence_id: s for s in chunk}

    def parse(rq: LLMRequest, data: dict) -> dict:
        items = data.get("s", data.get("sentences"))
        if not isinstance(items, list):
            raise ValueError("brak listy \"s\"")
        got = {}
        for e in items:
            sid = e["id"]
            if sid not in by_id:
                raise ValueError(f"nieznane id {sid}")
            pl = e["pl"]
            if not isinstance(pl, str) or not pl.strip():
                raise ValueError(f"puste tłumaczenie {sid}")
            n = len(by_id[sid].tokens)
            pairs = []
            for p in e.get("pairs", []) or []:
                if isinstance(p, dict):
                    p = [p.get("a"), p.get("b"), p.get("gl")]
                try:  # pojedyncza zła para (np. indeks null — Haiku) nie wywraca całej porcji: pomijamy
                    if isinstance(p, list) and len(p) >= 3 and isinstance(p[2], str):
                        pairs.append({"a": int(p[0]), "b": int(p[1]), "gl": p[2]})
                except (TypeError, ValueError):
                    continue
            phrases = []
            for p in e.get("phrases", []) or []:
                if isinstance(p, dict):
                    p = [p.get("a"), p.get("b"), p.get("label"), p.get("gl"), p.get("ctx", p.get("gl"))]
                if not (isinstance(p, list) and len(p) >= 4):
                    continue  # zła fraza: pomijamy (jak w trybie full)
                try:
                    a, b = int(p[0]), int(p[1])
                except (TypeError, ValueError):
                    continue  # zła fraza (np. indeks null): pomijamy
                if len(str(p[2]).split()) < 2:
                    continue  # „fraza” jednowyrazowa (np. „then”, „put”) to nie wyrażenie — pomijamy
                if 0 <= a <= b < n:
                    phrases.append({"a": a, "b": b, "label": str(p[2]), "gl": str(p[3]), "ctx": str(p[4] if len(p) > 4 else p[3])})
            got[sid] = {"id": sid, "pl": pl, "words": [], "pairs": pairs, "phrases": phrases}
        missing = set(by_id) - set(got)
        if missing:
            raise ValueError(f"brak zdań w odpowiedzi: {sorted(missing)[:3]}")
        return got

    return parse


def _before_map(sents: list[ASentence], lead: list[str] | None = None) -> dict[str, list[str]]:
    """sentence_id -> teksty (bez markerów kursywy) do CONTEXT_BEFORE zdań poprzedzających je w rozdziale.
    `lead` = zdania poprzedzające pierwsze zdanie listy (tryb batchy: ostatnie zdania poprzedniego batcha)."""
    lead = [t.replace("_", "") for t in (lead or [])][-CONTEXT_BEFORE:] if CONTEXT_BEFORE else []
    texts = lead + [s.text.replace("_", "") for s in sents]
    k = len(lead)
    return {s.sentence_id: texts[max(0, k + i - CONTEXT_BEFORE) : k + i] for i, s in enumerate(sents)}


def build_sentence_requests(sents: list[ASentence], chapter: int, cfg: LLMConfig,
                            chunks_out: dict | None = None, befores: dict | None = None,
                            lead: list[str] | None = None, bmap: dict | None = None, id_prefix: str = "",
                            first_index: int = 0) -> tuple[list[LLMRequest], dict]:
    """`bmap` (opcjonalnie): gotowa mapa kontekstu z CAŁEGO fragmentu — gdy `sents` to tylko jego część (szybkie okno od
    miejsca czytelnika i reszta), kontekst `context_before` pierwszej porcji jest ten sam co w pełnym fragmencie."""
    n = max(1, cfg.sentences_per_request)
    chunks = [sents[i : i + n] for i in range(0, len(sents), n)]
    bmap = bmap if bmap is not None else _before_map(sents, lead)
    if befores is not None:
        befores.update(bmap)
    requests, parsers = [], {}
    for ci, chunk in enumerate(chunks):
        cid = f"s-c{chapter:02d}-{id_prefix}{first_index + ci:04d}"
        lite = cfg.enrich_mode == "lite"
        requests.append(_sentence_request(cid, chunk, cfg.max_tokens, bmap[chunk[0].sentence_id], lite))
        parsers[cid] = _parse_sentences_lite(chunk) if lite else _parse_sentences(chunk)
        if chunks_out is not None:
            chunks_out[cid] = chunk
    return requests, parsers


def make_splitter(chunks: dict, cfg: LLMConfig, befores: dict | None = None):
    """Podział żądania z uciętą odpowiedzią (dla `run_json`): porcja zdań -> dwie połówki (rekurencyjnie, aż do jednego zdania);
    pojedyncze zdanie albo żądanie gier -> raz to samo żądanie z dwa razy większym `max_tokens`; dalej -> None (błąd).
    Nowe identyfikatory dopisują przyrostek (-a/-b/-x2), więc zostają w alfabecie custom_id Batch API."""
    cap = 2 * cfg.max_tokens
    lite = cfg.enrich_mode == "lite"

    def split(rq: LLMRequest):
        chunk = chunks.get(rq.custom_id)
        if chunk is not None and len(chunk) > 1:
            mid = len(chunk) // 2
            out = []
            for suffix, part in (("a", chunk[:mid]), ("b", chunk[mid:])):
                cid = f"{rq.custom_id}-{suffix}"
                chunks[cid] = part
                before = (befores or {}).get(part[0].sentence_id)
                out.append((_sentence_request(cid, part, rq.max_tokens, before, lite),
                            _parse_sentences_lite(part) if lite else _parse_sentences(part)))
            return out
        if rq.max_tokens < cap:
            cid = f"{rq.custom_id}-x2"
            if chunk is not None:
                chunks[cid] = chunk
            return [(replace(rq, custom_id=cid, max_tokens=cap), None)]
        return None

    return split


def apply_sentence_results(sents: list[ASentence], requests: list[LLMRequest], results: dict, state: BookState) -> None:
    by_id = {s.sentence_id: s for s in sents}
    for rq in requests:  # kolejność deterministyczna (frazy dostają indeksy w kolejności tekstu)
        for sid, e in sorted(results[rq.custom_id].items()):
            _apply_sentence(by_id[sid], e, state)


def enrich_sentences(sents: list[ASentence], chapter: int, llm: LLMClient, cfg: LLMConfig, state: BookState,
                     cache: ResponseCache | None = None) -> None:
    chunks: dict = {}
    befores: dict = {}
    requests, parsers = build_sentence_requests(sents, chapter, cfg, chunks, befores)
    results = run_json(llm, requests, lambda rq, data: parsers[rq.custom_id](rq, data), cache=cache,
                       split=make_splitter(chunks, cfg, befores))
    apply_sentence_results(sents, requests, results, state)


# --- tryb lite: słownik glos (etap „lexicon”) i scalenie wyników ------------------------------------------------------
LEXICON_MIN_COVERAGE = 0.9  # odpowiedź z mniejszym odsetkiem glos jest ponawiana (pojedyncze braki -> ostrzeżenie)


def _lexicon_request(cid: str, items: list[tuple[str, str, str]], max_tokens: int, rejected: dict | None = None) -> LLMRequest:
    payload = {"task": "lexicon", "entries": [[n, lem, upos, ex] for n, (lem, upos, ex) in enumerate(items)]}
    if rejected:  # żądanie naprawcze: odrzucone glosy (zła forma dla części mowy) + polecenie poprawy
        payload["rejected"] = {str(n): rejected[lex_key(lem, upos)] for n, (lem, upos, _ex) in enumerate(items)
                               if lex_key(lem, upos) in rejected}
        payload["note"] = LEXICON_REPAIR_NOTE
    return LLMRequest(cid, SYSTEM_LEXICON, json.dumps(payload, ensure_ascii=False, separators=(",", ":")), max_tokens, "enrich_lexicon")


def _parse_lexicon(items: list[tuple[str, str, str]], rejected: dict | None = None, lenient: bool = False):
    """Parser porcji słownika. Glosy sprawdzane `clean_gloss` (U009): sensy innej części mowy są zdejmowane, a glosa bez
    żadnego zgodnego sensu trafia do `rejected` (klucz -> glosa modelu) zamiast do słownika — naprawia ją jedno dodatkowe
    żądanie (`repair_lexicon`). Odrzucone liczą się do pokrycia (nie powtarzamy przez nie całej porcji).
    `lenient` (żądanie naprawcze): glosa nadal niezgodna z heurystyką jest przyjmowana (lepsza niż pusta), z adnotacją."""

    def parse(rq: LLMRequest, data: dict) -> dict:
        if not isinstance(data, dict):
            raise ValueError("oczekiwano obiektu {n: glosa}")
        out, bad = {}, {}
        for n, (lem, upos, _ex) in enumerate(items):
            g = data.get(str(n))
            if not (isinstance(g, str) and g.strip()):
                continue
            key = lex_key(lem, upos)
            cg, issue = clean_gloss(g.strip(), upos, lem)
            if cg:
                out[key] = cg
            elif lenient:
                out[key] = g.strip()
                bad[key] = g.strip()
            else:
                bad[key] = g.strip()
        if len(out) + (0 if lenient else len(bad)) < LEXICON_MIN_COVERAGE * len(items):
            raise ValueError(f"za mało glos: {len(out)}/{len(items)}")
        if rejected is not None:
            rejected.update(bad)
        return out

    return parse


def lexicon_items(sents: list[ASentence], lexicon: Lexicon) -> list[tuple[str, str, str]]:
    """Nieznane jeszcze (lemat, UPOS) słów treściowych z przykładową (najczęstszą) formą, posortowane — deterministycznie,
    więc te same rozdziały dają te same porcje (i trafienia w cache odpowiedzi)."""
    forms: dict[tuple[str, str], dict[str, int]] = {}
    for s in sents:
        for t in s.tokens:
            if is_content(t) and (lex_key(t.lem, t.upos) not in lexicon or lexicon.stale(lex_key(t.lem, t.upos))):
                f = forms.setdefault((t.lem, t.upos), {})
                c = _core(t.t).lower() or t.lem
                f[c] = f.get(c, 0) + 1
    return [(lem, upos, sorted(fs.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]) for (lem, upos), fs in sorted(forms.items())]


def build_lexicon_requests(items: list[tuple[str, str, str]], tag: str, cfg: LLMConfig, lex_chunks: dict | None = None,
                           rejected: dict | None = None):
    n = max(1, cfg.lexicon_per_request)
    requests, parsers = [], {}
    for ci in range(0, len(items), n):
        part = items[ci : ci + n]
        cid = f"x-{tag}-{ci // n:04d}"
        requests.append(_lexicon_request(cid, part, cfg.max_tokens))
        parsers[cid] = _parse_lexicon(part, rejected)
        if lex_chunks is not None:
            lex_chunks[cid] = part
    return requests, parsers


def repair_lexicon(llm: LLMClient, cfg: LLMConfig, items: list[tuple[str, str, str]], rejected: dict, tag: str,
                   cache: ResponseCache | None = None) -> tuple[dict, list[str]]:
    """Jedno dodatkowe żądanie (zwykle kilka lematów na falę) dla glos odrzuconych przez `clean_gloss`: model dostaje
    odrzuconą glosę i polecenie podania znaczenia w formie właściwej dla części mowy. Zwraca (klucz -> glosa, ostrzeżenia).
    Błąd naprawy nie wywraca fali: lemat zostaje bez glosy (ostrzeżenie „pusty glos” przy zdaniu) i wraca w kolejnej fali."""
    todo = [it for it in items if lex_key(it[0], it[1]) in rejected]
    if not todo:
        return {}, []
    warns: list[str] = []
    still: dict = {}
    rq = _lexicon_request(f"x-{tag}-fix", todo, cfg.max_tokens, rejected)
    try:
        res = run_json(llm, [rq], _parse_lexicon(todo, still, lenient=True), attempts=1, cache=cache)[rq.custom_id]
    except EnrichError as e:
        return {}, [f"lexicon: naprawa glos nieudana ({len(todo)} lematów): {e}"[:300]]
    for key, g in still.items():
        warns.append(f"lexicon: {key}: glosa po naprawie nadal niezgodna z heurystyką części mowy: {g!r}")
    for key in rejected:
        if key not in res and any(lex_key(a, b) == key for a, b, _ in todo):
            warns.append(f"lexicon: {key}: brak glosy po naprawie (odrzucona: {rejected[key]!r})")
    return {k: (g, k in still) for k, g in res.items()}, warns


def make_lexicon_splitter(lex_chunks: dict, base_split, rejected: dict | None = None):
    """Ucięta odpowiedź słownika -> dwie połówki porcji lematów; inne żądania -> zwykły podział (`make_splitter`)."""

    def split(rq: LLMRequest):
        part = lex_chunks.get(rq.custom_id)
        if part is None:
            return base_split(rq)
        if len(part) < 2:
            return None
        mid = len(part) // 2
        out = []
        for suffix, half in (("a", part[:mid]), ("b", part[mid:])):
            cid = f"{rq.custom_id}-{suffix}"
            lex_chunks[cid] = half
            out.append((_lexicon_request(cid, half, rq.max_tokens), _parse_lexicon(half, rejected)))
        return out

    return split


def apply_sentence_results_lite(sents: list[ASentence], requests: list[LLMRequest], results: dict, state: BookState,
                                lexicon: Lexicon) -> None:
    """Lite: `pl`/pary/frazy z modelu, `ctx` słów z `align_ctx` (darmowo), `gl` ze słownika (lemat|UPOS); dalej ten sam kod
    co w trybie full (`_apply_sentence`: czyszczenie ctx, ostrzeżenia, rozłączne frazy)."""
    by_id = {s.sentence_id: s for s in sents}
    for rq in requests:
        for sid, e in sorted(results[rq.custom_id].items()):
            s = by_id[sid]
            mask = [is_content(t) for t in s.tokens]
            try:
                ctxs = align_ctx([_core(t.t) for t in s.tokens], e["pl"], mask)
            except Exception as ex:  # noqa: BLE001 - błąd wyrównania nie wywraca rozdziału: ctx puste + ostrzeżenie
                state.warnings.append(f"{sid}: align_ctx: {type(ex).__name__}: {ex}"[:200])
                ctxs = [None] * len(s.tokens)
            if len(ctxs) != len(s.tokens):
                state.warnings.append(f"{sid}: align_ctx zwrócił {len(ctxs)} pozycji zamiast {len(s.tokens)}")
                ctxs = [None] * len(s.tokens)
            words = []
            for i, t in enumerate(s.tokens):
                if not mask[i]:
                    continue
                c = ctxs[i]
                c = c.strip() if isinstance(c, str) and c.strip() else None
                words.append({"i": i, "gl": lexicon.gl(lex_key(t.lem, t.upos)), "ctx": c})
            _apply_sentence(s, {**e, "words": words}, state)


# --- gry -----------------------------------------------------------------------------------------
POOL_SIZE = 60
SCRAMBLE_MIN_WORDS, SCRAMBLE_MAX_WORDS = 5, 8  # długość zdań rozsypanki (wyrazy z literami), wg makiety
SCRAMBLE_PER_CHAPTER = 30
GAP_DISTRACTORS_ASKED = 5  # enrich-v3.4: model daje do 5 dystraktorów luki, do paczki idą 3 najlepsze (kontrakt: 4 opcje)


def word_count(s: ASentence) -> int:
    return sum(1 for t in s.tokens if re.search(r"[A-Za-z]", t.t))


def scramble_sentences(sents: list[ASentence], limit: int = SCRAMBLE_PER_CHAPTER) -> list[ASentence]:
    """Zdania do rozsypanki: pełne zdania 5–8 wyrazów z co najmniej 2 słowami treściowymi, rozłożone równo po rozdziale."""
    elig = [s for s in sents
            if SCRAMBLE_MIN_WORDS <= word_count(s) <= SCRAMBLE_MAX_WORDS
            and re.match(r"^[\"“'_]*[A-Z]", s.text) and re.search(r"[.!?][\"”'_]*$", s.text)
            and sum(1 for t in s.tokens if is_content(t) and not t.pn) >= 2]
    if len(elig) <= limit:
        return elig
    return [elig[int(i * len(elig) / limit)] for i in range(limit)]


def pick_candidates(sents: list[ASentence], count: int) -> list[ASentence]:
    elig = [s for s in sents if sum(1 for t in s.tokens if is_content(t)) >= 3]
    if count <= 0 or not elig:
        return []
    if len(elig) <= count:
        return elig
    return [elig[int(i * len(elig) / count)] for i in range(count)]


def _pre_post(s: ASentence, i: int) -> tuple[str, str]:
    """Tekst zdania (bez markerów kursywy) przed i po rdzeniu tokenu `i` — pre + odpowiedź + post = zdanie."""
    lead, _c, trail = _split_token(s.tokens[i].t)
    sepi = ("--" if s.tokens[i].sep == "--" else " ") if i else ""
    pre = "".join((("--" if t.sep == "--" else " ") if j else "") + t.t for j, t in enumerate(s.tokens[:i]))
    post = "".join(("--" if t.sep == "--" else " ") + t.t for t in s.tokens[i + 1 :])
    return _plain(pre + sepi + lead), _plain(trail + post)


def build_games_request(sents: list[ASentence], chapter: int, cfg: LLMConfig, count: int | None = None):
    """(żądanie, parser, kandydaci) albo None, gdy rozdział nie ma kandydatów do gier. Żądanie NIE zależy od wyników zdań.
    `count` = liczba kandydatów (domyślnie cfg.games_per_chapter; tryb batchy: przydział fragmentu rozdziału)."""
    cands = pick_candidates(sents, cfg.games_per_chapter if count is None else count)
    if not cands:
        return None
    # pula dystraktorów: losowa (deterministyczna dla rozdziału), NIE alfabetyczna — `sorted(...)[:60]` dawało same słowa na a/b
    lemmas = sorted({t.lem for s in sents for t in s.tokens if is_content(t)})
    pool = random.Random(f"pool-c{chapter}").sample(lemmas, min(POOL_SIZE, len(lemmas)))
    payload = {
        "task": "games",
        "chapter": chapter,
        "candidates": [
            {
                "sentence_id": s.sentence_id,
                "text": s.text.replace("_", ""),
                "tokens": [[i, _plain(t.t), t.lem, t.upos] for i, t in enumerate(s.tokens) if is_content(t)],
                "pool": pool,
            }
            for s in cands
        ],
    }

    def parse(rq, data):
        for key in ("definition", "substitution", "gap"):
            if not isinstance(data.get(key, []), list):
                raise ValueError(f"{key}: oczekiwano listy")
        return data

    rq = LLMRequest(f"g-c{chapter:02d}", SYSTEM_GAMES, json.dumps(payload, ensure_ascii=False), cfg.max_tokens, "enrich_games")
    return rq, parse, cands


def enrich_games(sents: list[ASentence], chapter: int, llm: LLMClient, cfg: LLMConfig, state: BookState, all_sentences: dict,
                 cache: ResponseCache | None = None, nlp=None) -> None:
    built = build_games_request(sents, chapter, cfg)
    if built is None:
        return
    rq, parse, cands = built
    data = run_json(llm, [rq], parse, cache=cache, split=make_splitter({}, cfg))[rq.custom_id]
    apply_games(data, cands, chapter, state, all_sentences, nlp)


def apply_games(data: dict, cands: list[ASentence], chapter: int, state: BookState, all_sentences: dict, nlp=None) -> None:
    by_id = {s.sentence_id: s for s in cands}
    # nlp = ten sam model spaCy co w adnotacji (bez drugiego ładowania); `pos_index` (lemat -> części mowy) walidator liczy
    # leniwie z `all_sentences`, czyli z puli ZDAŃ ROZDZIAŁU (źródło dystraktorów), i zapamiętuje w kontekście na czas rozdziału
    ctx = ValidationContext(all_sentences, nlp=nlp)

    def tok_of(item):
        s = by_id.get(item.get("sentence_id"))
        if s is None:
            return None, None
        i = item.get("token_index")
        if not isinstance(i, int) or not (0 <= i < len(s.tokens)) or not is_content(s.tokens[i]):
            return None, None
        return s, i

    def dist(item, answer_lemma, n=3, answer_form=""):
        # bez lematu i bez FORMY odpowiedzi, bez powtórek (wielkość liter bez znaczenia — tak liczy kontrakt `gap_options`);
        # Haiku potrafi podać jako dystraktor samą odpowiedź (rozdz. 2, 03.12.2026: paczka odrzucona przez kontrakt)
        out, seen = [], {answer_lemma.lower(), answer_form.lower()} - {""}
        for w in item.get("distractors", []):
            w = str(w).strip()
            if w and w.lower() not in seen:
                out.append(w)
                seen.add(w.lower())
        return out[:n] if len(out) >= min(n, 3) else None

    for it in data.get("definition", []):
        s, i = tok_of(it)
        d = dist(it, s.tokens[i].lem) if s else None
        if s is None or d is None or not str(it.get("def", "")).strip():
            state.warnings.append(f"c{chapter}: odrzucony element definition")
            continue
        t = s.tokens[i]
        state.games["definition"].append(
            apply_validator("definition", {
                "sentence_id": s.sentence_id, "lemma": t.lem, "pos": LEMMA_POS[t.upos], "def": str(it["def"]).strip(),
                "dist": [{"w": w, "src": "current_chapter"} for w in d], "gloss": t.gl or "", "leak": None,
            }, ctx)
        )
    for it in data.get("substitution", []):
        s, i = tok_of(it)
        if s is None or not str(it.get("sub", "")).strip():
            state.warnings.append(f"c{chapter}: odrzucony element substitution")
            continue
        t = s.tokens[i]
        sub = str(it["sub"]).strip()
        if sub.lower() == _core(t.t):
            # kontrakt (eg_contracts: game_token_mismatch) zabrania sub == orig nawet w elemencie niezwalidowanym —
            # taki element psuł cały batch (książka 45, batch 3, 03.12.2026)
            state.warnings.append(f"c{chapter}: odrzucony element substitution (sub == orig {sub!r})")
            continue
        state.games["substitution"].append(
            apply_validator("substitution", {
                "sentence_id": s.sentence_id, "token_index": i, "lemma": t.lem, "pos": LEMMA_POS[t.upos],
                "orig": _core(t.t), "sub": sub, "bad": bool(it.get("bad", False)), "field": str(it.get("field", "")),
                "why": str(it.get("why", "")),
                "gloss": {"orig": {"lemma": t.lem, "gl": str(it.get("gl_orig", t.gl or ""))}, "sub": {"lemma": sub, "gl": str(it.get("gl_sub", ""))}},
            }, ctx)
        )
    gap_v = REGISTRY["gap"]
    for it in data.get("gap", []):
        s, i = tok_of(it)
        d = dist(it, s.tokens[i].lem, n=GAP_DISTRACTORS_ASKED, answer_form=_core(s.tokens[i].t)) if s else None
        if d is not None and len(d) > 3 and hasattr(gap_v, "option_issue"):
            # model podaje do 5 dystraktorów (enrich-v3.4): wybieramy 3 pierwsze, które przechodzą test walidatora luki
            # (inna forma odpowiedzi, synonim, pasuje w kontekście); gdy dobrych jest mniej — pierwsze 3 (walidator odrzuci)
            t = s.tokens[i]
            scorer = ctx.fit_scorer if ctx.fit_scorer is not None else default_fit_scorer()
            good = [w for w in d if not gap_v.option_issue(s, i, _core(t.t), t.lem, LEMMA_POS[t.upos], w, ctx, scorer)]
            d = (good + [w for w in d if w not in good])[:3]
        elif d is not None:
            d = d[:3]
        if s is None or d is None:
            state.warnings.append(f"c{chapter}: odrzucony element gap")
            continue
        t = s.tokens[i]
        ans = _core(t.t)
        pre, post = _pre_post(s, i)
        state.games["gap"].append(
            apply_validator("gap", {
                "sentence_id": s.sentence_id, "token_index": i, "lemma": t.lem, "pos": LEMMA_POS[t.upos], "answer": ans,
                "gloss": t.ctx or "", "pre": pre, "post": post,
                "opts": [{"w": ans, "src": "current_chapter"}] + [{"w": w, "src": "current_chapter"} for w in d],
            }, ctx)
        )
    # brakujące gry: każdy kandydat powinien dostać definicję, podstawienie i lukę
    for key in ("definition", "substitution", "gap"):
        got = {str(it.get("sentence_id")) for it in data.get(key, []) if isinstance(it, dict)}
        for s in cands:
            if s.sentence_id not in got:
                state.warnings.append(f"c{chapter}: brak gry {key} dla {s.sentence_id}")
    for it in state.games["gap"]:
        if it.get("validated") is False and it.get("sentence_id") in by_id:
            state.warnings.append(f"c{chapter}: luka {it['sentence_id']} odrzucona przez walidator")
    # rozsypanka: zdania 5–8 wyrazów z całego rozdziału (kandydaci gier bywają dłużsi)
    chapter_sents = [x for x in all_sentences.values() if getattr(getattr(x, "rec", None), "chapter", chapter) == chapter] or list(cands)
    chapter_sents.sort(key=lambda x: x.sentence_id)
    for s in scramble_sentences(chapter_sents):
        state.games["scramble"].append(apply_validator("scramble", {"sentence_id": s.sentence_id}, ctx))


def enrich_chapter(sents: list[ASentence], chapter: int, llm: LLMClient, cfg: LLMConfig, state: BookState, all_sentences: dict,
                   cache: ResponseCache | None = None, nlp=None, lexicon: Lexicon | None = None) -> None:
    if cfg.enrich_mode == "lite":
        enrich_wave([ChapterJob(chapter, sents, state, all_sentences)], llm, cfg, cache, nlp, lexicon)
        return
    enrich_sentences(sents, chapter, llm, cfg, state, cache)
    enrich_games(sents, chapter, llm, cfg, state, all_sentences, cache, nlp)


@dataclass
class ChapterJob:
    chapter: int
    sents: list[ASentence]
    state: BookState
    by_id: dict
    # tryb batchy (fragment rozdziału): zdania poprzedzające fragment jako kontekst pierwszej porcji oraz liczba kandydatów gier
    lead: list[str] | None = None
    games: int | None = None


def _window_split(jobs: list["ChapterJob"], window: set[str]) -> list[tuple[list[ASentence], list[ASentence], list[ASentence]]]:
    """Dla każdego fragmentu: (zdania przed oknem, zdania okna, zdania po oknie) — okno = ciągły zakres zdań od miejsca czytelnika."""
    out = []
    for job in jobs:
        idx = [i for i, s in enumerate(job.sents) if s.sentence_id in window]
        if not idx:
            out.append((list(job.sents), [], []))
            continue
        a, b = idx[0], idx[-1] + 1
        out.append((job.sents[:a], job.sents[a:b], job.sents[b:]))
    return out


def _align_workers() -> int:
    try:
        return max(0, int(os.environ.get("EG_ALIGN_WORKERS") or 2))
    except ValueError:
        return 2


def _install_align_prefetch(llm: LLMClient, parsers: dict, chunks: dict, skip: set | None = None,
                            gate: threading.Event | None = None):
    """Hak on_response: odpowiedź porcji zdań (tryb lite) -> ctx słów liczony od razu w puli wątków tła (align), równolegle
    z czekaniem na pozostałe odpowiedzi. Zwraca funkcję sprzątającą. Tylko z prawdziwym `align_ctx` (testy z atrapą align
    i EG_ALIGN_WORKERS=0 -> bez zmian w zachowaniu)."""
    workers = _align_workers()
    if not workers or _align_mod is None or align_ctx is not _align_mod.align_ctx or not hasattr(llm, "complete"):
        return lambda: None
    ex = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="eg-align")
    prev = getattr(llm, "on_response", None)
    held: list = []  # zlecenia wstrzymane do otwarcia `gate` (szybkie okno ma pierwszeństwo do CPU: runner ma 2 rdzenie)
    hold_lock = threading.Lock()

    def submit(args) -> None:
        if gate is not None and not gate.is_set():
            with hold_lock:
                if not gate.is_set():
                    held.append(args)
                    return
        _align_mod.prefetch_ctx(ex, *args)

    def flush() -> None:
        while True:
            gate.wait()
            with hold_lock:
                todo, held[:] = list(held), []
            for args in todo:
                _align_mod.prefetch_ctx(ex, *args)
            return

    if gate is not None:
        threading.Thread(target=flush, name="eg-align-gate", daemon=True).start()

    def hook(rq: LLMRequest, r: LLMResponse) -> None:
        if prev is not None:
            prev(rq, r)
        if rq.stage != "enrich_sentences" or r.error or not r.text or (skip and rq.custom_id in skip):
            return  # porcje szybkiego okna liczy od razu wątek okna (bez kolejki za resztą batcha)
        parse, chunk = parsers.get(rq.custom_id), chunks.get(rq.custom_id)
        if parse is None or chunk is None:
            return
        try:
            got = parse(rq, parse_json_text(r.text))
        except _PARSE_ERRORS:
            return  # zła odpowiedź: run_json i tak ją odrzuci/ponowi
        for s in chunk:
            e = got.get(s.sentence_id)
            if e:
                submit(([_core(t.t) for t in s.tokens], e["pl"], [is_content(t) for t in s.tokens]))

    try:
        llm.on_response = hook  # type: ignore[attr-defined]
    except AttributeError:
        ex.shutdown(wait=False)
        return lambda: None

    def done() -> None:
        if gate is not None:
            gate.set()
        try:
            llm.on_response = prev  # type: ignore[attr-defined]
        except AttributeError:
            pass
        ex.shutdown(wait=True)

    return done


def enrich_wave(jobs: list[ChapterJob], llm: LLMClient, cfg: LLMConfig, cache: ResponseCache | None = None, nlp=None,
                lexicon: Lexicon | None = None, window: set[str] | None = None, on_window=None) -> None:
    """Fala = kilka rozdziałów naraz: żądania zdań I gier wszystkich rozdziałów idą w JEDNYM wywołaniu (w trybie batch: jedna
    partia zamiast ≥2 kolejnych na rozdział). Żądanie gier nie zależy od odpowiedzi zdań, więc można je wysłać razem.
    Wyniki są stosowane per rozdział: najpierw zdania (gl/ctx), potem gry — jak w `enrich_chapter`.
    Tryb lite: w tym samym wywołaniu idą też żądania słownika (glosy lematów nieznanych jeszcze w `lexicon` — z całej fali,
    każdy lemat raz); po odpowiedzi słownik jest uzupełniany, a dopiero potem stosowane są zdania (gl ze słownika).

    Szybkie okno (od 04.12.2026, text-speedup; tylko tryb lite): `window` = identyfikatory ciągłego zakresu zdań od miejsca
    czytelnika. Ich porcja zdań i glosy ich nowych lematów idą OSOBNYM, małym wywołaniem w wątku obok (wysłanym jako pierwsze),
    a po odpowiedzi `on_window([(rozdział, zdania okna, stan)])` dostaje gotowe zdania okna (pl, frazy, gl, ctx) na KOPIACH —
    wywołujący zapisuje z nich plik częściowy. Reszta batcha (pozostałe porcje, słownik, gry) idzie równolegle jak dotąd; wynik
    końcowy składa się z odpowiedzi obu wywołań (okno nie jest wysyłane drugi raz). Te same prompty i model."""
    lite = cfg.enrich_mode == "lite"
    if lite and lexicon is None:
        lexicon = Lexicon()
    use_window = bool(lite and window and on_window is not None and any(s.sentence_id in window for j in jobs for s in j.sents))
    requests: list[LLMRequest] = []
    parsers: dict = {}
    chunks: dict = {}
    befores: dict = {}
    lex_chunks: dict = {}
    rejected: dict = {}  # glosy odrzucone przez clean_gloss (U009) — naprawiane jednym dodatkowym żądaniem po fali
    plans = []
    wreqs: list[LLMRequest] = []  # szybkie okno: porcje zdań okna + słownik ich nowych lematów
    wlreqs: list[LLMRequest] = []
    wsplits = _window_split(jobs, window or set()) if use_window else []
    wkeys: set = set()
    items_w: list = []
    if lite:
        items = lexicon_items([s for job in jobs for s in job.sents], lexicon)
        if use_window:
            items_w = lexicon_items([s for _p, w, _q in wsplits for s in w], lexicon)
            wkeys = {lex_key(a, b) for a, b, _ex in items_w}
            items_rest = [it for it in items if lex_key(it[0], it[1]) not in wkeys]
            wlreqs, wlparsers = build_lexicon_requests(items_w, f"w{jobs[0].chapter:02d}", cfg, lex_chunks, None)
            parsers.update(wlparsers)
            wreqs += wlreqs
            lreqs, lparsers = build_lexicon_requests(items_rest, f"c{jobs[0].chapter:02d}" if jobs else "c00", cfg, lex_chunks, rejected)
        else:
            lreqs, lparsers = build_lexicon_requests(items, f"c{jobs[0].chapter:02d}" if jobs else "c00", cfg, lex_chunks, rejected)
        requests += lreqs
        parsers.update(lparsers)
    wjobs = []  # (job, porcje okna)
    for k, job in enumerate(jobs):
        if use_window:
            pre, win, post = wsplits[k]
            bmap = _before_map(job.sents, job.lead)
            sreqs, sparsers = build_sentence_requests(pre, job.chapter, cfg, chunks, befores, bmap=bmap) if pre else ([], {})
            wq, wp = build_sentence_requests(win, job.chapter, cfg, chunks, befores, bmap=bmap, id_prefix="w") if win else ([], {})
            nq, npar = build_sentence_requests(post, job.chapter, cfg, chunks, befores, bmap=bmap,
                                               first_index=len(sreqs)) if post else ([], {})
            parsers.update(sparsers)
            parsers.update(wp)
            parsers.update(npar)
            wreqs += wq
            requests += sreqs + nq
            if win:
                wjobs.append((job, win, wq))
            ordered = sreqs + wq + nq  # kolejność tekstu (frazy dostają indeksy w kolejności zdań)
        else:
            ordered, sparsers = build_sentence_requests(job.sents, job.chapter, cfg, chunks, befores, job.lead)
            parsers.update(sparsers)
            requests += ordered
        built = build_games_request(job.sents, job.chapter, cfg, job.games)
        if built:
            grq, gparse, cands = built
            requests.append(grq)
            parsers[grq.custom_id] = gparse
        plans.append((job, ordered, built))
    split = make_splitter(chunks, cfg, befores)
    if lite:
        split = make_lexicon_splitter(lex_chunks, split, rejected)
    model = getattr(llm, "model_version", "") or getattr(llm, "model_name", "")
    gate = threading.Event() if use_window else None
    cleanup = _install_align_prefetch(llm, parsers, chunks, {rq.custom_id for rq in wreqs}, gate) if lite else (lambda: None)
    try:
        win_out: dict = {}
        th = None
        if use_window:
            rejected_w: dict = {}
            wsplit = make_lexicon_splitter(lex_chunks, make_splitter(chunks, cfg, befores), rejected_w)
            for rq in wlreqs:  # parser słownika okna zbiera odrzucone glosy do osobnego słownika (naprawa w wątku okna)
                parsers[rq.custom_id] = _parse_lexicon(lex_chunks[rq.custom_id], rejected_w)

            def window_work() -> None:
                t0 = time.perf_counter()
                try:
                    res = run_json(llm, wreqs, lambda rq, data: parsers[rq.custom_id](rq, data), cache=cache, split=wsplit)
                    win_out["results"] = res
                    win_out["llm_s"] = round(time.perf_counter() - t0, 3)
                    for rq in wlreqs:
                        for key, g in res[rq.custom_id].items():
                            lexicon.add(key, g, model, PROMPT_VERSION_LITE, replace=True)
                    # plik częściowy NAJPIERW (glosy odrzucone przez clean_gloss są w nim puste — zwykle 0–4 lematy na batch);
                    # naprawa glos (jedno dodatkowe żądanie) dopiero potem — trafia do pełnego batcha
                    parts = []
                    for job, win, wq in wjobs:
                        wcopy = copy.deepcopy(win)  # okno na kopiach: wynik końcowy stosuje te same odpowiedzi do oryginałów
                        st = BookState()
                        apply_sentence_results_lite(wcopy, wq, res, st, lexicon)
                        parts.append((job.chapter, wcopy, st))
                    win_out["apply_s"] = round(time.perf_counter() - t0, 3)
                    gate.set()  # okno policzone: align reszty batcha rusza z wstrzymanej kolejki
                    try:
                        on_window(parts)
                    except Exception as e:  # noqa: BLE001
                        print(f"[window] błąd zapisu okna: {type(e).__name__}: {e}"[:300], file=sys.stderr, flush=True)
                    rej = {k: g for k, g in rejected_w.items() if k not in lexicon or lexicon.stale(k)}
                    if rej:
                        fixed, warns = repair_lexicon(llm, cfg, items_w, rej, f"w{jobs[0].chapter:02d}", cache)
                        for key, (g, unsure) in fixed.items():
                            lexicon.add(key, g, model, PROMPT_VERSION_LITE, replace=True, checked=unsure)
                        win_out["warnings"] = [f"lexicon (okno): {len(rej)} glos w złej formie dla części mowy -> naprawa: "
                                               f"{', '.join(sorted(rej)[:10])}"] + warns
                    print(f"[window] odpowiedzi okna po {win_out['llm_s']} s, okno gotowe po {win_out['apply_s']} s", file=sys.stderr,
                          flush=True)
                except Exception as e:  # noqa: BLE001 — okno to przyspieszenie: błąd nie psuje batcha (reszta i tak liczy okno)
                    gate.set()
                    win_out["error"] = e
                    print(f"[window] błąd szybkiego okna: {type(e).__name__}: {e}"[:300], file=sys.stderr, flush=True)

            th = threading.Thread(target=window_work, name="eg-window", daemon=True)
            th.start()
        results = run_json(llm, requests, lambda rq, data: parsers[rq.custom_id](rq, data), cache=cache, split=split)
        if th is not None:
            th.join()
            if "results" not in win_out:
                if isinstance(win_out.get("error"), (StopWithPartial,)):
                    raise win_out["error"]
                # okno nie dostało odpowiedzi: ostatnia próba w głównym wątku (z cache — zapłacone odpowiedzi nie idą drugi raz)
                win_out["results"] = run_json(llm, wreqs, lambda rq, data: parsers[rq.custom_id](rq, data), cache=cache, split=split)
                for rq in wlreqs:
                    for key, g in win_out["results"][rq.custom_id].items():
                        lexicon.add(key, g, model, PROMPT_VERSION_LITE, replace=True)
            results.update(win_out["results"])
            if jobs and win_out.get("warnings"):
                jobs[0].state.warnings.extend(win_out["warnings"])
        if lite:
            for cid in lreqs:
                for key, g in results[cid.custom_id].items():
                    lexicon.add(key, g, model, PROMPT_VERSION_LITE, replace=True)
            rejected = {k: g for k, g in rejected.items() if k not in lexicon or lexicon.stale(k)}
            if rejected:
                fixed, warns = repair_lexicon(llm, cfg, items, rejected, f"c{jobs[0].chapter:02d}", cache)
                for key, (g, unsure) in fixed.items():
                    lexicon.add(key, g, model, PROMPT_VERSION_LITE, replace=True, checked=unsure)
                if jobs:
                    jobs[0].state.warnings.extend(
                        [f"lexicon: {len(rejected)} glos w złej formie dla części mowy -> naprawa: {', '.join(sorted(rejected)[:10])}"] + warns)
        for job, sreqs, built in plans:
            if lite:
                apply_sentence_results_lite(job.sents, sreqs, results, job.state, lexicon)
            else:
                apply_sentence_results(job.sents, sreqs, results, job.state)
            if built:
                grq, _p, cands = built
                apply_games(results[grq.custom_id], cands, job.chapter, job.state, job.by_id, nlp)
    finally:
        cleanup()
