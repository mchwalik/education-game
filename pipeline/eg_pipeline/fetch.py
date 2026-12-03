"""Etap 1: pobranie tekstu z GITenberg (raw.githubusercontent.com).

Fakty (BRIEF, zmierzone wcześniej): mapa numer -> repo w pliku TSV projektu gitberg;
tekst w `https://raw.githubusercontent.com/GITenberg/<repo>/master/<plik>`;
drabinka nazw pliku `<ID>.txt` -> `<ID>-0.txt` -> `<ID>-8.txt`;
GitHub zwraca sporadyczne 429 -> powtórzenie po 2 s.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable, Protocol

MAP_URL = "https://raw.githubusercontent.com/gitenberg-dev/gitberg/master/gitenberg/data/GITenberg_repo_list.tsv"
RAW_URL = "https://raw.githubusercontent.com/GITenberg/{repo}/master/{file}"
FILE_LADDER = ("{id}.txt", "{id}-0.txt", "{id}-8.txt")
# Od 03.12.2026 (faza 2, dowolne książki): zapas, gdy książki nie ma w GITenberg (lustro kończy się na ok. #59000 i ma luki)
# albo jej plik nie istnieje. Kolejność: gutenberg.org (bywa 503 w przerwach technicznych), lustro PGLAF, lustro XMission.
# GITenberg zostaje PIERWSZY — książki już przetworzone (45) mają text_hash liczony z jego edycji.
FALLBACK_URLS = (
    "https://www.gutenberg.org/cache/epub/{id}/pg{id}.txt",
    "https://gutenberg.pglaf.org/cache/epub/{id}/pg{id}.txt",
    "https://mirrors.xmission.com/gutenberg/cache/epub/{id}/pg{id}.txt",
)


class FetchError(RuntimeError):
    pass


class Http(Protocol):
    def get(self, url: str, timeout: float) -> tuple[int, bytes]: ...


class RequestsHttp:
    """Cienka warstwa na `requests` (proxy i CA z zmiennych środowiskowych)."""

    def __init__(self) -> None:
        import requests

        self._s = requests.Session()
        self._s.headers["User-Agent"] = "eg-pipeline/0.1 (+education-game)"

    def get(self, url: str, timeout: float) -> tuple[int, bytes]:
        r = self._s.get(url, timeout=timeout)
        return r.status_code, r.content


@dataclass
class Fetched:
    book_num: int
    repo: str
    filename: str
    url: str
    content: bytes


def get_with_retry(
    http: Http,
    url: str,
    *,
    retries: int = 1,
    delay: float = 2.0,
    timeout: float = 60.0,
    sleep: Callable[[float], None] = time.sleep,
) -> tuple[int, bytes]:
    """GET z powtórzeniem po `delay` s przy 429 (i 5xx / błędach sieci). 404 wraca bez powtórzeń."""
    attempt = 0
    while True:
        try:
            status, body = http.get(url, timeout)
        except OSError as e:  # requests.RequestException dziedziczy po OSError
            status, body = -1, str(e).encode()
        if status == 429 or status >= 500 or status == -1:
            if attempt < retries:
                attempt += 1
                sleep(delay)
                continue
        return status, body


def resolve_repo(book_num: int, http: Http, **kw) -> str:
    status, body = get_with_retry(http, MAP_URL, **kw)
    if status != 200:
        raise FetchError(f"mapa numer->repo: HTTP {status}")
    prefix = f"{book_num}\t"
    for line in body.decode("utf-8", "replace").splitlines():
        if line.startswith(prefix):
            repo = line[len(prefix):].strip().split("\t")[0]
            if repo:
                return repo
    raise FetchError(f"brak książki #{book_num} w mapie GITenberg")


def fetch_book(book_num: int, http: Http | None = None, **kw) -> Fetched:
    http = http or RequestsHttp()
    errors: list[str] = []
    try:
        repo = resolve_repo(book_num, http, **kw)
    except FetchError as e:
        repo = None
        errors.append(str(e))
    if repo:
        last = None
        for pattern in FILE_LADDER:
            filename = pattern.format(id=book_num)
            url = RAW_URL.format(repo=repo, file=filename)
            status, body = get_with_retry(http, url, **kw)
            if status == 200:
                return Fetched(book_num, repo, filename, url, body)
            last = status
            if status != 404:
                break
        errors.append(f"GITenberg {repo}: brak pliku tekstu (ostatni status {last})")
    for pattern in FALLBACK_URLS:
        url = pattern.format(id=book_num)
        status, body = get_with_retry(http, url, **kw)
        if status == 200 and b"PROJECT GUTENBERG EBOOK" in body[:200_000].upper():
            return Fetched(book_num, "gutenberg.org", url.rsplit("/", 1)[1], url, body)
        errors.append(f"{url.split('/')[2]}: HTTP {status}")
    raise FetchError(f"nie udało się pobrać tekstu książki #{book_num}: " + "; ".join(errors))
