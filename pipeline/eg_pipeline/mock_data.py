"""Deterministyczne odpowiedzi atrapy modelu (tryb --mock). Zero losowości, zero sieci."""

from __future__ import annotations


def _sentences_answer(payload: dict) -> dict:
    out = []
    for s in payload["sentences"]:
        words = [
            {"i": tk[0], "gl": f"gl({tk[2]})", "ctx": f"ctx({tk[2]})"}
            for tk in s["tokens"]
            if tk[4] == 1
        ]
        pairs = [{"a": p["a"], "b": p["b"], "gl": f"gl({p['key']})"} for p in s.get("pairs", [])]
        phrases = []
        n = int(s["id"].rsplit(":s", 1)[1])
        if n % 7 == 0 and len(s["tokens"]) >= 3:  # reguła atrapy: co siódme zdanie ma „frazę” z 3 pierwszych tokenów
            label = " ".join(tk[2] for tk in s["tokens"][:3])
            phrases.append({"a": 0, "b": 2, "label": label, "gl": f"gl({label})", "ctx": f"ctx({label})"})
        # `ctx` atrapy jest częścią jej „tłumaczenia” (jak wymaga prompt enrich-v2: ctx = dokładnie słowa z `pl`)
        ctxs = " ".join(w["ctx"] for w in words + phrases)
        out.append({"id": s["id"], "pl": f"[PL] {s['text']}" + (f" — {ctxs}" if ctxs else ""), "words": words, "pairs": pairs,
                    "phrases": phrases})
    return {"sentences": out}


def _games_answer(payload: dict) -> dict:
    defs, subs, gaps = [], [], []
    pool = payload["candidates"][0]["pool"] if payload["candidates"] else []
    for c in payload["candidates"]:
        if not c["tokens"]:
            continue
        i, form, lem, upos = max(c["tokens"], key=lambda t: (len(t[2]), -t[0]))
        others = [w for w in pool if w != lem][:3]
        while len(others) < 3:
            others.append(f"mock{len(others)}")
        defs.append({"sentence_id": c["sentence_id"], "token_index": i, "def": f"definition of a word ({upos})", "distractors": others})
        subs.append(
            {"sentence_id": c["sentence_id"], "token_index": i, "sub": f"{lem}-sub", "bad": False,
             "field": "mock", "why": "Podstawienie zmienia znaczenie zdania.", "gl_orig": f"gl({lem})", "gl_sub": f"gl({lem}-sub)"}
        )
        gaps.append({"sentence_id": c["sentence_id"], "token_index": i, "distractors": others})
    return {"definition": defs, "substitution": subs, "gap": gaps}


def _sentences_lite_answer(payload: dict) -> dict:
    """Tryb lite: tylko pl + pary + frazy (zapis tablicowy), te same reguły atrapy co `_sentences_answer`."""
    out = []
    for s in payload["sentences"]:
        e: dict = {"id": s["id"]}
        pairs = [[p[0], p[1], f"gl({p[2]})"] for p in s.get("pairs", [])]
        phrases = []
        n = int(s["id"].rsplit(":s", 1)[1])
        if n % 7 == 0 and len(s["tokens"]) >= 3:
            label = " ".join(str(tk[1]).lower() for tk in s["tokens"][:3])
            phrases.append([0, 2, label, f"gl({label})", f"ctx({label})"])
        ctxs = " ".join(p[4] for p in phrases)
        e["pl"] = f"[PL] {s['text']}" + (f" — {ctxs}" if ctxs else "")
        if pairs:
            e["pairs"] = pairs
        if phrases:
            e["phrases"] = phrases
        out.append(e)
    return {"s": out}


def _lexicon_answer(payload: dict) -> dict:
    return {str(n): f"gl({lem})" for n, lem, _upos, _ex in payload["entries"]}


# atrapa zadania „daily”: szablon zdania wg części mowy (słowo docelowe zawsze w środku, nigdy pierwsze/ostatnie), 3 stałe dystraktory
_DAILY_FRAMES = {
    "NOUN": ("I saw the {w} at the market today.", "Widziałem {pl} dziś na targu.", ["window", "river", "spoon", "carpet"]),
    "VERB": ("We can {w} it after lunch today.", "Możemy to zrobić po obiedzie ({pl}).", ["paint", "borrow", "wash", "melt"]),
    "ADJ": ("The room looked very {w} this morning.", "Pokój wyglądał dziś rano bardzo {pl}.", ["tiny", "loud", "round", "sticky"]),
    "ADV": ("She spoke {w} to her friend again.", "Znowu rozmawiała z przyjaciółką ({pl}).", ["slowly", "quietly", "politely", "gently"]),
}
_DAILY_SUBS = {"NOUN": "ladder", "VERB": "paint", "ADJ": "round", "ADV": "loudly"}


def _daily_answer(payload: dict) -> dict:
    out = []
    for k, lem, upos, gl in payload["items"]:
        en, pl, xs = _DAILY_FRAMES.get(upos, _DAILY_FRAMES["NOUN"])
        xs = [x for x in xs if x != lem][:3]
        sub = _DAILY_SUBS.get(upos, "ladder")
        out.append({"k": k, "en": en.format(w=lem), "pl": pl.format(pl=gl), "f": lem, "x": xs,
                    "s": [sub, f"Zdanie ze słowem „{sub}” nie ma sensu.", "mock", f"gl({lem})", f"gl({sub})"] if sub != lem else None})
    return {"d": out}


def mock_answer(payload: dict) -> dict:
    task = payload.get("task")
    if task == "sentences":
        return _sentences_answer(payload)
    if task == "sentences_lite":
        return _sentences_lite_answer(payload)
    if task == "lexicon":
        return _lexicon_answer(payload)
    if task == "games":
        return _games_answer(payload)
    if task == "daily":
        return _daily_answer(payload)
    raise ValueError(f"nieznane zadanie atrapy: {task!r}")
