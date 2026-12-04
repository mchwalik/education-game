"""Zapis wyników batchy na gałąź repozytorium przez GitHub REST (Contents API) — bez lokalnego gita, tylko biblioteka standardowa.

Pliki na gałęzi (kontrakt batchy): books/<num>/manifest.json, books/<num>/batches/NNN.json, books/<num>/meta/lexicon.json.
Równoległe joby (jeden batch = jeden job) zmieniają ten sam manifest: każda zmiana to GET (treść + sha) -> zmiana ->
PUT z tym sha; przy konflikcie (409/422: sha nieaktualne) — ponowienie od GET, z rosnącą przerwą. Nic nie jest nadpisywane
„na ślepo”: zmieniany jest tylko status wskazanych batchy, liczniki są przeliczane z całej listy.

Uruchamiane też samodzielnie (krok workflow przed instalacją zależności i po błędzie/anulowaniu):
    python3 -m eg_pipeline.ghbranch status --book 45 --batches 3-4 --to processing [--only-from pending]
    python3 -m eg_pipeline.ghbranch check --book 45 --batches 3   # strażnik duplikatów: skip=true, gdy wszystkie ready
Zmienne: GH_TOKEN, REPO (owner/name), TARGET_BRANCH, BASE_SHA (gdy gałęzi trzeba utworzyć).
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request
from typing import Callable

from .batches import parse_batches, set_status

API = "https://api.github.com"
CONFLICT = (409, 422)


def book_path(num: int, *parts: str) -> str:
    return "/".join(("books", str(num)) + parts)


class GitHubBranch:
    def __init__(self, repo: str, branch: str, token: str, base_sha: str | None = None, opener=None,
                 sleep: Callable[[float], None] = time.sleep, log=None) -> None:
        if not repo or not branch or not token:
            raise ValueError("GitHubBranch: wymagane REPO, TARGET_BRANCH i GH_TOKEN")
        self.repo, self.branch, self.base_sha = repo, branch, base_sha
        self._hdr = {"Authorization": "Bearer " + token, "Accept": "application/vnd.github+json",
                     "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "eg-pipeline"}
        self._open = opener or urllib.request.urlopen
        self._sleep = sleep
        self.log = log or (lambda m: print(m, file=sys.stderr, flush=True))
        self._branch_ok = False

    @classmethod
    def from_env(cls, log=None) -> "GitHubBranch":
        return cls(os.environ.get("REPO", ""), os.environ.get("TARGET_BRANCH") or "books", os.environ.get("GH_TOKEN", ""),
                   os.environ.get("BASE_SHA") or None, log=log)

    # --- HTTP ---------------------------------------------------------------------------------------------------------
    def _call(self, method: str, url: str, body: dict | None = None, accept: str | None = None) -> tuple[int, bytes]:
        hdr = dict(self._hdr)
        if accept:
            hdr["Accept"] = accept
        req = urllib.request.Request(url, method=method, headers=hdr, data=None if body is None else json.dumps(body).encode())
        for attempt in range(4):
            try:
                with self._open(req, timeout=60) as r:
                    return r.status, r.read()
            except urllib.error.HTTPError as e:
                if e.code >= 500 and attempt < 3:
                    self._sleep(2 + 3 * attempt)
                    continue
                return e.code, e.read() or b""
            except (urllib.error.URLError, TimeoutError) as e:
                if attempt < 3:
                    self._sleep(2 + 3 * attempt)
                    continue
                raise RuntimeError(f"GitHub API niedostępne: {e}") from e
        raise AssertionError("nieosiągalne")

    def _url(self, path: str) -> str:
        return f"{API}/repos/{self.repo}/contents/{path}"

    def ensure_branch(self) -> None:
        if self._branch_ok:
            return
        st, _ = self._call("GET", f"{API}/repos/{self.repo}/git/ref/heads/{self.branch}")
        if st == 404:
            if not self.base_sha:
                raise RuntimeError(f"brak gałęzi {self.branch} i brak BASE_SHA do jej utworzenia")
            st2, body = self._call("POST", f"{API}/repos/{self.repo}/git/refs", {"ref": f"refs/heads/{self.branch}", "sha": self.base_sha})
            if st2 not in (201, 422):  # 422 = ktoś utworzył ją równolegle
                raise RuntimeError(f"nie udało się utworzyć gałęzi {self.branch}: HTTP {st2} {body[:200]!r}")
        elif st != 200:
            raise RuntimeError(f"gałąź {self.branch}: HTTP {st}")
        self._branch_ok = True

    def get(self, path: str) -> tuple[bytes | None, str | None]:
        """(treść, sha) albo (None, None), gdy pliku nie ma."""
        st, body = self._call("GET", self._url(path) + f"?ref={self.branch}")
        if st == 404:
            return None, None
        if st != 200:
            raise RuntimeError(f"GET {path}: HTTP {st} {body[:200]!r}")
        meta = json.loads(body or b"{}")
        if meta.get("encoding") == "base64" and meta.get("content"):
            return base64.b64decode(meta["content"]), meta["sha"]
        st, raw = self._call("GET", self._url(path) + f"?ref={self.branch}", accept="application/vnd.github.raw")  # pliki > 1 MB
        if st != 200:
            raise RuntimeError(f"GET raw {path}: HTTP {st}")
        return raw, meta["sha"]

    def get_json(self, path: str) -> tuple[dict | None, str | None]:
        data, sha = self.get(path)
        return (json.loads(data) if data is not None else None), sha

    def _put(self, path: str, data: bytes, message: str, sha: str | None) -> tuple[int, bytes]:
        body = {"message": message, "content": base64.b64encode(data).decode(), "branch": self.branch}
        if sha:
            body["sha"] = sha
        return self._call("PUT", self._url(path), body)

    def _backoff(self, attempt: int) -> None:
        self._sleep(1 + attempt * 2 + random.random() * 2)

    def put_file(self, path: str, data: bytes, message: str, attempts: int = 8) -> None:
        """Zapis całego pliku (nadpisanie): sha bieżącej wersji pobierane przed każdą próbą."""
        self.ensure_branch()
        for attempt in range(attempts):
            cur, sha = self.get(path)
            if cur == data:
                return
            st, body = self._put(path, data, message, sha)
            if st in (200, 201):
                return
            if st not in CONFLICT:
                raise RuntimeError(f"PUT {path}: HTTP {st} {body[:200]!r}")
            self.log(f"[branch] konflikt przy {path} (HTTP {st}), ponawiam")
            self._backoff(attempt)
        raise RuntimeError(f"PUT {path}: konflikty po {attempts} próbach")

    def delete_file(self, path: str, message: str, attempts: int = 4) -> bool:
        """Usunięcie pliku (np. częściowego batchNNN.partial.json po zapisaniu pełnego). Brak pliku = nic do zrobienia."""
        for attempt in range(attempts):
            cur, sha = self.get(path)
            if cur is None:
                return False
            st, body = self._call("DELETE", self._url(path), {"message": message, "sha": sha, "branch": self.branch})
            if st in (200, 204):
                return True
            if st not in CONFLICT:
                raise RuntimeError(f"DELETE {path}: HTTP {st} {body[:200]!r}")
            self._backoff(attempt)
        raise RuntimeError(f"DELETE {path}: konflikty po {attempts} próbach")

    def update_json(self, path: str, fn: Callable[[dict | None], dict | None], message: str, attempts: int = 12) -> dict | None:
        """Odczyt-zmiana-zapis z kontrolą sha. `fn(bieżący lub None)` zwraca nowy dokument albo None (= nic do zapisu)."""
        self.ensure_branch()
        for attempt in range(attempts):
            cur, sha = self.get_json(path)
            new = fn(json.loads(json.dumps(cur)) if cur is not None else None)
            if new is None or new == cur:
                return cur
            data = json.dumps(new, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            st, body = self._put(path, data, message, sha)
            if st in (200, 201):
                return new
            if st not in CONFLICT:
                raise RuntimeError(f"PUT {path}: HTTP {st} {body[:200]!r}")
            self.log(f"[branch] konflikt sha przy {path} (HTTP {st}), ponawiam ({attempt + 1}/{attempts})")
            self._backoff(attempt)
        raise RuntimeError(f"{path}: konflikty sha po {attempts} próbach")


def merge_lexicon(remote: dict | None, mine: dict) -> dict | None:
    """Dopisuje do słownika z gałęzi wpisy, których tam nie ma (istniejące wygrywają, chyba że ich glosa ma złą formę dla
    części mowy — wtedy wygrywa poprawiona). None = nic nowego."""
    from .lexicon import Lexicon

    entries = dict((remote or {}).get("entries", {}))
    rlex = Lexicon(entries)
    # nowe klucze + poprawki wpisów, których glosa na gałęzi ma złą formę dla części mowy (lexicon.Lexicon.stale, U009)
    added = [k for k, v in (mine.get("entries") or {}).items()
             if k not in entries or (rlex.stale(k) and isinstance(v, dict) and v.get("gl") != entries[k].get("gl"))]
    if not added and remote is not None:
        return None
    for k in added:
        entries[k] = mine["entries"][k]
    return {"version": 1, "entries": dict(sorted(entries.items()))}


def status_updater(ns: list[int], to: str, only_from: tuple[str, ...] | None, text_hash: str | None = None):
    def fn(m: dict | None) -> dict | None:
        if m is None or not m.get("batches"):
            return None  # brak manifestu z batchami: status ustawi pipeline po wyznaczeniu granic
        if text_hash and m.get("book", {}).get("text_hash") != text_hash:
            return None
        return m if set_status(m, ns, to, only_from) else None
    return fn


def all_ready(m: dict | None, spec: str) -> bool:
    """True, gdy manifest ma batche i KAŻDY z zakresu `spec` ma status ready (wtedy job nie ma nic do zrobienia)."""
    if not m or not m.get("batches"):
        return False
    ns = parse_batches(spec, len(m["batches"]))
    status = {b.get("n"): b.get("status") for b in m["batches"]}
    return bool(ns) and all(status.get(n) == "ready" for n in ns)


def check_ready(br: "GitHubBranch", path: str, spec: str) -> int:
    """Strażnik duplikatów: zlecenie, które czekało w kolejce (concurrency), a batch zrobił już inny przebieg -> skip=true.
    Błąd odczytu = skip=false (lepiej przeliczyć niż zgubić batch)."""
    try:
        cur, _sha = br.get_json(path)
        skip = all_ready(cur, spec)
    except (RuntimeError, ValueError) as e:
        print(f"[branch] check: {e} — przetwarzam normalnie", file=sys.stderr)
        skip = False
    print(f"[branch] {path} na {br.branch}: batche {spec} " + ("już ready — pomijam (bez kosztu)" if skip else "do przetworzenia"))
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as fh:
            fh.write(f"skip={'true' if skip else 'false'}\n")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="eg_pipeline.ghbranch", description="Status batchy w manifeście na gałęzi (Contents API)")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("status")
    s.add_argument("--book", type=int, required=True)
    s.add_argument("--batches", required=True)
    s.add_argument("--to", required=True, choices=["pending", "processing", "ready"])
    s.add_argument("--only-from", default="", help="lista statusów po przecinku, np. pending albo processing")
    c = sub.add_parser("check", help="czy wskazane batche są już ready (wynik skip=true|false; GITHUB_OUTPUT, gdy ustawione)")
    c.add_argument("--book", type=int, required=True)
    c.add_argument("--batches", required=True)
    a = p.parse_args(argv)
    br = GitHubBranch.from_env()
    path = book_path(a.book, "manifest.json")
    if a.cmd == "check":
        return check_ready(br, path, a.batches)
    try:
        cur, _sha = br.get_json(path)
    except RuntimeError as e:
        print(f"[branch] {e}", file=sys.stderr)
        return 1
    if cur is None or not cur.get("batches"):
        print(f"[branch] {path}: brak manifestu z batchami na {br.branch} — status ustawi pipeline po wyznaczeniu granic")
        return 0
    try:
        ns = parse_batches(a.batches, len(cur["batches"]))
    except ValueError as e:
        print(f"[branch] {e}", file=sys.stderr)
        return 2
    only = tuple(x for x in a.only_from.split(",") if x) or None
    new = br.update_json(path, status_updater(ns, a.to, only), f"książka {a.book}: batche {a.batches} -> {a.to}")
    print(f"[branch] {path}: batche {ns} -> {a.to}; ready {new.get('batches_ready') if new else '?'}/{new.get('batches_total') if new else '?'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
