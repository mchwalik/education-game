import pytest

from eg_pipeline.fetch import FetchError, MAP_URL, fetch_book, get_with_retry, resolve_repo

TSV = b"44\tOther_44\n45\tAnne-of-Green-Gables_45\n450\tNope_450\n"


class FakeHttp:
    def __init__(self, routes):
        self.routes = routes  # url -> list of (status, body) przyjmowane kolejno
        self.calls = []

    def get(self, url, timeout):
        self.calls.append(url)
        seq = self.routes.get(url)
        if not seq:
            return 404, b""
        return seq.pop(0) if len(seq) > 1 else seq[0]


def raw(name):
    return f"https://raw.githubusercontent.com/GITenberg/Anne-of-Green-Gables_45/master/{name}"


def test_map_lookup_exact_id_not_prefix():
    assert resolve_repo(45, FakeHttp({MAP_URL: [(200, TSV)]})) == "Anne-of-Green-Gables_45"


def test_map_missing_book():
    with pytest.raises(FetchError):
        resolve_repo(9999, FakeHttp({MAP_URL: [(200, TSV)]}))


def test_ladder_falls_through_404():
    h = FakeHttp({MAP_URL: [(200, TSV)], raw("45-0.txt"): [(200, b"x")]})
    r = fetch_book(45, h, retries=0)
    assert r.filename == "45-0.txt" and r.content == b"x"
    assert [u.rsplit("/", 1)[1] for u in h.calls[1:]] == ["45.txt", "45-0.txt"]


def test_ladder_all_missing():
    with pytest.raises(FetchError):
        fetch_book(45, FakeHttp({MAP_URL: [(200, TSV)]}), retries=0)


def test_429_retried_once_after_2s():
    sleeps = []
    h = FakeHttp({"u": [(429, b""), (200, b"ok")]})
    assert get_with_retry(h, "u", retries=1, delay=2.0, sleep=sleeps.append) == (200, b"ok")
    assert sleeps == [2.0]


def test_429_gives_up_after_retries():
    sleeps = []
    h = FakeHttp({"u": [(429, b"")]})
    assert get_with_retry(h, "u", retries=1, sleep=sleeps.append)[0] == 429
    assert len(sleeps) == 1


def test_404_is_not_retried():
    sleeps = []
    assert get_with_retry(FakeHttp({}), "zzz", sleep=sleeps.append)[0] == 404
    assert sleeps == []


def test_non_404_error_in_ladder_raises():
    h = FakeHttp({MAP_URL: [(200, TSV)], raw("45.txt"): [(500, b"")]})
    with pytest.raises(FetchError):
        fetch_book(45, h, retries=0)


def test_fallback_when_not_in_gitenberg():
    url = "https://gutenberg.pglaf.org/cache/epub/9999/pg9999.txt"
    body = b"head\n*** START OF THE PROJECT GUTENBERG EBOOK X ***\ntext\n"
    h = FakeHttp({MAP_URL: [(200, TSV)], "https://www.gutenberg.org/cache/epub/9999/pg9999.txt": [(503, b"")], url: [(200, body)]})
    r = fetch_book(9999, h, retries=0)
    assert r.url == url and r.repo == "gutenberg.org" and r.content == body


def test_fallback_rejects_html_error_page():
    h = FakeHttp({MAP_URL: [(200, TSV)], "https://www.gutenberg.org/cache/epub/9999/pg9999.txt": [(200, b"<html>maintenance</html>")]})
    with pytest.raises(FetchError):
        fetch_book(9999, h, retries=0)
