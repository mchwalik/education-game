"""Etap 7: upload do API Workera (kontrakt: services/api/src/routes/books.ts).

Książka = manifest + paczka na rozdział (packages/contracts: `book-manifest`, `chapter-package`). Po każdym rozdziale
wysyłamy TYLKO ten rozdział i manifest (mały), więc ruch rośnie liniowo, nie kwadratowo.

- `PUT  {API_BASE_URL}/v1/books/:id/chapters/:n` — paczka rozdziału; nagłówki X-Content-Sha256, X-Text-Hash, X-Schema-Version.
- `PUT  {API_BASE_URL}/v1/books/:id/manifest`    — manifest; nagłówek X-Content-Sha256. API sprawdza, że każdy rozdział `ready`
  ma wgraną paczkę o tym samym sha256 i rozmiarze (409 `chapter_mismatch`), więc rozdział wysyłamy ZAWSZE przed manifestem.
- `POST {API_BASE_URL}/v1/books/:id/status`      — {state: started|error, job_id?, chapters_total?, message?, title?, author?, text_hash?, schema_version?}

Uwierzytelnienie: `Authorization: Bearer <PIPELINE_TOKEN>`; gdy Worker stoi za Cloudflare Access, dodatkowo nagłówki service tokenu
`CF-Access-Client-Id` / `CF-Access-Client-Secret` (env CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET, oba albo żaden).
`:id` to `gutenberg:45` zakodowane procentowo (`gutenberg%3A45`). Wartości sekretów nie trafiają do komunikatów błędów.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable

from .config import UploadConfig


class UploadError(RuntimeError):
    pass


def uuid7() -> str:
    """UUID v7 (RFC 9562): 48 bitów czasu w ms + losowe; API wymaga go jako `event_id` (idempotentne ponawianie zgłoszeń)."""
    ms = int(time.time() * 1000) & ((1 << 48) - 1)
    rnd = int.from_bytes(os.urandom(10), "big")
    rand_a, rand_b = (rnd >> 62) & 0xFFF, rnd & ((1 << 62) - 1)
    n = (ms << 80) | (0x7 << 76) | (rand_a << 64) | (0b10 << 62) | rand_b
    h = f"{n:032x}"
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"


class ApiClient:
    def __init__(self, cfg: UploadConfig | None = None, sleep: Callable[[float], None] = time.sleep) -> None:
        self.cfg = cfg or UploadConfig()
        if not self.cfg.api_base_url or not self.cfg.token:
            raise UploadError("brak API_BASE_URL albo PIPELINE_TOKEN (sekrety GitHub Actions)")
        if bool(self.cfg.cf_access_client_id) != bool(self.cfg.cf_access_client_secret):
            raise UploadError("CF_ACCESS_CLIENT_ID i CF_ACCESS_CLIENT_SECRET trzeba ustawić razem (albo wcale)")
        self.base = self.cfg.api_base_url.rstrip("/")
        self._sleep = sleep

    def _auth_headers(self) -> dict[str, str]:
        h = {"Authorization": f"Bearer {self.cfg.token}"}
        if self.cfg.cf_access_client_id and self.cfg.cf_access_client_secret:
            h["CF-Access-Client-Id"] = self.cfg.cf_access_client_id
            h["CF-Access-Client-Secret"] = self.cfg.cf_access_client_secret
        return h

    def _request(self, method: str, path: str, body: bytes, headers: dict[str, str]) -> tuple[int, bytes]:
        url = self.base + path
        hdr = {**self._auth_headers(), **headers}
        last: Exception | None = None
        for attempt in range(self.cfg.retries + 1):
            req = urllib.request.Request(url, data=body, method=method, headers=hdr)
            try:
                with urllib.request.urlopen(req, timeout=self.cfg.timeout) as r:
                    return r.status, r.read()
            except urllib.error.HTTPError as e:
                payload = e.read()
                if e.code in (429, 500, 502, 503, 504) and attempt < self.cfg.retries:
                    last = e
                    self._sleep(2 ** attempt)
                    continue
                raise UploadError(f"{method} {path}: HTTP {e.code} {payload[:300].decode('utf-8', 'replace')}") from None
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                last = e
                if attempt < self.cfg.retries:
                    self._sleep(2 ** attempt)
                    continue
        raise UploadError(f"{method} {path}: {last}")

    @staticmethod
    def _book_path(book_id: str) -> str:
        return "/v1/books/" + urllib.parse.quote(book_id, safe="")

    def put_chapter(self, book_id: str, chapter: int, data: bytes, sha256: str, text_hash: str, schema_version: str) -> dict:
        _, body = self._request(
            "PUT", f"{self._book_path(book_id)}/chapters/{chapter}", data,
            {"Content-Type": "application/json", "X-Content-Sha256": sha256, "X-Text-Hash": text_hash, "X-Schema-Version": schema_version},
        )
        return json.loads(body or b"{}")

    def put_manifest(self, book_id: str, data: bytes, sha256: str) -> dict:
        _, body = self._request(
            "PUT", self._book_path(book_id) + "/manifest", data,
            {"Content-Type": "application/json", "X-Content-Sha256": sha256},
        )
        return json.loads(body or b"{}")

    def post_status(self, book_id: str, state: str, **fields) -> dict:
        body = json.dumps({"state": state, **{k: v for k, v in fields.items() if v is not None}}).encode()
        _, resp = self._request("POST", self._book_path(book_id) + "/status", body, {"Content-Type": "application/json"})
        return json.loads(resp or b"{}")
