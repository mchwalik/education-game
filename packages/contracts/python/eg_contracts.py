"""Kontrakty Education game po stronie Pythona (pipeline).

Wczytuje schematy JSON Schema 2020-12 z `../schemas/*.schema.json` (generowane z TypeScript — NIE
edytuj ich ręcznie) i udostępnia:

  * `validate(name, data)`          — lista błędów schematu (pusta = OK),
  * `check_chapter_integrity(pkg)`  — spójność paczki rozdziału (te same kody co w TS),
  * `check_manifest_integrity(m)`   — spójność manifestu książki,
  * `check_chapter_against_manifest(m, pkg)` — kontrola krzyżowa rozdział ↔ manifest,
  * `check_audio_timings(meta)`     — spójność znaczników czasu słów,
  * `validate_chapter_package(pkg)` / `validate_book_manifest(m)` — schemat + spójność; to wołaj przed uploadem,
  * `apply_patch(doc, ops)`         — mały JSON Patch (do fixtures).

Użycie jako skrypt (test krzyżowy z TypeScriptem):

    python3 -I python/eg_contracts.py check-fixtures

Zależność: `jsonschema` (pip install jsonschema), Python >= 3.10.
"""

from __future__ import annotations

import copy
import json
import re
import sys
import unicodedata
from functools import lru_cache
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

PKG_DIR = Path(__file__).resolve().parent.parent
SCHEMA_DIR = PKG_DIR / "schemas"
FIXTURE_DIR = PKG_DIR / "fixtures"

SUPPORTED_MAJOR = 1  # audio-meta
BOOK_SUPPORTED_MAJOR = 2  # book-manifest, chapter-package


@lru_cache(maxsize=None)
def load_schema(name: str) -> dict[str, Any]:
    with open(SCHEMA_DIR / f"{name}.schema.json", encoding="utf-8") as fh:
        return json.load(fh)


@lru_cache(maxsize=None)
def _validator(name: str) -> Draft202012Validator:
    schema = load_schema(name)
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


def validate(name: str, data: Any) -> list[str]:
    """Zwraca listę czytelnych błędów schematu (pusta = poprawne)."""
    errors = []
    for err in sorted(_validator(name).iter_errors(data), key=lambda e: list(map(str, e.path))):
        path = "/" + "/".join(str(p) for p in err.path)
        errors.append(f"{path}: {err.message[:200]}")
    return errors


# --------------------------------------------------------------------------------------------
# Teksty (odpowiedniki src/text.ts i src/ids.ts)
# --------------------------------------------------------------------------------------------

_SENTENCE_ID = re.compile(r"^g([0-9]+):c([0-9]+):s([0-9]+)$")


def sentence_text(tokens: list[dict[str, Any]]) -> str:
    """Tekst zdania jak w lekturze: `--` bez spacji, inaczej spacja; markery kursywy zostają."""
    out = []
    for i, t in enumerate(tokens):
        out.append("" if i == 0 else ("--" if t["sep"] == "--" else " "))
        out.append(t["t"])
    return "".join(out)


def plain_text(text: str) -> str:
    return text.replace("_", "")


_SPLIT = re.compile(r"^([^A-Za-z0-9_]*)(.*?)([^A-Za-z0-9_']*)$", re.S)


def core_of(token_text: str) -> str:
    m = _SPLIT.match(token_text)
    core = (m.group(2) if m else "") or token_text
    return core.replace("_", "").lower()


def normalize_lemma(lemma: str) -> str:
    s = unicodedata.normalize("NFC", lemma).lower()
    s = re.sub("[‘’ʼ]", "'", s)
    return re.sub(r"\s+", " ", s).strip()


def parse_sentence_id(sid: str) -> tuple[int, int, int] | None:
    m = _SENTENCE_ID.match(sid)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else None


# --------------------------------------------------------------------------------------------
# Spójność paczki książki (te same kody co src/integrity.ts)
# --------------------------------------------------------------------------------------------

Issue = dict[str, str]


def check_manifest_integrity(m: dict[str, Any]) -> list[Issue]:
    """Spójność manifestu: źródło ↔ book_id, numeracja rozdziałów, status ↔ package/sentence_count."""
    issues: list[Issue] = []
    book = m["book"]
    if book["book_id"] != f"gutenberg:{book['source']['id']}":
        issues.append({"code": "book_id_source", "path": "/book/book_id", "message": "book_id nie zgadza się z source.id"})
    prev = None
    for i, c in enumerate(m["chapters"]):
        if prev is not None and c["n"] <= prev:
            issues.append({"code": "chapter_numbering", "path": f"/chapters/{i}/n", "message": "numery rozdziałów muszą ściśle rosnąć"})
        prev = c["n"]
        ready = c["status"] == "ready"
        if ready != (c["package"] is not None) or ready != (c["sentence_count"] is not None):
            issues.append(
                {
                    "code": "manifest_chapter_state",
                    "path": f"/chapters/{i}",
                    "message": "`ready` wymaga `package` i `sentence_count`" if ready else "`pending` wymaga `package` = null i `sentence_count` = null",
                }
            )
    return issues


def check_chapter_against_manifest(m: dict[str, Any], pkg: dict[str, Any]) -> list[Issue]:
    """Kontrola krzyżowa (kod `chapter_manifest_mismatch`): paczka rozdziału pasuje do manifestu."""
    issues: list[Issue] = []

    def add(path: str, message: str) -> None:
        issues.append({"code": "chapter_manifest_mismatch", "path": path, "message": message})

    if pkg["book_id"] != m["book"]["book_id"]:
        add("/book_id", "book_id paczki ≠ book_id manifestu")
    if pkg["text_hash"] != m["book"]["text_hash"]:
        add("/text_hash", "text_hash paczki ≠ book.text_hash manifestu (inna edycja tekstu)")
    c = next((x for x in m["chapters"] if x["n"] == pkg["chapter"]["n"]), None)
    if c is None:
        add("/chapter/n", f"rozdziału {pkg['chapter']['n']} nie ma w manifeście")
    else:
        if c["title"] != pkg["chapter"]["title"]:
            add("/chapter/title", "tytuł rozdziału ≠ tytuł w manifeście")
        if c["sentence_count"] is not None and c["sentence_count"] != pkg["chapter"]["sentence_count"]:
            add("/chapter/sentence_count", "sentence_count ≠ wartość w manifeście")
    return issues


def check_chapter_integrity(pkg: dict[str, Any]) -> list[Issue]:
    """Spójność paczki jednego rozdziału (te same kody co `checkChapterIntegrity` w TS)."""
    issues: list[Issue] = []

    def add(code: str, path: str, message: str) -> None:
        issues.append({"code": code, "path": path, "message": message})

    sentences = pkg["sentences"]
    phrases = pkg["phrases"]
    games = pkg["games"]
    chapter = pkg["chapter"]
    gutenberg_id = int(pkg["book_id"].split(":", 1)[1])

    by_id: dict[str, dict[str, Any]] = {}
    last_sentence_no = last_para = 0
    for i, s in enumerate(sentences):
        p = f"/sentences/{i}"
        if s["sentence_id"] in by_id:
            add("sentence_id_duplicate", f"{p}/sentence_id", s["sentence_id"])
        by_id[s["sentence_id"]] = s
        parsed = parse_sentence_id(s["sentence_id"])
        if not parsed or parsed[0] != gutenberg_id or parsed[1] != s["chapter"]:
            add("sentence_id_mismatch", f"{p}/sentence_id", "numer lektury/rozdziału w id ≠ book_id/chapter")
        if s["chapter"] != chapter["n"]:
            add("chapter_mismatch", f"{p}/chapter", f"zdanie z rozdziału {s['chapter']} w paczce rozdziału {chapter['n']}")
        if parsed:
            if parsed[2] <= last_sentence_no:
                add("sentence_order", f"{p}/sentence_id", "numery zdań muszą rosnąć")
            last_sentence_no = parsed[2]
        if s["para"] < last_para:
            add("para_order", f"{p}/para", "numer akapitu nie może maleć w obrębie rozdziału")
        last_para = s["para"]

        if sentence_text(s["tokens"]) != s["text"]:
            add("text_mismatch", f"{p}/text", "text ≠ złożone tokeny (t + sep)")

        toks = s["tokens"]
        for ti, t in enumerate(toks):
            tp = f"{p}/tokens/{ti}"
            ph_idx = t.get("ph")
            if ph_idx is not None:
                ph = phrases[ph_idx] if 0 <= ph_idx < len(phrases) else None
                covered = ph is not None and any(
                    o["sentence_id"] == s["sentence_id"] and o["a"] <= ti <= o["b"] for o in ph["occurrences"]
                )
                if not ph or not covered:
                    add("phrase_index", f"{tp}/ph", "ph wskazuje frazę bez wystąpienia obejmującego ten token")
            prt = t.get("prt")
            if prt:
                a, b = prt["a"], prt["b"]
                ok = a < b < len(toks) and toks[a].get("prt") == prt and toks[b].get("prt") == prt and ti in (a, b)
                if not ok:
                    add("prt_invalid", f"{tp}/prt", "prt: a<b<len, tokeny a i b muszą nieść identyczne prt")

    if len(sentences) != chapter["sentence_count"]:
        add(
            "chapter_count_mismatch",
            "/chapter/sentence_count",
            f"sentence_count={chapter['sentence_count']}, a w sentences[] jest {len(sentences)}",
        )

    for pi, ph in enumerate(phrases):
        for oi, o in enumerate(ph["occurrences"]):
            op = f"/phrases/{pi}/occurrences/{oi}"
            s = by_id.get(o["sentence_id"])
            if s is None or o["a"] > o["b"] or o["b"] >= len(s["tokens"]):
                add("phrase_occurrence", op, "nieznane zdanie albo zły zakres a..b")
                continue
            for ti in range(o["a"], o["b"] + 1):
                if s["tokens"][ti].get("ph") != pi:
                    add("phrase_occurrence", op, f"token {ti} nie ma ph={pi}")
                    break

    for key in pkg["lexicon"]:
        if normalize_lemma(key) != key:
            add("lexicon_key", f"/lexicon/{key}", "klucz leksykonu musi być znormalizowanym lematem")

    def token_of(sid: str, idx: int, path: str):
        s = by_id.get(sid)
        if s is None:
            add("game_sentence_unknown", path, f"zdanie {sid} nie istnieje w paczce")
            return None
        if idx >= len(s["tokens"]):
            add("game_token_mismatch", path, f"token_index {idx} poza zdaniem")
            return None
        return s, s["tokens"][idx]

    for i, g in enumerate(games.get("gap", [])):
        p = f"/games/gap/{i}"
        hit = token_of(g["sentence_id"], g["token_index"], p)
        if hit:
            plain = plain_text(hit[0]["text"])
            pre, post, ans = g["pre"], g["post"], g["answer"]
            mid = plain[len(pre) : len(plain) - len(post)]
            if not plain.startswith(pre) or not plain.endswith(post) or mid.lower() != ans.lower():
                add("game_token_mismatch", p, "pre + answer + post ≠ tekst zdania")
            if core_of(hit[1]["t"]) != ans.lower():
                add("game_token_mismatch", f"{p}/token_index", "token_index nie wskazuje słowa z luki")
        words = [o["w"].lower() for o in g["opts"]]
        if words.count(g["answer"].lower()) != 1 or len(set(words)) != len(words):
            add("gap_options", f"{p}/opts", "odpowiedź musi wystąpić dokładnie raz, opcje nie mogą się powtarzać")

    for i, g in enumerate(games.get("scramble", [])):
        if g["sentence_id"] not in by_id:
            add("game_sentence_unknown", f"/games/scramble/{i}", f"zdanie {g['sentence_id']} nie istnieje")

    for i, g in enumerate(games.get("definition", [])):
        p = f"/games/definition/{i}"
        if g["sentence_id"] not in by_id:
            add("game_sentence_unknown", p, f"zdanie {g['sentence_id']} nie istnieje")
        if g["leak"] is not None and g["validated"]:
            add("definition_flag", p, "zadanie z wyciekiem (leak) nie może mieć validated=true")
        ws = [d["w"].lower() for d in g["dist"]]
        if len(set(ws)) != len(ws) or g["lemma"].lower() in ws:
            add("definition_dist", f"{p}/dist", "dystraktory muszą być różne i różne od lematu")

    for i, g in enumerate(games.get("substitution", [])):
        p = f"/games/substitution/{i}"
        hit = token_of(g["sentence_id"], g["token_index"], p)
        if hit and core_of(hit[1]["t"]) != g["orig"].lower():
            add("game_token_mismatch", f"{p}/token_index", "token_index nie wskazuje słowa orig")
        if g["sub"].lower() == g["orig"].lower():
            add("game_token_mismatch", f"{p}/sub", "sub musi różnić się od orig")
        if g["bad"] and g["validated"]:
            add("substitution_flag", p, "bad=true wymaga validated=false")

    return issues


TIMING_EPSILON_SEC = 0.005


def check_audio_timings(meta: dict[str, Any]) -> list[Issue]:
    """Znaczniki czasu słów (sekundy); ta sama tolerancja co `TIMING_EPSILON_SEC` w src/tts.ts."""
    issues: list[Issue] = []
    prev_end = 0.0
    for i, w in enumerate(meta["words"]):
        if (
            w["end"] < w["start"]
            or w["start"] < prev_end - TIMING_EPSILON_SEC
            or w["end"] > meta["duration_sec"] + TIMING_EPSILON_SEC
        ):
            issues.append(
                {
                    "code": "timing_order",
                    "path": f"/words/{i}",
                    "message": "znaczniki muszą być rosnące, nienakładające się i mieścić się w duration_sec",
                }
            )
        prev_end = max(prev_end, w["end"])
    return issues


def schema_version_ok(version: str, major: int = SUPPORTED_MAJOR) -> bool:
    """Czytelnik obsługuje wersję o tym samym MAJOR (nowszy MINOR: ignoruj nieznane pola)."""
    m = re.match(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$", version or "")
    return bool(m) and int(m.group(1)) == major


def validate_chapter_package(pkg: Any) -> tuple[list[str], list[Issue]]:
    """Schemat + spójność paczki rozdziału. Zwraca (błędy_schematu, problemy_spójności); oba puste = można uploadować."""
    errors = validate("chapter-package", pkg)
    if errors:
        return errors, []
    return [], check_chapter_integrity(pkg)


def validate_book_manifest(m: Any) -> tuple[list[str], list[Issue]]:
    """Schemat + spójność manifestu."""
    errors = validate("book-manifest", m)
    if errors:
        return errors, []
    return [], check_manifest_integrity(m)


# --------------------------------------------------------------------------------------------
# Batche na żądanie (kontrakt KONTRAKT-BATCHE.md, 03.12.2026): pola batchy w manifeście i plik batches/NNN.json.
# Schemat book-manifest zna je jako pola opcjonalne (B5), więc manifest batchy = pełny schemat + spójność bazowa
# + poniższe reguły spójności batchy; plik batcha = koperta + KAŻDY fragment rozdziału walidowany jak paczka rozdziału
# (`sentence_count` fragmentu = liczba jego zdań; brak kontroli krzyżowej z `chapters[].sentence_count` manifestu).
# --------------------------------------------------------------------------------------------
BATCH_MANIFEST_FIELDS = ("batching", "batches", "batches_total", "batches_ready", "progress_pct")
BATCH_STATUSES = ("pending", "processing", "ready")


def _sid_key(sid: Any) -> tuple[int, int] | None:
    p = parse_sentence_id(sid) if isinstance(sid, str) else None
    return (p[1], p[2]) if p else None


BATCH_CORE_FIELDS = frozenset({"n", "first_sid", "last_sid", "sentences", "chapters", "status"})
# audio Kokoro (KONTRAKT-AUDIO 04.12.2026): status nagrania batcha + rozmiar pliku; pola opcjonalne
BATCH_AUDIO_FIELDS = frozenset({"audio", "audio_bytes"})
BATCH_AUDIO_STATUSES = ("pending", "processing", "ready", "failed")


def check_batch_manifest(m: dict[str, Any]) -> list[Issue]:
    """Reguły pól batchy: numeracja 1..N, rosnące i rozłączne zakresy zdań, statusy, liczniki i progress_pct."""
    issues: list[Issue] = []

    def add(path: str, message: str) -> None:
        issues.append({"code": "batch_manifest", "path": path, "message": message})

    bt = m.get("batching")
    if not isinstance(bt, dict) or not all(isinstance(bt.get(k), int) and bt[k] > 0 for k in ("target_sentences", "first_sentences")):
        add("/batching", "wymagane {target_sentences:int>0, first_sentences:int>0}")
    bs = m.get("batches")
    if not isinstance(bs, list) or not bs:
        add("/batches", "wymagana niepusta lista batchy")
        return issues
    prev_end: tuple[int, int] | None = None
    chapter_ns = {c["n"] for c in m.get("chapters", []) if isinstance(c, dict)}
    for i, b in enumerate(bs):
        p = f"/batches/{i}"
        if not isinstance(b, dict) or not BATCH_CORE_FIELDS <= set(b) or not set(b) <= BATCH_CORE_FIELDS | BATCH_AUDIO_FIELDS:
            add(p, "pola batcha: n, first_sid, last_sid, sentences, chapters, status (+ opcjonalnie audio, audio_bytes)")
            continue
        if "audio" in b and b["audio"] not in BATCH_AUDIO_STATUSES:
            add(f"{p}/audio", f"audio ∈ {BATCH_AUDIO_STATUSES}")
        if "audio_bytes" in b and (not isinstance(b["audio_bytes"], int) or isinstance(b["audio_bytes"], bool) or b["audio_bytes"] < 0):
            add(f"{p}/audio_bytes", "liczba bajtów ≥ 0")
        if b["n"] != i + 1:
            add(f"{p}/n", f"oczekiwano {i + 1}")
        a, z = _sid_key(b["first_sid"]), _sid_key(b["last_sid"])
        if a is None or z is None or z < a:
            add(p, "first_sid/last_sid: niepoprawne albo last < first")
        elif prev_end is not None and a <= prev_end:
            add(f"{p}/first_sid", "zakresy batchy muszą rosnąć i być rozłączne")
        else:
            prev_end = z
        if not isinstance(b["sentences"], int) or b["sentences"] < 1:
            add(f"{p}/sentences", "liczba zdań ≥ 1")
        chs = b["chapters"]
        if not isinstance(chs, list) or not chs or chs != sorted(set(chs)) or (chapter_ns and not set(chs) <= chapter_ns):
            add(f"{p}/chapters", "rosnąca lista numerów istniejących rozdziałów")
        elif a is not None and z is not None and (chs[0] != a[0] or chs[-1] != z[0]):
            add(f"{p}/chapters", "pierwszy/ostatni rozdział ≠ rozdział first_sid/last_sid")
        if b["status"] not in BATCH_STATUSES:
            add(f"{p}/status", f"status ∈ {BATCH_STATUSES}")
    ok = [b for b in bs if isinstance(b, dict) and isinstance(b.get("sentences"), int)]
    total = sum(b["sentences"] for b in ok)
    ready = [b for b in ok if b.get("status") == "ready"]
    if m.get("batches_total") != len(bs):
        add("/batches_total", f"oczekiwano {len(bs)}")
    if m.get("batches_ready") != len(ready):
        add("/batches_ready", f"oczekiwano {len(ready)}")
    exp = round(sum(b["sentences"] for b in ready) * 100.0 / total, 1) if total else 0.0
    if not isinstance(m.get("progress_pct"), (int, float)) or abs(m["progress_pct"] - exp) > 1e-9:
        add("/progress_pct", f"oczekiwano {exp}")
    return issues


def validate_batch_manifest(m: Any) -> tuple[list[str], list[Issue]]:
    """Manifest z polami batchy: pełny schemat (pola batchy opcjonalne) + spójność bazowa + reguły batchy."""
    if not isinstance(m, dict):
        return ["<root>: manifest musi być obiektem"], []
    errors, issues = validate_book_manifest(m)
    if errors:
        return errors, []
    return [], issues + check_batch_manifest(m)


def validate_batch_file(doc: Any, manifest: dict[str, Any] | None = None) -> tuple[list[str], list[Issue]]:
    """Plik batches/NNN.json: koperta + każdy fragment jak paczka rozdziału; z manifestem — zgodność z wpisem batcha."""
    errors: list[str] = []
    issues: list[Issue] = []

    def add(path: str, message: str) -> None:
        issues.append({"code": "batch_file", "path": path, "message": message})

    if not isinstance(doc, dict) or set(doc) != {"schema_version", "book_id", "text_hash", "batch", "chapters"}:
        return ["<root>: pola: dokładnie schema_version, book_id, text_hash, batch, chapters"], []
    if not isinstance(doc["batch"], int) or doc["batch"] < 1:
        errors.append("/batch: liczba całkowita ≥ 1")
    if not isinstance(doc["chapters"], list) or not doc["chapters"]:
        return errors + ["/chapters: niepusta lista fragmentów rozdziałów"], issues
    sids: list[str] = []
    last_ch = 0
    for i, frag in enumerate(doc["chapters"]):
        fe, fi = validate_chapter_package(frag)
        errors += [f"/chapters/{i}: {e}" for e in fe]
        issues += [{**x, "path": f"/chapters/{i}{x['path']}"} for x in fi]
        if fe:
            continue
        for k in ("schema_version", "book_id", "text_hash"):
            if frag[k] != doc[k]:
                add(f"/chapters/{i}/{k}", f"{k} fragmentu ≠ {k} pliku batcha")
        if frag["chapter"]["n"] <= last_ch:
            add(f"/chapters/{i}/chapter/n", "fragmenty rozdziałów muszą iść rosnąco, każdy rozdział raz")
        last_ch = frag["chapter"]["n"]
        sids += [s["sentence_id"] for s in frag["sentences"]]
    if manifest is not None and not errors:
        if manifest.get("book", {}).get("book_id") != doc["book_id"] or manifest.get("book", {}).get("text_hash") != doc["text_hash"]:
            add("/text_hash", "book_id/text_hash ≠ manifest")
        entry = next((b for b in manifest.get("batches") or [] if b.get("n") == doc["batch"]), None)
        if entry is None:
            add("/batch", "brak batcha w manifeście")
        else:
            if not sids or sids[0] != entry["first_sid"] or sids[-1] != entry["last_sid"] or len(sids) != entry["sentences"]:
                add("/chapters", f"zdania ≠ wpis manifestu ({entry['first_sid']}..{entry['last_sid']}, {entry['sentences']})")
            if [f["chapter"]["n"] for f in doc["chapters"]] != entry["chapters"]:
                add("/chapters", "rozdziały fragmentów ≠ batches[].chapters w manifeście")
    return errors, issues


def validate_batch_partial(doc: Any, manifest: dict[str, Any] | None = None) -> tuple[list[str], list[Issue]]:
    """Plik częściowy batches/NNN.partial.json (szybkie okno tekstu od miejsca czytelnika, od 04.12.2026): koperta pliku batcha
    + pole `partial` {from_sid, last_sid, sentences}; fragmenty jak w pliku batcha, ale tylko zdania okna (ciągły zakres
    wewnątrz batcha, od `from_sid`). Bez pola `partial` dokument jest zwykłym plikiem batcha z podzbiorem zdań."""
    if not isinstance(doc, dict) or set(doc) != {"schema_version", "book_id", "text_hash", "batch", "partial", "chapters"}:
        return ["<root>: pola: dokładnie schema_version, book_id, text_hash, batch, partial, chapters"], []
    p = doc["partial"]
    errors: list[str] = []
    # en_only (od 04.12.2026, audio-from-en): opcjonalnie `true` = sam angielski zaraz po segmentacji (pl = "", bez fraz
    # i gier) — dla szybkiego startu audio; ten sam plik nadpisuje potem okno z tłumaczeniem (bez en_only)
    keys = {"from_sid", "last_sid", "sentences"}
    if not isinstance(p, dict) or not (set(p) == keys or (set(p) == keys | {"en_only"} and p.get("en_only") is True)) \
            or not isinstance(p.get("sentences"), int) \
            or p["sentences"] < 1 or not all(isinstance(p.get(k), str) for k in ("from_sid", "last_sid")):
        return ["/partial: dokładnie {from_sid: str, last_sid: str, sentences: int ≥ 1[, en_only: true]}"], []
    body = {k: v for k, v in doc.items() if k != "partial"}
    errors, issues = validate_batch_file(body, None)
    if errors:
        return errors, issues
    sids = [s["sentence_id"] for f in doc["chapters"] for s in f["sentences"]]
    if not sids or sids[0] != p["from_sid"] or sids[-1] != p["last_sid"] or len(sids) != p["sentences"]:
        issues.append({"code": "batch_partial", "path": "/partial", "message": "from_sid/last_sid/sentences ≠ zdania pliku"})
    if p.get("en_only") and any(s.get("pl") != "" for f in doc["chapters"] for s in f["sentences"]):
        issues.append({"code": "batch_partial", "path": "/partial/en_only", "message": "en_only: zdania z tłumaczeniem (pl ≠ \"\")"})
    if manifest is not None:
        if manifest.get("book", {}).get("book_id") != doc["book_id"] or manifest.get("book", {}).get("text_hash") != doc["text_hash"]:
            issues.append({"code": "batch_partial", "path": "/text_hash", "message": "book_id/text_hash ≠ manifest"})
        entry = next((b for b in manifest.get("batches") or [] if b.get("n") == doc["batch"]), None)
        if entry is None:
            issues.append({"code": "batch_partial", "path": "/batch", "message": "brak batcha w manifeście"})
        elif not set(f["chapter"]["n"] for f in doc["chapters"]) <= set(entry["chapters"]):
            issues.append({"code": "batch_partial", "path": "/chapters", "message": "rozdziały okna spoza batches[].chapters"})
        elif sids and not (_sid_key(entry["first_sid"]) <= _sid_key(sids[0]) and _sid_key(sids[-1]) <= _sid_key(entry["last_sid"])):
            issues.append({"code": "batch_partial", "path": "/chapters", "message": f"zdania okna poza zakresem batcha ({entry['first_sid']}..{entry['last_sid']})"})
    return errors, issues


def _sid_key(sid: str) -> tuple[int, int]:
    """g45:c03:s0120 -> (3, 120) — porządek zdań w książce."""
    try:
        _g, c, s = sid.split(":")
        return int(c[1:]), int(s[1:])
    except (ValueError, AttributeError):
        return (-1, -1)


# --------------------------------------------------------------------------------------------
# JSON Patch (podzbiór: add / replace / remove) i test fixtures
# --------------------------------------------------------------------------------------------


def apply_patch(base: Any, ops: list[dict[str, Any]]) -> Any:
    doc = copy.deepcopy(base)
    for op in ops:
        parts = [p.replace("~1", "/").replace("~0", "~") for p in op["path"].split("/")[1:]]
        last = parts.pop()
        node = doc
        for p in parts:
            node = node[int(p)] if isinstance(node, list) else node[p]
        if isinstance(node, list):
            idx = len(node) if last == "-" else int(last)
            if op["op"] == "add":
                node.insert(idx, op["value"])
            elif op["op"] == "replace":
                node[idx] = op["value"]
            else:
                del node[idx]
        elif op["op"] == "remove":
            del node[last]
        elif op["op"] == "replace" and last not in node:
            raise KeyError(op["path"])
        else:
            node[last] = op["value"]
    return doc


def _integrity_for(schema: str, data: Any) -> list[Issue] | None:
    if schema == "chapter-package":
        return check_chapter_integrity(data)
    if schema == "book-manifest":
        return check_manifest_integrity(data)
    if schema == "audio-meta":
        return check_audio_timings(data)
    return None


def check_fixtures() -> int:
    """Waliduje WSZYSTKIE fixtures z manifestu zgodnie z oczekiwaniami. Zwraca liczbę niezgodności."""
    with open(FIXTURE_DIR / "manifest.json", encoding="utf-8") as fh:
        manifest = json.load(fh)
    problems = 0

    def load(rel: str) -> Any:
        with open(FIXTURE_DIR / rel, encoding="utf-8") as fh:
            return json.load(fh)

    for v in manifest["valid"]:
        data = load(v["file"])
        errors = validate(v["schema"], data)
        if errors:
            problems += 1
            print(f"BŁĄD  {v['file']}: powinien być poprawny, a ma błędy: {errors[:3]}")
            continue
        if "integrity_codes" in v:
            found = sorted({i["code"] for i in _integrity_for(v["schema"], data) or []})
            if found != sorted(set(v["integrity_codes"])):
                problems += 1
                print(f"BŁĄD  {v['file']}: kody spójności {found} ≠ oczekiwane {v['integrity_codes']}")

    for c in manifest["invalid"]:
        data = apply_patch(load(c["base"]), c["patch"])
        errors = validate(c["schema"], data)
        if c["schema_valid"]:
            if errors:
                problems += 1
                print(f"BŁĄD  {c['id']}: powinien przejść schemat, a ma błędy: {errors[:3]}")
                continue
            found = sorted({i["code"] for i in _integrity_for(c["schema"], data) or []})
            if found != sorted(set(c.get("integrity_codes", []))):
                problems += 1
                print(f"BŁĄD  {c['id']}: kody spójności {found} ≠ oczekiwane {c.get('integrity_codes')}")
        elif not errors:
            problems += 1
            print(f"BŁĄD  {c['id']}: powinien łamać schemat, a przechodzi")

    total = len(manifest["valid"]) + len(manifest["invalid"])
    print(f"python/jsonschema: sprawdzono {total} przypadków, niezgodności: {problems}")
    return problems


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "check-fixtures":
        sys.exit(1 if check_fixtures() else 0)
    print(__doc__)
    sys.exit(2)
