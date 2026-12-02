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


def clean_book(data: bytes | str) -> CleanBook:
    raw = decode_bytes(data) if isinstance(data, bytes) else data
    text = normalize_newlines(raw)
    header, body = strip_boilerplate(text)
    title, author = header_meta(header)
    lines = body.split("\n")
    heads = _find_headings(lines)
    warnings: list[str] = []
    if not heads:
        raise CleanError("nie znaleziono żadnego nagłówka rozdziału")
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
        ch_title = normalize_typography(ch_title) or f"Chapter {num}"
        if num != idx + 1:
            warnings.append(f"numer rozdziału w tekście ({num}) != kolejność ({idx + 1})")
        chapters.append(Chapter(idx + 1, ch_title, paras))
    return CleanBook(title, author, chapters, text_hash_of(chapters), warnings)
