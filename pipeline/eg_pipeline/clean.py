"""Etap 2: czyszczenie tekstu Project Gutenberg — 8 wymagań parsera z BRIEF.

1. Znaczniki START/END: `^\\*\\*\\* ?(START|END) OF (THIS|THE) PROJECT GUTENBERG EBOOK` (bez tytułu).
2. W GITenberg linia `End of Project Gutenberg's ...` stoi PRZED znacznikiem END — ucinamy ją.
3. CRLF -> LF, bez zakładania kodowania (UTF-8, a przy błędzie cp1252, na końcu latin-1).
4. Dwie konwencje nagłówka: `CHAPTER I. Tytuł` oraz `CHAPTER I` z tytułem w osobnym akapicie.
5. Spis treści odrzucony (wcięty albo zwarty blok nagłówków).
6. Inicjał `|` z akapitów otwierających rozdział usunięty.
7. Emfaza `_słowo_` zdjęta z tekstu; zakresy kursywy zachowane w `Paragraph.italics`.
8. Cudzysłowy/apostrofy typograficzne -> ASCII, ligatury æ/œ -> ae/oe.
Dodatkowo: pauza em (—) -> `--`, bo kontrakt zna tylko separator `--`; NBSP -> spacja.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field

MARK_START = re.compile(r"^\*\*\* ?START OF (?:THIS|THE) PROJECT GUTENBERG EBOOK", re.M)
MARK_END = re.compile(r"^\*\*\* ?END OF (?:THIS|THE) PROJECT GUTENBERG EBOOK", re.M)
END_LINE = re.compile(r"^End of (?:the )?Project Gutenberg's\b", re.M | re.I)
HEADING = re.compile(r"^CHAPTER[ \t]+([IVXLCDM]+|\d+)\b[ \t]*[.:\-]?[ \t]*(.*?)[ \t]*$")
HEADING_ANY = re.compile(r"^[ \t]*CHAPTER[ \t]+(?:[IVXLCDM]+|\d+)\b")
TOC_GAP = 3
TOC_CHAIN = 2
EMPH = re.compile(r"(?<![A-Za-z0-9_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![A-Za-z0-9_])")

_TYPO = str.maketrans(
    {
        "‘": "'", "’": "'", "ʼ": "'", "′": "'", "‛": "'",
        "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"',
        "«": '"', "»": '"',
        "æ": "ae", "Æ": "Ae", "œ": "oe", "Œ": "Oe",
        " ": " ", "—": "--",
    }
)


class CleanError(ValueError):
    pass


@dataclass
class Paragraph:
    text: str
    italics: list[tuple[int, int]] = field(default_factory=list)  # [start, end) w `text`


@dataclass
class Chapter:
    n: int
    title: str
    paragraphs: list[Paragraph]


@dataclass
class CleanBook:
    title: str
    author: str
    chapters: list[Chapter]
    text_hash: str
    warnings: list[str] = field(default_factory=list)
    language: str = ""  # pole „Language:” z nagłówka Gutenberga (puste = brak); od 03.12.2026

    @property
    def paragraph_count(self) -> int:
        return sum(len(c.paragraphs) for c in self.chapters)


# --- (3) dekodowanie i końce linii -------------------------------------------------------------
def decode_bytes(data: bytes) -> str:
    for enc in ("utf-8-sig", "cp1252"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")


def normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


# --- (1)(2) znaczniki -------------------------------------------------------------------------
def strip_boilerplate(text: str) -> tuple[str, str]:
    """Zwraca (nagłówek przed START, ciało między START a END)."""
    m = MARK_START.search(text)
    if not m:
        raise CleanError("brak znacznika START OF ... PROJECT GUTENBERG EBOOK")
    header = text[: m.start()]
    after = text[text.index("\n", m.end()) + 1 :] if "\n" in text[m.end():] else ""
    e = MARK_END.search(after)
    body = after[: e.start()] if e else after
    # (2) linia `End of Project Gutenberg's ...` tuż przed znacznikiem END (edycje GITenberg)
    last = None
    for last in END_LINE.finditer(body):
        pass
    if last is not None:
        body = body[: last.start()]
    return header, body


def header_meta(header: str) -> tuple[str, str]:
    t = re.search(r"^Title:[ \t]*(.+?)[ \t]*$", header, re.M)
    a = re.search(r"^Author:[ \t]*(.+?)[ \t]*$", header, re.M)
    if t:
        title = t.group(1)
    else:
        m = re.search(r"Project Gutenberg(?:'s)? EBook of (.+?),? by ", header, re.I)
        title = m.group(1) if m else ""
    if a:
        author = a.group(1)
    else:
        m = re.search(r" by (.+?)\s*$", header.splitlines()[0] if header.strip() else "")
        author = m.group(1) if m else ""
    return title.strip(), author.strip()


def header_language(header: str) -> str:
    m = re.search(r"^Language:[ \t]*(.+?)[ \t]*$", header, re.M)
    return m.group(1).strip() if m else ""


def roman_to_int(s: str) -> int:
    if s.isdigit():
        return int(s)
    vals = {"I": 1, "V": 5, "X": 10, "L": 50, "C": 100, "D": 500, "M": 1000}
    total = 0
    for i, ch in enumerate(s):
        v = vals[ch]
        total += -v if i + 1 < len(s) and vals[s[i + 1]] > v else v
    return total


# --- (4)(5) nagłówki rozdziałów, spis treści ----------------------------------------------------
def _find_headings(lines: list[str]) -> list[tuple[int, int, str]]:
    """Zwraca [(indeks_linii, numer, tytuł_z_linii)] dla prawdziwych nagłówków (bez spisu treści)."""
    cand = [i for i, ln in enumerate(lines) if HEADING_ANY.match(ln)]
    toc: set[int] = set()
    for pos, i in enumerate(cand):
        indented = lines[i][:1] in (" ", "\t")
        # (5) wcięte wpisy = spis treści; zwarty blok = kolejny nagłówek w ciągu 3 najbliższych linii
        # (prawdziwy nagłówek ma za sobą pustą linię i akapit); ostatni wpis bloku dziedziczy po poprzednim.
        next_close = pos + 1 < len(cand) and cand[pos + 1] - i <= TOC_GAP
        prev_toc = pos > 0 and cand[pos - 1] in toc and i - cand[pos - 1] <= TOC_CHAIN
        if indented or next_close or prev_toc:
            toc.add(i)
    out = []
    for i in cand:
        if i in toc:
            continue
        m = HEADING.match(lines[i])
        if not m:
            continue
        out.append((i, roman_to_int(m.group(1)), m.group(2).strip().rstrip(".").strip()))
    return out


def _is_title_line(par_lines: list[str]) -> bool:
    if len(par_lines) != 1:
        return False
    s = par_lines[0].strip()
    return 0 < len(s) <= 80 and s[-1] not in '.!?"\'' and not s.startswith("|")


# --- (6)(7)(8) akapity -------------------------------------------------------------------------
def normalize_typography(text: str) -> str:
    return text.translate(_TYPO)


def strip_emphasis(text: str) -> tuple[str, list[tuple[int, int]]]:
    out: list[str] = []
    spans: list[tuple[int, int]] = []
    pos = 0
    n_out = 0
    for m in EMPH.finditer(text):
        chunk = text[pos : m.start()]
        out.append(chunk)
        n_out += len(chunk)
        inner = m.group(1)
        out.append(inner)
        spans.append((n_out, n_out + len(inner)))
        n_out += len(inner)
        pos = m.end()
    out.append(text[pos:])
    return "".join(out), spans


_ALLCAPS_OPEN = re.compile(r"^([\"'“‘_]*)((?:[A-Z][A-Z'’]+\.?)(?:\s+[A-Z][A-Z'’]+\.?)*)(?=[\s,;:!?\-—\"”’_]|$)")
_SENT_END = re.compile(r"[.!?:\"”’')\]_]\s*$")


def decap_opening(text: str) -> str:
    """Wersaliki na początku rozdziału („MRS. Rachel”, „DEAR ME, there”, „IT'S time”) -> zwykła pisownia („Mrs.”, „Dear me”, „It's”).
    Wersaliki psuły podział na zdania („MRS.” jako osobne zdanie) i tagowanie. Długość tekstu się nie zmienia (kursywa bez zmian)."""
    m = _ALLCAPS_OPEN.match(text)
    if not m:
        return text
    words = m.group(2).split(" ")
    if len(words) == 1 and len(words[0].rstrip(".")) < 2:
        return text
    fixed = []
    for k, w in enumerate(words):
        low = w.lower()
        fixed.append(low[:1].upper() + low[1:] if k == 0 else low)
    out = " ".join(fixed)
    return text[: m.start(2)] + out + text[m.end(2) :]


def _make_paragraphs(block_lines: list[str]) -> list[Paragraph]:
    paras: list[Paragraph] = []
    verse: list[bool] = []  # akapit z samych wciętych linii = cytat wiersza
    cur: list[str] = []

    def flush() -> None:
        if not cur:
            return
        is_verse = all(ln[:2] == "  " for ln in cur)
        joined = " ".join(s.strip() for s in cur)
        cur.clear()
        joined = re.sub(r"\s+", " ", joined).strip()
        if joined.startswith("|"):  # (6)
            joined = joined[1:].lstrip()
        joined = normalize_typography(joined)  # (8)
        text, spans = strip_emphasis(joined)  # (7)
        if text:
            paras.append(Paragraph(text, spans))
            verse.append(is_verse)

    for ln in block_lines:
        if ln.strip():
            cur.append(ln)
        else:
            flush()
    flush()
    # wiersz cytowany W ŚRODKU zdania („…purple; while / The little birds sang…”): poprzedni akapit nie kończy zdania,
    # więc wiersz jest jego dalszym ciągiem — łączymy w jeden akapit (inaczej zdanie rozpadało się na dwa akapity)
    out: list[Paragraph] = []
    for par, is_verse in zip(paras, verse):
        if is_verse and out and not _SENT_END.search(out[-1].text):
            prev = out[-1]
            shift = len(prev.text) + 1
            out[-1] = Paragraph(prev.text + " " + par.text, prev.italics + [(a + shift, b + shift) for a, b in par.italics])
        else:
            out.append(par)
    if out:
        out[0] = Paragraph(decap_opening(out[0].text), out[0].italics)
    return out


def text_hash_of(chapters: list[Chapter]) -> str:
    """sha256 oczyszczonego tekstu. Serializacja: `## <n>. <tytuł>` + akapity, rozdzielone pustą linią;
    kursywa jako `_słowo_` (jak w Sentence.text)."""
    parts: list[str] = []
    for ch in chapters:
        parts.append(f"## {ch.n}. {ch.title}")
        for p in ch.paragraphs:
            parts.append(render_italics(p.text, p.italics))
    return hashlib.sha256("\n\n".join(parts).encode("utf-8")).hexdigest()


def render_italics(text: str, spans: list[tuple[int, int]]) -> str:
    out = []
    pos = 0
    for a, b in spans:
        out.append(text[pos:a])
        out.append("_" + text[a:b] + "_")
        pos = b
    out.append(text[pos:])
    return "".join(out)


def _legacy_chapters(lines: list[str], heads: list[tuple[int, int, str]]) -> tuple[list[Chapter], list[str]]:
    """Konwencja książki 45 (CHAPTER I. Tytuł / CHAPTER I + tytuł w akapicie) — bez zmian od 02.12.2026 (ten sam text_hash)."""
    warnings: list[str] = []
    chapters: list[Chapter] = []
    for idx, (li, num, title_inline) in enumerate(heads):
        end = heads[idx + 1][0] if idx + 1 < len(heads) else len(lines)
        block = lines[li + 1 : end]
        ch_title = title_inline
        if not ch_title:  # konwencja B: tytuł w osobnym akapicie
            k = 0
            while k < len(block) and not block[k].strip():
                k += 1
            j = k
            while j < len(block) and block[j].strip():
                j += 1
            if _is_title_line(block[k:j]):
                ch_title = block[k].strip()
                block = block[j:]
        paras = _make_paragraphs(block)
        ch_title = smart_title(normalize_typography(_tidy_title(ch_title))) or f"Chapter {num}"
        if num != idx + 1:
            warnings.append(f"numer rozdziału w tekście ({num}) != kolejność ({idx + 1})")
        chapters.append(Chapter(idx + 1, ch_title, paras))
    return chapters, warnings


def _legacy_plausible(lines: list[str], heads: list[tuple[int, int, str]], chapters: list[Chapter], warnings: list[str]) -> bool:
    """Ścieżka zgodności (45) tylko wtedy, gdy wynik wygląda poprawnie: numeracja 1..N, każdy rozdział ma tekst, przed pierwszym
    nagłówkiem nie zostaje dużo tekstu (np. Dracula 345: spis treści z odstępami -> puste rozdziały -> detektor ogólny)."""
    if warnings or any(not c.paragraphs for c in chapters):
        return False
    # tytuł zawinięty na następną linię („CHAPTER I -- HOW MANY KINDS … BY WHAT / MEANS THEY ARE ACQUIRED”, 1232)
    if any(t and li + 1 < len(lines) and lines[li + 1].strip() for li, _n, t in heads):
        return False
    total = sum(len(ln.strip()) for ln in lines) or 1
    front = sum(len(ln.strip()) for ln in lines[: heads[0][0]])
    return front <= max(0.15 * total, 2000)


def clean_book(data: bytes | str) -> CleanBook:
    raw = decode_bytes(data) if isinstance(data, bytes) else data
    text = normalize_newlines(raw)
    header, body = strip_boilerplate(text)
    title, author = header_meta(header)
    lines = body.split("\n")
    heads = _find_headings(lines)
    if heads:
        chapters, warnings = _legacy_chapters(lines, heads)
        if _legacy_plausible(lines, heads, chapters, warnings):
            return CleanBook(title, author, chapters, text_hash_of(chapters), warnings, header_language(header))
    # od 03.12.2026 (faza 2, dowolne książki): detektor ogólny — patrz _generic_chapters
    chapters, warnings = _generic_chapters(lines)
    if not chapters:
        raise CleanError("pusty tekst książki (brak akapitów między znacznikami START/END)")
    return CleanBook(title, author, chapters, text_hash_of(chapters), warnings, header_language(header))


# --- detektor ogólny (od 03.12.2026): dowolna angielska książka Gutenberga -------------------------------------------------
# Poziomy nagłówków (wybierany pierwszy, który daje wiarygodny podział):
#   1: słowo + numer („CHAPTER IV”, „Chapter 4”, „Chapter Four”, „LETTER 1”, „STAVE I”, „ADVENTURE I. …”) albo numer z kropką
#      i tytułem w osobnym jednoliniowym akapicie („VII. THE ADVENTURE OF …”, „I. The Period”);
#   2: sam numer w jednoliniowym akapicie („IV”, „4”, „IV.”) — tytuł z następnego akapitu, jeśli wygląda na tytuł;
#   3: tytuł wersalikami w jednoliniowym akapicie po >= 2 pustych liniach (zbiory opowiadań, np. baśnie Grimmów 2591);
#   0: kontenery „BOOK/PART/VOLUME …” — granice (usuwane z tekstu); rozdziałami tylko wtedy, gdy nic innego nie ma.
# Spis treści: wpisy z odnośnikiem strony / kropkami, wpisy z bardzo krótkim tekstem do następnego nagłówka tego poziomu oraz
# ostatni wpis spisu przed restartem numeracji. Wiarygodność: przed pierwszym nagłówkiem <= 15% tekstu, żaden rozdział > 50%.
# Brak wiarygodnego podziału = sekcje po ok. SECTION_WORDS słów (granica akapitu), żeby batch 1 był krótki jak zwykle.
_ROMAN = r"(?=[MDCLXVI])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})"
_WORDNUMS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen",
             "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"]
_ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh",
             "twelfth"]
_TENS = {"twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90}
_WORDNUM = r"(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?|" \
           r"one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|" \
           r"eighteen|nineteen)"
_NUM = rf"(?:{_ROMAN}|\d{{1,3}}|(?i:{_WORDNUM}))"
_ORD = rf"(?i:{'|'.join(_ORDINALS)})"
RE_CONTAINER = re.compile(
    rf"^(?:BOOK|Book|PART|Part|VOLUME|Volume|VOL\.|Vol\.)[ \t]+(?:(?:the|THE)[ \t]+)?(?P<num>{_NUM}|{_ORD})\b(?P<rest>.*)$")
RE_CHAPWORD = re.compile(
    rf"^(?P<word>CHAPTER|Chapter|CHAP\.|Chap\.|LETTER|Letter|STAVE|Stave|ADVENTURE|Adventure)[ \t]+(?P<num>{_NUM})\b(?P<rest>.*)$")
RE_NUMTITLE = re.compile(rf"^(?!(?:L|C|D|M)\.)(?P<num>{_ROMAN}|\d{{1,3}})\.[ \t]+(?P<rest>[A-Z\"'(].{{0,90}})$")
RE_BARE = re.compile(rf"^(?!(?:L|C|D|M)\.?$)(?P<num>{_ROMAN}|\d{{1,3}})\.?$")
RE_CAPS = re.compile(r"^(?=.*[A-Z]{2})[A-Z0-9][A-Z0-9 ,;:'\"!?&()\-]{2,70}$")
RE_TOC_LINE = re.compile(r"(?:\s{2,}\d{1,4}$|\.\s?\.\s?\.)")
RE_SEPARATOR = re.compile(r"^[\s*.\-_=~#]+$")
RE_ILLUSTRATION = re.compile(r"\[(?:Illustration|ILLUSTRATION)[^\]]*\]")
RE_FRONT_TITLE = re.compile(
    r"^(?:(?:TABLE OF )?CONTENTS:?|(?:LIST OF )?ILLUSTRATIONS|(?:TRANSCRIBER|PREPARER|PRODUCER)['’]?S? NOTES?|FOOTNOTES|INDEX)\.?$",
    re.I)
RE_CREDITS = re.compile(
    r"^(?:Produced by|Transcribed|E-?text prepared|This e-?(?:text|book)|Copyright|Translated|Illustrated|Updated editions?)\b",
    re.I)
RE_THE_END = re.compile(r"^(?:THE END|FINIS|The End)\.?$")
TOC_GAP_CHARS = 200
SECTION_WORDS = 3000
_SMALL = {"a", "an", "and", "as", "at", "but", "by", "for", "from", "in", "into", "nor", "of", "on", "or", "the", "to", "with"}


def _num_value(s: str) -> int:
    t = s.strip().lower()
    if t.isdigit():
        return int(t)
    if t in _ORDINALS:
        return _ORDINALS.index(t) + 1
    if re.fullmatch(r"[ivxlcdm]+", t):
        return roman_to_int(t.upper())
    parts = re.split(r"[- ]", t)
    if parts[0] in _TENS:
        return _TENS[parts[0]] + (_WORDNUMS.index(parts[1]) + 1 if len(parts) > 1 else 0)
    return _WORDNUMS.index(t) + 1 if t in _WORDNUMS else 0


def _tidy_title(t: str) -> str:
    """„-CONCLUSION” / „. Tytuł.” -> „CONCLUSION” / „Tytuł” (separatory po numerze nagłówka)."""
    return re.sub(r"^[\s.:\-—–]+", "", t or "").strip().rstrip(".").strip()


def smart_title(t: str) -> str:
    """Tytuł wersalikami -> pisownia tytułowa („THE ADVENTURE OF THE BLUE CARBUNCLE” -> „The Adventure of the Blue Carbuncle”).
    Zmieniane są tylko słowa pisane w całości wersalikami; liczby rzymskie zostają."""
    letters = [ch for ch in t or "" if ch.isalpha()]
    if len(letters) < 3 or sum(ch.isupper() for ch in letters) < 0.6 * len(letters):
        return t
    first = [True]

    def fix(m: re.Match) -> str:
        w = m.group(0)
        is_first = first[0]
        first[0] = False
        if any(ch.islower() for ch in w):
            return w
        low = w.lower()
        if re.fullmatch(r"[IVXLC]+", w) and roman_to_int(w) > 0 and low not in ("mix", "dim", "lid", "civil", "vivid", "livid", "ill", "cl"):
            return w
        if not is_first and low in _SMALL:
            return low
        return low[:1].upper() + low[1:]

    return re.sub(r"[A-Za-z]+(?:'[A-Za-z]+)?", fix, t)


@dataclass
class _Cand:
    line: int
    level: int
    num: int
    rest: str
    word: str = ""
    toc: bool = False


def _candidates(lines: list[str]) -> list[_Cand]:
    out: list[_Cand] = []
    n = len(lines)
    for i, ln in enumerate(lines):
        s = ln.strip()
        if not s or len(s) > 100:
            continue
        if i > 0 and lines[i - 1].strip():
            continue
        alone = i + 1 >= n or not lines[i + 1].strip()
        # wpis spisu: odnośnik strony / kropki albo blok wpisów (następna linia też jest nagłówkiem)
        nxt_line = lines[i + 1].strip() if i + 1 < n else ""
        toc_line = bool(RE_TOC_LINE.search(ln)) or bool(nxt_line and (RE_CHAPWORD.match(nxt_line) or RE_CONTAINER.match(nxt_line)))
        m = RE_CONTAINER.match(s)
        if m:
            out.append(_Cand(i, 0, _num_value(m.group("num")), m.group("rest"), "Part", toc_line))
            continue
        m = RE_CHAPWORD.match(s)
        if m:
            w = m.group("word").rstrip(".").capitalize()
            w = "Chapter" if w in ("Chap", "Adventure") else w
            out.append(_Cand(i, 1, _num_value(m.group("num")), m.group("rest"), w, toc_line))
            continue
        if not alone:
            continue
        m = RE_NUMTITLE.match(s)
        if m:
            out.append(_Cand(i, 1, _num_value(m.group("num")), m.group("rest"), "", toc_line))
            continue
        m = RE_BARE.match(s)
        if m:
            out.append(_Cand(i, 2, _num_value(m.group("num")), "", "", False))
            continue
        if RE_CAPS.match(s) and not s.endswith(".") and (i < 2 or not lines[i - 2].strip()) and len(s.split()) <= 12:
            out.append(_Cand(i, 3, 0, s, "", False))
    return out


def _text_chars(lines: list[str], a: int, b: int) -> int:
    return sum(len(lines[j].strip()) for j in range(a, b))


def _container_bounds(lines: list[str], heads: list[_Cand], conts: list[_Cand]) -> list[int]:
    """Kontenery (BOOK/PART) będące granicą: po pierwszym nagłówku i z krótkim tekstem do następnego nagłówka. Długi tekst
    po „BOOK I. (Folio)” = wyliczenie wewnątrz rozdziału (Moby Dick, Cetologia) — zostaje w tekście rozdziału."""
    out = []
    hl = sorted(h.line for h in heads)
    for c in conts:
        if c.line <= hl[0]:
            continue
        nxt = next((x for x in hl if x > c.line), len(lines))
        if _text_chars(lines, c.line + 1, nxt) < 1000:
            out.append(c.line)
    return out


def _pick_level(lines: list[str], cands: list[_Cand], level: int) -> list[_Cand] | None:
    conts = [c for c in cands if c.level == 0]
    seq = sorted([c for c in cands if c.level == level] + ([] if level == 0 else conts), key=lambda c: c.line)
    own = [c for c in seq if c.level == level]
    if len(own) < 2:
        return None
    # spis treści: krótki tekst do następnego nagłówka tego poziomu (albo kontenera)
    for k, c in enumerate(seq):
        if c.level != level:
            continue
        nxt = seq[k + 1].line if k + 1 < len(seq) else len(lines)
        if c.toc or _text_chars(lines, c.line + 1, nxt) < TOC_GAP_CHARS:
            c.toc = True
    heads = [c for c in own if not c.toc]
    # ostatni wpis spisu przed restartem numeracji (np. „CHAPTER XXVII” spisu, potem właściwy „CHAPTER I”)
    if level in (1, 2):
        keep: list[_Cand] = []
        for k, c in enumerate(heads):
            nx = heads[k + 1] if k + 1 < len(heads) else None
            prev_toc = any(o.toc and o.level == level for o in own if o.line < c.line)
            restart = nx is not None and nx.num and c.num and nx.num <= c.num and not any(
                ct.line > c.line and ct.line < nx.line for ct in conts)
            if restart and prev_toc and not keep:
                continue
            keep.append(c)
        heads = keep
    if level == 3:
        heads = [c for c in heads if not RE_FRONT_TITLE.match(c.rest)]
    if len(heads) < 2:
        return None
    if level == 1:
        # „CHAPTER …” wygrywa z „I. Tytuł” (w Moby Dicku „I. …” to wyliczenia wewnątrz rozdziałów)
        words = [h for h in heads if h.word]
        if len(words) >= 2 and len(words) >= 0.75 * len(heads):
            heads = words
    total = _text_chars(lines, 0, len(lines)) or 1
    bounds = sorted([h.line for h in heads] + _container_bounds(lines, heads, conts)) + [len(lines)]
    hl = {h.line for h in heads}
    chunks = [(a, _text_chars(lines, a, b)) for a, b in zip(bounds, bounds[1:])]
    covered = sum(c for a, c in chunks if a in hl) + _text_chars(lines, 0, heads[0].line)
    # tekst między kontenerem a pierwszym rozdziałem ginie — dopuszczalne tylko dla krótkich mott/stron tytułowych
    if _text_chars(lines, 0, heads[0].line) > 0.4 * total or covered < 0.85 * total or max(c for a, c in chunks if a in hl) > 0.5 * total:
        return None
    return heads


def _clean_paragraphs(paras: list[Paragraph], drop_numbers: bool) -> list[Paragraph]:
    out = []
    for p in paras:
        t = p.text
        if RE_ILLUSTRATION.search(t):
            if RE_ILLUSTRATION.fullmatch(t.strip()):
                continue
            if not p.italics:
                t = re.sub(r"\s{2,}", " ", RE_ILLUSTRATION.sub("", t)).strip()
                p = Paragraph(t, [])
        if not t or RE_SEPARATOR.match(t) or (drop_numbers and RE_BARE.match(t)):
            continue
        out.append(p)
    return out


def _split_sections(paras: list[Paragraph], start_n: int = 1) -> list[Chapter]:
    out: list[Chapter] = []
    cur: list[Paragraph] = []
    words = 0
    for p in paras:
        cur.append(p)
        words += len(p.text.split())
        if words >= SECTION_WORDS:
            out.append(Chapter(start_n + len(out), f"Part {start_n + len(out)}", cur))
            cur, words = [], 0
    if cur:
        if out and words < SECTION_WORDS // 3:
            out[-1].paragraphs.extend(cur)
        else:
            out.append(Chapter(start_n + len(out), f"Part {start_n + len(out)}", cur))
    return out


def _strip_front(paras: list[Paragraph]) -> list[Paragraph]:
    """Sekcje bez nagłówków: pomija stronę tytułową, podziękowania i spis treści przed pierwszym akapitem prozy."""
    k = 0
    while k < len(paras) and (len(paras[k].text) < 100 or RE_CREDITS.match(paras[k].text)):
        k += 1
    return paras[k:] if k < len(paras) else paras


def _strip_tail(chapters: list[Chapter]) -> None:
    if chapters and chapters[-1].paragraphs and RE_THE_END.match(chapters[-1].paragraphs[-1].text.strip()):
        chapters[-1].paragraphs.pop()


RE_ILLUSTRATION_BLOCK = re.compile(r"\[(?:Illustration|ILLUSTRATION)[^\[\]]{0,2000}\]")


def _generic_chapters(lines: list[str]) -> tuple[list[Chapter], list[str]]:
    warnings: list[str] = []
    # ilustracje (także wieloliniowe bloki „[Illustration: … ]” edycji gutenberg.org) poza tekstem i poza nagłówkami
    joined = "\n".join(lines)
    if "[Illustration" in joined or "[ILLUSTRATION" in joined:
        def keep_heading(m: re.Match) -> str:
            # nagłówek rozdziału w podpisie ilustracji („[Illustration: … Chapter I.]”, gutenberg.org 1342) zostaje
            for ln in m.group(0)[1:-1].split("\n"):
                if RE_CHAPWORD.match(ln.strip()):
                    return "\n" + ln.strip() + "\n"
            return ""

        lines = RE_ILLUSTRATION_BLOCK.sub(keep_heading, joined).split("\n")
    cands = _candidates(lines)
    heads = None
    level = None
    for lv in (1, 2, 3, 0):
        heads = _pick_level(lines, [_Cand(**vars(c)) for c in cands], lv)
        if heads:
            level = lv
            break
    if not heads:
        paras = _clean_paragraphs(_make_paragraphs([ln for ln in lines if not RE_CREDITS.match(ln.strip())]), False)
        paras = _strip_front(paras)
        chapters = _split_sections(paras)
        _strip_tail(chapters)
        warnings.append(f"brak rozpoznanych nagłówków rozdziałów — tekst podzielony na {len(chapters)} sekcji po ok. {SECTION_WORDS} słów")
        return [c for c in chapters if c.paragraphs], warnings
    conts = _container_bounds(lines, heads, [c for c in cands if c.level == 0]) if level != 0 else []
    bounds = sorted({h.line for h in heads} | set(conts))
    chapters: list[Chapter] = []
    # długi wstęp przed pierwszym nagłówkiem (np. „The Custom-House” w Szkarłatnej literze 25344) = osobny pierwszy rozdział
    total = _text_chars(lines, 0, len(lines)) or 1
    if _text_chars(lines, 0, heads[0].line) > 0.15 * total:
        intro = _strip_front(_clean_paragraphs(_make_paragraphs(
            [ln for ln in lines[: heads[0].line] if not RE_CREDITS.match(ln.strip())]), False))
        if intro:
            chapters.append(Chapter(1, "Introduction", intro))
            warnings.append("długi tekst przed pierwszym nagłówkiem — rozdział „Introduction”")
    dropped = 0
    for h in heads:
        nxt = next((b for b in bounds if b > h.line), len(lines))
        block = lines[h.line + 1 : nxt]
        ch_title = _tidy_title(h.rest) if level != 3 else h.rest
        # tytuł zawinięty na kolejne linie tego samego akapitu
        if ch_title and len(block) >= 2 and block[0].strip() and len(block[0].strip()) <= 80 and not block[1].strip():
            ch_title = _tidy_title(ch_title + " " + block[0].strip())
            block = block[1:]
        if not ch_title and h.word != "Letter":
            k = 0
            while k < len(block) and not block[k].strip():
                k += 1
            j = k
            while j < len(block) and block[j].strip():
                j += 1
            par = block[k:j]
            caps = 0 < len(par) <= 3 and len(" ".join(x.strip() for x in par)) <= 250 and smart_title(" ".join(x.strip() for x in par)) != " ".join(x.strip() for x in par)
            if (_is_title_line(par) or caps) and not RE_BARE.match(block[k].strip()):
                ch_title = _tidy_title(" ".join(x.strip() for x in par))
                block = block[j:]
        paras = _clean_paragraphs(_make_paragraphs(block), drop_numbers=level == 1)
        if not paras:
            dropped += 1
            continue
        n = len(chapters) + 1
        default = f"{h.word} {h.num}" if h.word and h.num else f"Chapter {n}"
        ch_title = strip_emphasis(normalize_typography(ch_title))[0]
        chapters.append(Chapter(n, smart_title(ch_title) or default, paras))
    _strip_tail(chapters)
    kinds = {0: "Book/Part", 1: "Chapter/numer z tytułem", 2: "same numery", 3: "tytuły wersalikami"}
    warnings.append(f"nagłówki rozpoznane detektorem ogólnym ({kinds[level]}): {len(chapters)} rozdziałów")
    if dropped:
        warnings.append(f"pominięto {dropped} pustych nagłówków")
    return chapters, warnings
