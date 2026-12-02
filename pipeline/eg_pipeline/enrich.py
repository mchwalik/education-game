"""Etap 5: wzbogacenie modelem językowym — tłumaczenia zdań (wsadowo), `gl`/`ctx` słów, frazy, materiały gier.

Adapter modelu (`llm.py`) jest wstrzykiwany: prawdziwy klient (sync/batch) albo atrapa `MockLLM` (--mock).
Wynik modelu jest ZAWSZE walidowany i scalany tym samym kodem — atrapa odpowiada w tym samym formacie JSON.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

from .annotate import ASentence, AToken
from .config import LLMConfig
from .labels import LEMMA_POS
from .llm import LLMClient, LLMRequest, LLMResponse, parse_json_text
from .prompts import SYSTEM_GAMES, SYSTEM_SENTENCES
from .validators import REGISTRY, ValidationContext
from .validators import apply as apply_validator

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
def run_json(llm: LLMClient, requests: list[LLMRequest], parse, attempts: int = 2) -> dict:
    results: dict = {}
    pending = list(requests)
    errors: dict[str, str] = {}
    for _ in range(attempts):
        if not pending:
            break
        resps: list[LLMResponse] = llm.complete(pending)
        nxt = []
        for rq, r in zip(pending, resps):
            try:
                if r.error or r.text is None:
                    raise ValueError(r.error or "pusta odpowiedź")
                results[rq.custom_id] = parse(rq, parse_json_text(r.text))
            except (ValueError, KeyError, TypeError, IndexError) as e:  # JSONDecodeError dziedziczy po ValueError
                errors[rq.custom_id] = f"{type(e).__name__}: {e}"
                nxt.append(rq)
        pending = nxt
    if pending:
        raise EnrichError("model nie zwrócił poprawnej odpowiedzi dla: " + "; ".join(f"{rq.custom_id} ({errors[rq.custom_id]})" for rq in pending))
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
            for w in e.get("words", []):
                i = int(w["i"])
                if not (0 <= i < len(toks)) or not is_content(toks[i]):
                    raise ValueError(f"{sid}: słowo {i} poza zakresem lub nietreściowe")
                if not isinstance(w["gl"], str) or not isinstance(w["ctx"], str):
                    raise ValueError(f"{sid}: gl/ctx muszą być tekstem")
            for p in e.get("phrases", []):
                a, b = int(p["a"]), int(p["b"])
                if not (0 <= a <= b < len(toks)):
                    raise ValueError(f"{sid}: fraza poza zakresem")
            got[sid] = e
        missing = set(by_id) - set(got)
        if missing:
            raise ValueError(f"brak zdań w odpowiedzi: {sorted(missing)[:3]}")
        return got

    return parse


def _apply_sentence(s: ASentence, e: dict, state: BookState) -> None:
    s.pl = e["pl"].strip()
    for w in e.get("words", []):
        t = s.tokens[int(w["i"])]
        t.gl, t.ctx, t.pl = w["gl"].strip(), w["ctx"].strip(), w["ctx"].strip()
    for p in e.get("pairs", []):
        a, b = int(p["a"]), int(p["b"])
        if 0 <= a < len(s.tokens) and s.tokens[a].prt and s.tokens[a].prt["b"] == b:
            s.tokens[a].prt["gl"] = str(p["gl"]).strip()  # ten sam słownik jest też w tokenie cząstki
    for p in e.get("phrases", []):
        label = re.sub(r"\s+", " ", str(p["label"]).strip().lower())
        if not label or ":" in label or "#" in label:
            state.warnings.append(f"{s.sentence_id}: odrzucona fraza {label!r}")
            continue
        a, b = int(p["a"]), int(p["b"])
        key = f"en:{label}:phrase"
        idx = state.phrase_index.get(key)
        surface = " ".join(_plain(t.t) for t in s.tokens[a : b + 1])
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
            if t.ph is None:
                t.ph = idx


def enrich_sentences(sents: list[ASentence], chapter: int, llm: LLMClient, cfg: LLMConfig, state: BookState) -> None:
    n = max(1, cfg.sentences_per_request)
    chunks = [sents[i : i + n] for i in range(0, len(sents), n)]
    requests, parsers = [], {}
    for ci, chunk in enumerate(chunks):
        cid = f"s-c{chapter:02d}-{ci:04d}"
        payload = {"task": "sentences", "sentences": [_sentence_payload(s) for s in chunk]}
        rq = LLMRequest(cid, SYSTEM_SENTENCES, json.dumps(payload, ensure_ascii=False), cfg.max_tokens, "enrich_sentences")
        requests.append(rq)
        parsers[cid] = _parse_sentences(chunk)
    results = run_json(llm, requests, lambda rq, data: parsers[rq.custom_id](rq, data))
    by_id = {s.sentence_id: s for s in sents}
    for rq in requests:  # kolejność deterministyczna (frazy dostają indeksy w kolejności tekstu)
        for sid, e in sorted(results[rq.custom_id].items()):
            _apply_sentence(by_id[sid], e, state)


# --- gry -----------------------------------------------------------------------------------------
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


def enrich_games(sents: list[ASentence], chapter: int, llm: LLMClient, cfg: LLMConfig, state: BookState, all_sentences: dict) -> None:
    cands = pick_candidates(sents, cfg.games_per_chapter)
    if not cands:
        return
    pool = sorted({t.lem for s in sents for t in s.tokens if is_content(t)})[:60]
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
    by_id = {s.sentence_id: s for s in cands}

    def parse(rq, data):
        for key in ("definition", "substitution", "gap"):
            if not isinstance(data.get(key, []), list):
                raise ValueError(f"{key}: oczekiwano listy")
        return data

    rq = LLMRequest(f"g-c{chapter:02d}", SYSTEM_GAMES, json.dumps(payload, ensure_ascii=False), cfg.max_tokens, "enrich_games")
    data = run_json(llm, [rq], parse)[rq.custom_id]
    ctx = ValidationContext(all_sentences)

    def tok_of(item):
        s = by_id.get(item.get("sentence_id"))
        if s is None:
            return None, None
        i = item.get("token_index")
        if not isinstance(i, int) or not (0 <= i < len(s.tokens)) or not is_content(s.tokens[i]):
            return None, None
        return s, i

    def dist(item, answer_lemma, n=3):
        out = []
        for w in item.get("distractors", []):
            w = str(w).strip()
            if w and w.lower() != answer_lemma and w not in out:
                out.append(w)
        return out[:n] if len(out) >= n else None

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
        state.games["substitution"].append(
            apply_validator("substitution", {
                "sentence_id": s.sentence_id, "token_index": i, "lemma": t.lem, "pos": LEMMA_POS[t.upos],
                "orig": _core(t.t), "sub": sub, "bad": bool(it.get("bad", False)), "field": str(it.get("field", "")),
                "why": str(it.get("why", "")),
                "gloss": {"orig": {"lemma": t.lem, "gl": str(it.get("gl_orig", t.gl or ""))}, "sub": {"lemma": sub, "gl": str(it.get("gl_sub", ""))}},
            }, ctx)
        )
    for it in data.get("gap", []):
        s, i = tok_of(it)
        d = dist(it, s.tokens[i].lem) if s else None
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
    for s in cands:
        state.games["scramble"].append(apply_validator("scramble", {"sentence_id": s.sentence_id}, ctx))


def enrich_chapter(sents: list[ASentence], chapter: int, llm: LLMClient, cfg: LLMConfig, state: BookState, all_sentences: dict) -> None:
    enrich_sentences(sents, chapter, llm, cfg, state)
    enrich_games(sents, chapter, llm, cfg, state, all_sentences)
