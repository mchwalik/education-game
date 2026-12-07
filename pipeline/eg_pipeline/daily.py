"""Zdania „z codziennego języka” (`games.daily`, od 07.12.2026): jedno zadanie modelu na batch.

Przepływ (batch_run.run_batches, po `enrich_wave`, gdy znany jest słownik batcha):
1. `select_lemmas` — deterministyczny, równomierny po batchu wybór lematów uczonych w batchu (z glosami);
2. `build_request` — JEDNO żądanie modelu (SYSTEM_DAILY): lista [k, lemat, UPOS, glosa];
3. `build_items` — z odpowiedzi budujemy elementy kontraktu (`DailyItem`): `toks`, flagi funkcyjne (spaCy `labels.is_func`
   albo lista awaryjna), `target`, `gap` (pre/answer/post + 4 opcje), `sub`; KAŻDY element przechodzi walidację, odrzucone
   dają ostrzeżenie (nie błąd batcha).

Format `gap`: `pre` i `post` bez spacji brzegowych, `en == " ".join(niepuste[pre, answer, post])`; słowo docelowe nie jest ani
pierwszym, ani ostatnim wyrazem zdania i nie ma przy sobie interpunkcji, więc zawsze `pre + " " + answer + " " + post == en`.
"""

from __future__ import annotations

import json
import random
import re
from dataclasses import dataclass, field

from .config import LLMConfig
from .enrich import is_content
from .labels import LEMMA_POS, is_func
from .llm import LLMRequest
from .prompts import DAILY_PROMPT_VERSION, SYSTEM_DAILY

DAILY_MIN = 12  # minimalna liczba zdań na batch
DAILY_MAX = 40  # górny limit (koszt wyjścia i długość odpowiedzi)
MIN_WORDS, MAX_WORDS = 5, 12
SELECT_POS = ("NOUN", "VERB", "ADJ", "ADV")  # UPOS lematów brane do zdań (jak gry Luka/Podstawienie: słowa treściowe)
TOKENS_PER_ITEM = 300  # górna granica tokenów wyjścia na element (pomiar: patrz raport; Polish tokenizuje gorzej niż angielski)
TOKENS_BASE = 300

_WORD = re.compile(r"^[A-Za-z]+(?:'[a-z]+)?(?:-[A-Za-z]+)?$")
_LEMMA_OK = re.compile(r"^[a-z]{3,}$")
_EDGE = ".,!?;:\"“”‘’()[]…—–"
# lista awaryjna słów funkcyjnych (bez spaCy, np. testy bez modelu): przedimki, przyimki, spójniki, pomocnicze, zaimki
FALLBACK_FUNC = frozenset(
    "a an the of to in on at by for with from up down out off over under into onto about after before between through during as "
    "and or but nor so if because than then that this these those there here is am are was were be been being do does did have has "
    "had will would can could shall should may might must not no i me my mine you your he him his she her it its we us our they "
    "them their who whom whose which what when where how why too very just also".split()
)
# słowa, których nie chcemy w zdaniach dla ucznia (przemoc, używki, dorosłe tematy) — siatka bezpieczeństwa obok promptu
BANNED_WORDS = frozenset(
    "kill kills killed killing murder murdered blood bloody dead death die dies died dying gun guns weapon weapons shoot shot stab "
    "knife sex sexual naked drug drugs drunk beer wine vodka whisky alcohol cigarette cigarettes smoke smoking suicide rape war "
    "bomb bombs crime criminal prison police".split()
)
# podstawienie nie może być liczbą/jednostką czasu/miary/kolorem itp. (jak walidator substitution-check, wersja skrócona)
BANNED_SUB = frozenset(
    "one two three four five six seven eight nine ten hundred thousand first second third minute minutes hour hours day days week "
    "weeks month months year years monday tuesday wednesday thursday friday saturday sunday january february march april may june "
    "july august september october november december spring summer autumn winter red blue green yellow black white brown grey gray "
    "pink orange purple north south east west left right mother father brother sister son daughter".split()
)


@dataclass
class DailyResult:
    items: list[dict] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    requested: int = 0
    rejected: dict[str, int] = field(default_factory=dict)  # powód -> liczba

    def report(self) -> dict:
        return {"requested": self.requested, "accepted": len(self.items), "rejected": dict(sorted(self.rejected.items()))}


# --- 1. wybór lematów -----------------------------------------------------------------------------------------------------
def want_count(game_candidates: int) -> int:
    """Liczba zdań ≈ max(12, liczba kandydatów gier batcha), ograniczona do DAILY_MAX."""
    return max(DAILY_MIN, min(DAILY_MAX, int(game_candidates)))


def select_lemmas(sents: list, lexicon, count: int) -> list[tuple[str, str, str]]:
    """[(lemat, UPOS, glosa)] — do `count` lematów batcha, deterministycznie i RÓWNOMIERNIE po batchu (kolejność pierwszego
    wystąpienia w tekście, potem co L/count-ty). Tylko NOUN/VERB/ADJ/ADV, lemat z liter (≥3), bez nazw własnych, z glosą
    (ze słownika batcha albo z tokenu)."""
    seen: dict[tuple[str, str], str] = {}
    for s in sents:
        for t in s.tokens:
            if not is_content(t) or t.upos not in SELECT_POS:
                continue
            lem = (t.lem or "").lower()
            if not _LEMMA_OK.match(lem) or lem in BANNED_WORDS:
                continue
            key = (lem, t.upos)
            if key in seen:
                continue
            gl = ""
            if lexicon is not None:
                from .lexicon import lex_key

                gl = lexicon.gl(lex_key(t.lem, t.upos))
            gl = gl or (t.gl or "")
            if gl.strip():
                seen[key] = gl.strip()
    # jedno hasło na lemat (pierwsza część mowy z tekstu)
    uniq: list[tuple[str, str, str]] = []
    have: set[str] = set()
    for (lem, upos), gl in seen.items():
        if lem not in have:
            have.add(lem)
            uniq.append((lem, upos, gl))
    n = len(uniq)
    if count <= 0 or n == 0:
        return []
    if n <= count:
        return uniq
    return [uniq[int(i * n / count)] for i in range(count)]


# --- 2. żądanie -----------------------------------------------------------------------------------------------------------
def build_request(picked: list[tuple[str, str, str]], batch_no: int, cfg: LLMConfig, tag: str = "") -> LLMRequest:
    payload = {"task": "daily", "v": DAILY_PROMPT_VERSION,
               "items": [[k + 1, lem, upos, gl] for k, (lem, upos, gl) in enumerate(picked)]}
    return _request(f"daily-b{batch_no:03d}{tag}", payload, cfg)


def _request(cid: str, payload: dict, cfg: LLMConfig) -> LLMRequest:
    n = len(payload["items"])
    max_tokens = min(cfg.max_tokens, TOKENS_BASE + TOKENS_PER_ITEM * n)
    return LLMRequest(cid, SYSTEM_DAILY, json.dumps(payload, ensure_ascii=False, separators=(",", ":")), max_tokens, "enrich_daily")


def parse(rq: LLMRequest, data) -> dict:
    """Odpowiedź modelu -> {k: surowy element}. Błąd kształtu = wyjątek (ponowienie zapytania w run_json)."""
    if not isinstance(data, dict) or not isinstance(data.get("d"), list):
        raise ValueError('oczekiwano {"d": [...]}')
    out: dict = {}
    for e in data["d"]:
        if isinstance(e, dict) and isinstance(e.get("k"), int) and e["k"] not in out:
            out[e["k"]] = e
    if not out and data["d"]:
        raise ValueError("żaden element nie ma poprawnego pola k")
    return out


def make_split(cfg: LLMConfig):
    """Odpowiedź ucięta na max_tokens -> dwa mniejsze żądania (połowy listy). Wyniki części scala `run_json` (dict k -> element)."""

    def split(rq: LLMRequest):
        try:
            payload = json.loads(rq.user)
        except ValueError:
            return None
        items = payload.get("items") or []
        if len(items) < 2:
            return None
        h = len(items) // 2
        return [(_request(f"{rq.custom_id}{tag}", {**payload, "items": part}, cfg), None)
                for tag, part in (("a", items[:h]), ("b", items[h:]))]

    return split


# --- 3. walidacja i budowa elementów ----------------------------------------------------------------------------------------
def _norm_words(text: str) -> list[str]:
    return re.findall(r"[a-z']+", text.lower().replace("’", "'"))


def _ngrams(words: list[str], n: int) -> set[tuple]:
    return {tuple(words[i : i + n]) for i in range(len(words) - n + 1)}


class BookGuard:
    """Kontrola „zdanie nie jest z książki”: dokładna kopia albo wspólny ciąg ≥ 6 wyrazów ze zdaniem batcha; nazwy własne batcha."""

    GRAM = 6

    def __init__(self, sents: list) -> None:
        self.full: set[tuple] = set()
        self.grams: set[tuple] = set()
        self.names: set[str] = set()
        for s in sents:
            w = _norm_words(s.text.replace("_", ""))
            self.full.add(tuple(w))
            self.grams |= _ngrams(w, self.GRAM)
            for t in s.tokens:
                if t.pn:
                    c = re.sub(r"[^A-Za-z]", "", re.sub(r"'s$", "", t.t.replace("_", ""))).lower()
                    if c:
                        self.names.add(c)

    def issue(self, en: str, words: list[str]) -> str | None:
        w = _norm_words(en)
        if tuple(w) in self.full or (len(w) >= self.GRAM and _ngrams(w, self.GRAM) & self.grams):
            return "kopia zdania z książki"
        if any(x.lower() in self.names for x in words):
            return "nazwa własna z książki"
        return None


def _strip(chunk: str) -> str:
    return chunk.strip(_EDGE)


def _func_flags(en: str, chunks: list[str], nlp) -> tuple[list[int], list | None]:
    """Flagi funkcyjne chunków (1 = funkcyjny). spaCy (labels.is_func, jak annotate.py) albo lista awaryjna. Zwraca też spaCy-tokeny
    rdzeni chunków (do kontroli lematu) albo None."""
    if nlp is None:
        return [1 if c.lower() in FALLBACK_FUNC else 0 for c in chunks], None
    doc = nlp(en)
    starts, pos = [], 0
    for c in chunks:
        pos = en.index(c, pos)
        starts.append((pos, pos + len(c)))
        pos += len(c)
    flags, cores = [], []
    for a, b in starts:
        core = next((t for t in doc if t.idx >= a - 0 and t.idx < b and any(ch.isalnum() for ch in t.text)), None)
        if core is None:
            flags.append(1 if en[a:b].lower() in FALLBACK_FUNC else 0)
            cores.append(None)
            continue
        ptype = (core.morph.get("PronType") or [None])[0]
        flags.append(1 if is_func(core.pos_, ptype, core.dep_) else 0)
        cores.append(core)
    return flags, cores


def _bad_option(o: str, answer: str) -> bool:
    ol, al = o.lower(), answer.lower()
    if ol == al or not _WORD.match(o) or "'" in o or "-" in o:
        return True
    if min(len(ol), len(al)) >= 3 and (ol.startswith(al) or al.startswith(ol)):  # ta sama rodzina form (meet/meets/meeting)
        return True
    return ol in BANNED_WORDS


def _check_one(e: dict, picked: tuple[str, str, str], item_no: int, ids: tuple[int, int], guard: BookGuard, nlp,
               seen_en: set[str]) -> tuple[dict | None, str | None]:
    """(element kontraktu, None) albo (None, powód odrzucenia)."""
    lem, upos, gl = picked
    en, pl, form, xs, s = e.get("en"), e.get("pl"), e.get("f"), e.get("x"), e.get("s")
    if not all(isinstance(v, str) and v.strip() for v in (en, pl, form)):
        return None, "brak pola en/pl/f"
    en = " ".join(en.replace("’", "'").replace("“", '"').replace("”", '"').split())
    pl = " ".join(pl.split())
    form = form.strip().replace("’", "'")
    if en.lower() in seen_en:
        return None, "powtórzone zdanie"
    chunks = en.split(" ")
    words = [_strip(c) for c in chunks]
    if not MIN_WORDS <= len(words) <= MAX_WORDS:
        return None, f"liczba wyrazów poza {MIN_WORDS}–{MAX_WORDS}"
    if not re.search(r"[.!?]$", chunks[-1]):
        return None, "zdanie bez kropki/?/! na końcu"
    for j, (c, w) in enumerate(zip(chunks, words)):
        if not _WORD.match(w):
            return None, "wyraz z cyfrą, znakiem specjalnym lub pusty"
        if c != w and not (j == len(chunks) - 1 and c in (w + ".", w + "?", w + "!")):
            return None, "interpunkcja wewnątrz zdania (poza kropką na końcu)"
    for w in words[1:]:
        if w[0].isupper() and w != "I" and not w.startswith("I'"):
            return None, "wielka litera w środku (nazwa własna?)"
    low = [w.lower() for w in words]
    if any(w in BANNED_WORDS for w in low):
        return None, "słowo niedozwolone (przemoc/używki/dorosłe)"
    why = guard.issue(en, words)
    if why:
        return None, why
    if pl.lower() == en.lower() or len(pl) > 220:
        return None, "złe tłumaczenie pl"
    # słowo docelowe
    idx = [i for i, w in enumerate(low) if w == form.lower()]
    if not idx:
        return None, "forma docelowa nie występuje w zdaniu"
    i = idx[0]
    if i == 0 or i == len(words) - 1:
        return None, "słowo docelowe pierwsze lub ostatnie"
    if chunks[i] != words[i]:
        return None, "interpunkcja przy słowie docelowym"
    flags, cores = _func_flags(en, chunks, nlp)
    if flags[i]:
        return None, "słowo docelowe jest funkcyjne"
    if cores is not None:
        c = cores[i]
        if c is not None and low[i] != lem and c.lemma_.lower() != lem:
            return None, f"forma {low[i]!r} nie pochodzi od lematu {lem!r}"
    elif low[i] != lem and not (low[i][:3] == lem[:3] or lem[:3] == low[i][:3]):
        return None, "forma niepodobna do lematu"
    # opcje luki
    if not isinstance(xs, list) or len(xs) != 3 or not all(isinstance(x, str) for x in xs):
        return None, "dystraktory: potrzebne dokładnie 3 napisy"
    xs = [x.strip() for x in xs]
    answer = words[i]
    if any(_bad_option(x, answer) for x in xs) or len({x.lower() for x in xs}) != 3:
        return None, "dystraktory: powtórzone, nieproste albo ta sama rodzina form"
    opts = xs + [answer]
    random.Random(f"daily-{ids[0]}-{ids[1]}-{item_no}").shuffle(opts)
    # podstawienie (opcjonalne: zła wartość => sub=None, element zostaje)
    sub = None
    if isinstance(s, list) and len(s) == 5 and all(isinstance(v, str) and v.strip() for v in s):
        sw, why_pl, field_pl, gl_o, gl_s = (v.strip() for v in s)
        if (_WORD.match(sw) and "'" not in sw and "-" not in sw and sw.lower() != answer.lower() and sw.lower() not in BANNED_SUB
                and sw.lower() not in BANNED_WORDS and not (min(len(sw), len(answer)) >= 3 and sw.lower().startswith(answer.lower()))):
            sub = {"orig": answer, "sub": sw, "why": why_pl, "field": field_pl, "gl_orig": gl_o, "gl_sub": gl_s}
    toks = [[w, flags[j]] for j, w in enumerate(words)]
    # glosy wszystkich wyrazów (opcjonalne): ta sama liczba co wyrazów zdania; zła lista = brak glos, element zostaje
    wl = e.get("w")
    gls = None
    if isinstance(wl, list) and len(wl) == len(words) and all(isinstance(g, str) and g.strip() and len(g.strip()) <= 60 for g in wl):
        gls = [" ".join(g.split()) for g in wl]
    item = {
        "id": f"d{ids[0]}-b{ids[1]:03d}-{item_no:02d}",
        "en": en,
        "pl": pl,
        "toks": toks,
        **({"gls": gls} if gls else {}),
        "target": {"i": i, "form": answer, "lemma": lem, "pos": LEMMA_POS[upos], "gl": gl},
        "gap": {"pre": " ".join(chunks[:i]), "answer": answer, "post": " ".join(chunks[i + 1 :]), "gloss": gl, "opts": opts},
        "sub": sub,
    }
    return item, None


def build_items(raw: dict, picked: list[tuple[str, str, str]], book_num: int, batch_no: int, sents: list, nlp=None) -> DailyResult:
    """Waliduje odpowiedź modelu (`raw` = {k: element}) i buduje elementy `games.daily`. Odrzucone -> ostrzeżenie + licznik."""
    res = DailyResult(requested=len(picked))
    guard = BookGuard(sents)
    seen_en: set[str] = set()

    def reject(k: int, lem: str, why: str) -> None:
        res.rejected[why] = res.rejected.get(why, 0) + 1
        res.warnings.append(f"daily batch {batch_no}: odrzucono zdanie dla „{lem}” (k={k}): {why}")

    for k in range(1, len(picked) + 1):
        lem = picked[k - 1][0]
        e = raw.get(k)
        if e is None:
            reject(k, lem, "model nie zwrócił elementu")
            continue
        item, why = _check_one(e, picked[k - 1], k, (book_num, batch_no), guard, nlp, seen_en)
        if item is None:
            reject(k, lem, why or "?")
            continue
        seen_en.add(item["en"].lower())
        res.items.append(item)
    if len(res.items) < len(picked):
        res.warnings.append(f"daily batch {batch_no}: {len(res.items)} z {len(picked)} zdań (reszta odrzucona)")
    return res


def run_daily(jobs: list, lexicon, llm, cfg: LLMConfig, cache, nlp, book_num: int, batch_no: int, game_candidates: int) -> DailyResult:
    """Całe zadanie „daily” dla jednego batcha. Błąd odpowiedzi modelu (EnrichError po ponowieniu) = ostrzeżenie i brak `daily`
    (batch przechodzi, aplikacja wraca do zdań z książki); zatrzymania budżetu/limitu czasu (StopWithPartial) lecą dalej."""
    from .enrich import EnrichError, run_json

    sents = [s for job in jobs for s in job.sents]
    picked = select_lemmas(sents, lexicon, want_count(game_candidates))
    res = DailyResult(requested=len(picked))
    if not picked:
        res.warnings.append(f"daily batch {batch_no}: brak lematów z glosami do zdań")
        return res
    rq = build_request(picked, batch_no, cfg)
    try:
        raw = run_json(llm, [rq], parse, cache=cache, split=make_split(cfg))[rq.custom_id]
    except EnrichError as e:
        res.warnings.append(f"daily batch {batch_no}: model nie zwrócił poprawnej odpowiedzi — batch bez games.daily ({str(e)[:200]})")
        res.rejected["błąd odpowiedzi modelu"] = len(picked)
        return res
    out = build_items(raw, picked, book_num, batch_no, sents, nlp)
    return out
