"""Audio Kokoro dla batchy książki (KONTRAKT-AUDIO, 04.12.2026).

Jednostka = zdanie z `books/<num>/batches/NNN.json`. Tekst do syntezy = pole `text` zdania (aplikacja czyta ten sam tekst:
czytanie.html `speechText()` = tokeny złączone jak `text`, bez `_`, `--` -> pauza). Normalizacje tylko po stronie syntezy
(`speech_text`): `_kursywa_` -> `kursywa`, `--` -> „ — ”, skróty typu „Mrs.” bez kropki (inaczej Kokoro robi po nich pauzę
jak po końcu zdania), homograf `read` w narracji -> ɹˈɛd.

Silnik: kokoro-onnx (MIT) z modelem Kokoro-82M v1.0 fp32 w eksporcie *timestamped* (onnx-community, Apache-2.0): te same wagi
co `kokoro-v1.0.onnx` (identyczny przebieg fali, sprawdzone 04.12.2026), plus wyjście `durations` = liczba ramek na fonem.
Timingi wyrazów: fonemy zdania (espeak całego zdania — naturalna prozodia) dopasowane do fonemów pojedynczych wyrazów
(`difflib`, bez akcentów) -> każdy fonem ma indeks tokenu `ti` -> czas wyrazu = od pierwszego do ostatniego fonemu.
Każdy token zdania dostaje [ti, start, end]; gdy dopasowanie jest słabe, `words: null`.

Kodowanie (mp3codec.py: libmp3lame przez ctypes, bajty jak ffmpeg; ffmpeg awaryjnie): każde zdanie osobno, MP3 CBR 32 kbps, mono, 24 kHz (MPEG-2 Layer III: ramka 576 próbek = 96 B, bez paddingu),
bez ID3/Xing, bez rezerwuaru bitów -> każdy wycinek b0..b1 dekoduje się samodzielnie; plik batcha = konkatenacja bajtów zdań.
Opóźnienie kodera+dekodera (LAME 576 + 529 = 1105 próbek przy dekodowaniu bez nagłówka LAME) jest mierzone na starcie
(`measure_encoder_delay`), zapisywane w `encoder_delay` i dodane do czasów wyrazów; `dur` = ramki × 576 / 24000 (dokładnie
tyle próbek daje dekoder, więc w trybie ciągłym zdanie i zaczyna się w sumie `dur` poprzednich).

Polecenia (workflow `.github/workflows/audio.yml`):
    python3 -m eg_pipeline.audio_build check  --book 45 --batch 3 [--force]     # strażnik (bez zależności spoza stdlib)
    python3 -m eg_pipeline.audio_build status --book 45 --batches 3 --to processing [--only-from pending,failed]
    python -m eg_pipeline.audio_build models  [--dir ~/.cache/eg-kokoro]          # pobranie + sha256
    python -m eg_pipeline.audio_build mp3libs [--dir ~/.cache/eg-mp3libs]        # libmp3lame + libmpg123 (sha256), bez ffmpeg
    python3 -m eg_pipeline.audio_build quick-target --book 45 --batches 3-6 --from-sid g45:c03:s0120  # szybki start
    python -m eg_pipeline.audio_build build   --book 45 --batch 3 --out out/audio [--batch-file f.json] [--verify]
    python3 -m eg_pipeline.audio_build publish --book 45 --batch 3 --out out/audio  # audio/NNN.json + manifest ready
Zmienne: EG_VOICE (domyślnie af_heart), EG_AUDIO_MODELS, EG_AUDIO_CACHE, EG_AUDIO_DEADLINE_SECONDS, GH_TOKEN, REPO, TARGET_BRANCH,
EG_AUDIO_PROCS (procesy syntezy w jobie; domyślnie liczba rdzeni, 1 = bez puli), EG_AUDIO_ORT_THREADS (wątki onnxruntime na
proces; domyślnie 1 — wynik bajtowo ten sam przy każdej liczbie procesów).
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import multiprocessing
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from .batches import batch_filename, parse_batches

# --- stałe kontraktu ----------------------------------------------------------------------------------------------------
SAMPLE_RATE = 24000
BITRATE = 32000
FRAME_SAMPLES = 576  # MPEG-2 Layer III
FRAME_BYTES = 72 * BITRATE // SAMPLE_RATE  # 96 B, bez bitu paddingu (72 × 32000 / 24000 jest całkowite)
DEFAULT_VOICE = "af_heart"
SPEED = 1.0
TAIL_SILENCE_S = 0.30  # pauza po zdaniu (tryb ciągły brzmi jak lektor; wycinek pojedynczego zdania nie kończy się ucięciem)
AUDIO_STATUSES = ("pending", "processing", "ready", "failed")
# Wersja normalizacji tekstu, słownika homografów, dopasowania wyrazów i ustawień kodera: zmiana -> nowe klucze cache zdań.
AUDIO_VERSION = 2

MODEL = {
    "id": "kokoro-82m-v1.0-timestamped-fp32@dd4401a9",
    "file": "kokoro-v1.0-timestamped-fp32.onnx",
    "url": "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX-timestamped/resolve/"
           "dd4401a9add81ac692d20e240d22ec9dda82cc29/onnx/model.onnx",
    "sha256": "651ea8291843a92276a4a003581a215cb07d15e47dde6fcfb1b768f9a1682054",
    "bytes": 325532171,
}
VOICES = {
    "id": "voices-v1.0",
    "file": "voices-v1.0.bin",
    "url": "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin",
    "sha256": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
    "bytes": 28214398,
}

FFMPEG_ENCODE = ["-c:a", "libmp3lame", "-b:a", "32k", "-ar", str(SAMPLE_RATE), "-ac", "1", "-reservoir", "0",
                 "-write_xing", "0", "-id3v2_version", "0", "-write_id3v1", "0", "-f", "mp3"]


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def asset_name(n: int) -> str:
    return f"b{n:03d}.mp3"


def release_tag(num: int | str) -> str:
    return f"audio-g{num}"


def meta_path(num: int | str, n: int) -> str:
    return f"books/{num}/audio/{batch_filename(n)}"


# --- normalizacja tekstu ------------------------------------------------------------------------------------------------
ABBREVIATIONS = {"mr", "mrs", "messrs", "dr", "st", "mme", "mlle", "prof", "rev", "capt", "col", "gen", "jr", "sr", "lt", "sgt"}
_ABBR_RE = re.compile(r"\b(" + "|".join(sorted(ABBREVIATIONS, key=len, reverse=True)) + r")\.", re.IGNORECASE)
_PUNCT_EDGE = re.compile(r"^[^\w']+|[^\w']+$")


def speech_text(text: str) -> str:
    """Tekst zdania -> tekst do syntezy (jak speechText() aplikacji + kropki skrótów)."""
    s = text.replace("_", "").replace("--", " — ")
    s = _ABBR_RE.sub(lambda m: m.group(1), s)
    return re.sub(r"\s+", " ", s).strip()


def token_word(tok: dict) -> str:
    """Wyraz tokenu do fonemizacji pojedynczej (bez interpunkcji na brzegach, bez `_`)."""
    w = str(tok.get("t", "")).replace("_", "")
    w = _PUNCT_EDGE.sub("", w).strip("'")
    return w


# --- homografy ----------------------------------------------------------------------------------------------------------
# Wymowy w alfabecie fonemów Kokoro (espeak en-us + akcent). Reguła: `read` jako czasownik w narracji (książki są w czasie
# przeszłym) = ɹˈɛd, chyba że stoi po słowie wymuszającym bezokolicznik/teraźniejszość (to, will, can, do, ...).
_PRESENT_TRIGGERS = {"to", "will", "would", "shall", "should", "can", "could", "may", "might", "must", "do", "does", "don't",
                     "doesn't", "i'll", "you'll", "we'll", "they'll", "he'll", "she'll", "let", "let's", "cannot", "can't",
                     "won't", "wouldn't", "couldn't", "shouldn't", "mustn't", "i", "you", "we", "they"}
HOMOGRAPH_PAST = {"read": "ɹˈɛd"}


def homograph_overrides(tokens: list[dict]) -> dict[int, str]:
    """{indeks tokenu: fonemy} dla wyrazów, których wymowę espeak zgaduje źle."""
    out: dict[int, str] = {}
    for i, t in enumerate(tokens):
        w = token_word(t).lower()
        if w not in HOMOGRAPH_PAST or (t.get("upos") not in (None, "VERB", "AUX")):
            continue
        prev = [token_word(tokens[j]).lower() for j in range(max(0, i - 2), i)]
        if prev and prev[-1] in _PRESENT_TRIGGERS:
            continue
        if len(prev) == 2 and prev[-2] in ("to", "will", "would", "can", "could", "must") and prev[-1] in ("not", "never", "always"):
            continue
        out[i] = HOMOGRAPH_PAST[w]
    return out


# --- dopasowanie fonemów zdania do tokenów ------------------------------------------------------------------------------
STRESS = "ˈˌ"
PUNCT = set(";:,.!?¡¿—…\"«»“”()[]-–'’ ")


def _is_phone(c: str) -> bool:
    return c not in PUNCT and c not in STRESS and not c.isspace()


def label_phonemes(sentence_ph: str, word_ph: list[str]) -> tuple[list[int | None], float]:
    """Etykieta (indeks tokenu) dla każdego znaku fonemów zdania; interpunkcja/spacje = None.

    Fonemy całego zdania (espeak skleja wyrazy: „was a” -> wʌzɐ, zmienia słabe formy) porównujemy z konkatenacją fonemów
    pojedynczych wyrazów, bez akcentów. Zwraca też podobieństwo (0..1) jako miarę jakości dopasowania.
    """
    a_chars: list[str] = []
    a_lab: list[int] = []
    for wi, ph in enumerate(word_ph):
        for c in ph:
            if _is_phone(c):
                a_chars.append(c)
                a_lab.append(wi)
    b_idx = [i for i, c in enumerate(sentence_ph) if _is_phone(c)]
    b_chars = [sentence_ph[i] for i in b_idx]
    labels: list[int | None] = [None] * len(sentence_ph)
    if not a_chars or not b_chars:
        return labels, 0.0
    sm = difflib.SequenceMatcher(None, a_chars, b_chars, autojunk=False)
    blab: list[int | None] = [None] * len(b_chars)
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op in ("equal", "replace"):
            for j in range(j1, j2):
                i = i1 + (j - j1) * (i2 - i1) // (j2 - j1)
                blab[j] = a_lab[min(i, i2 - 1)]
        # insert: fonem bez odpowiednika w wyrazach -> etykieta sąsiada (niżej); delete: nic do zrobienia
    last = None
    for j in range(len(blab)):  # wstawki -> poprzedni wyraz; początek -> następny
        if blab[j] is None:
            blab[j] = last
        else:
            last = blab[j] = max(blab[j], last) if last is not None else blab[j]  # monotoniczność
    nxt = None
    for j in range(len(blab) - 1, -1, -1):
        if blab[j] is None:
            blab[j] = nxt
        else:
            nxt = blab[j]
    for j, i in enumerate(b_idx):
        labels[i] = blab[j]
    for i in range(len(sentence_ph) - 2, -1, -1):  # akcent należy do wyrazu następnego fonemu
        if sentence_ph[i] in STRESS and labels[i + 1] is not None:
            labels[i] = labels[i + 1]
    return labels, sm.ratio()


def apply_overrides(sentence_ph: str, labels: list[int | None], overrides: dict[int, str]) -> tuple[str, list[int | None]]:
    """Podmienia fonemy wskazanych tokenów (homografy); interpunkcja i spacje zostają."""
    if not overrides:
        return sentence_ph, labels
    out_c: list[str] = []
    out_l: list[int | None] = []
    done: set[int] = set()
    for c, lab in zip(sentence_ph, labels):
        if lab in overrides and (_is_phone(c) or c in STRESS):
            if lab not in done:
                done.add(lab)
                out_c.extend(overrides[lab])
                out_l.extend([lab] * len(overrides[lab]))
            continue
        out_c.append(c)
        out_l.append(lab)
    return "".join(out_c), out_l


def match_timings(chars: str, timed: list[tuple[str, float, float]]) -> list[tuple[float, float] | None]:
    """Czas każdego znaku `chars` z listy (fonem, start, koniec) syntezatora — ta lista to podciąg `chars` (kokoro-onnx
    gubi tylko spacje na granicach okien i znaki spoza słownika)."""
    out: list[tuple[float, float] | None] = [None] * len(chars)
    i = 0
    for ph, s, e in timed:
        j = i
        while j < len(chars) and chars[j] != ph:
            j += 1
        if j == len(chars):
            continue  # fonem bez pary (nie powinno się zdarzyć) — pomijamy, nie przesuwamy wskaźnika
        out[j] = (s, e)
        i = j + 1
    return out


def word_times(labels: list[int | None], times: list[tuple[float, float] | None], n_tokens: int,
               ) -> tuple[list[list[float]], int]:
    """[[ti, start, end]] dla KAŻDEGO tokenu (sekundy od początku audio syntezy) + liczba tokenów bez własnych fonemów
    (np. czysta interpunkcja albo wyraz wchłonięty przez sąsiada: dostają odcinek zerowy na granicy sąsiadów)."""
    span: list[list[float] | None] = [None] * n_tokens
    for lab, t in zip(labels, times):
        if lab is None or t is None or not (0 <= lab < n_tokens):
            continue
        cur = span[lab]
        if cur is None:
            span[lab] = [t[0], t[1]]
        else:
            cur[0] = min(cur[0], t[0])
            cur[1] = max(cur[1], t[1])
    missing = sum(1 for s in span if s is None)
    out: list[list[float]] = []
    prev_end = 0.0
    for ti in range(n_tokens):
        s = span[ti]
        if s is None:
            nxt = next((span[k][0] for k in range(ti + 1, n_tokens) if span[k] is not None), None)
            at = prev_end if nxt is None else min(prev_end, nxt)
            s = [at, at]
        s = [max(s[0], 0.0), max(s[1], s[0])]
        out.append([ti, s[0], s[1]])
        prev_end = s[1]
    return out, missing


# --- MP3 ----------------------------------------------------------------------------------------------------------------
def ffmpeg_bin() -> str:
    b = shutil.which("ffmpeg")
    if not b:
        raise RuntimeError("brak ffmpeg w PATH i brak bibliotek MP3 (python -m eg_pipeline.audio_build mp3libs)")
    return b


def mp3_backend() -> str:
    """`lame` (ctypes: libmp3lame + libmpg123, bez ffmpeg; domyślnie, gdy biblioteki są) albo `ffmpeg`.
    EG_MP3_BACKEND=lame|ffmpeg wymusza. Oba dają te same bajty MP3 (mp3codec.py, test zgodności)."""
    want = os.environ.get("EG_MP3_BACKEND", "").strip().lower()
    if want in ("lame", "ffmpeg"):
        return want
    from . import mp3codec

    return "lame" if mp3codec.available() else "ffmpeg"


def encode_mp3(samples) -> bytes:
    """float32 mono 24 kHz -> MP3 CBR 32k (bez ID3/Xing/rezerwuaru). Długość = wielokrotność ramki 96 B."""
    import numpy as np

    if mp3_backend() == "lame":
        from . import mp3codec

        data = mp3codec.encode(np.asarray(samples, dtype=np.float32), BITRATE // 1000)
        check_frames(data)
        return data
    pcm = np.ascontiguousarray(samples, dtype="<f4").tobytes()
    p = subprocess.run([ffmpeg_bin(), "-hide_banner", "-loglevel", "error", "-f", "f32le", "-ar", str(SAMPLE_RATE), "-ac", "1",
                        "-i", "pipe:0", *FFMPEG_ENCODE, "pipe:1"], input=pcm, capture_output=True, check=False)
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg (kodowanie): {p.stderr.decode(errors='replace')[-400:]}")
    check_frames(p.stdout)
    return p.stdout


def decode_mp3(data: bytes):
    """MP3 -> float32 mono 24 kHz (mpg123 albo ffmpeg, bez przycinania opóźnienia — jak dekoder bez nagłówka LAME)."""
    import numpy as np

    if mp3_backend() == "lame":
        from . import mp3codec

        return mp3codec.decode(data)
    p = subprocess.run([ffmpeg_bin(), "-hide_banner", "-loglevel", "error", "-f", "mp3", "-i", "pipe:0", "-f", "f32le", "-ac", "1",
                        "-ar", str(SAMPLE_RATE), "pipe:1"], input=data, capture_output=True, check=False)
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg (dekodowanie): {p.stderr.decode(errors='replace')[-400:]}")
    return np.frombuffer(p.stdout, dtype="<f4")


def check_frames(data: bytes) -> int:
    """Sprawdza, że dane to same ramki MPEG-2 Layer III 32 kbps 24 kHz mono po 96 B, bez rezerwuaru
    (main_data_begin = 0 w każdej ramce). Zwraca liczbę ramek."""
    if not data or len(data) % FRAME_BYTES:
        raise ValueError(f"MP3: długość {len(data)} B nie jest wielokrotnością ramki {FRAME_BYTES} B")
    for off in range(0, len(data), FRAME_BYTES):
        h = data[off:off + 4]
        # 0xFFF3 = sync + MPEG-2 + Layer III + bez CRC; 0x44 = 32 kbps (indeks 4) + 24 kHz (indeks 1) + bez paddingu
        if h[0] != 0xFF or h[1] != 0xF3 or h[2] != 0x44 or (h[3] >> 6) != 3:
            raise ValueError(f"MP3: nieoczekiwany nagłówek ramki w bajcie {off}: {h.hex()}")
        if data[off + 4] != 0:  # MPEG-2 mono: pierwsze 8 bitów side info = main_data_begin
            raise ValueError(f"MP3: ramka w bajcie {off} korzysta z rezerwuaru bitów")
    return len(data) // FRAME_BYTES


def frames_duration(nbytes: int) -> float:
    return nbytes // FRAME_BYTES * FRAME_SAMPLES / SAMPLE_RATE


def measure_encoder_delay() -> int:
    """Opóźnienie (próbki) między wejściem kodera a wyjściem dekodera (mpg123/ffmpeg — oba 1105): impuls w znanym miejscu."""
    import numpy as np

    x = np.zeros(SAMPLE_RATE // 4, dtype=np.float32)
    pos = 1000
    x[pos] = 0.9
    y = decode_mp3(encode_mp3(x))
    return int(np.argmax(np.abs(y))) - pos


# --- modele -------------------------------------------------------------------------------------------------------------
def models_dir() -> Path:
    return Path(os.environ.get("EG_AUDIO_MODELS") or Path.home() / ".cache" / "eg-kokoro").expanduser()


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_models(d: Path | None = None, verify: bool = True) -> tuple[Path, Path]:
    d = Path(d).expanduser() if d else models_dir()
    d.mkdir(parents=True, exist_ok=True)
    paths = []
    for spec in (MODEL, VOICES):
        p = d / spec["file"]
        if not p.exists() or p.stat().st_size != spec["bytes"]:
            log(f"[audio] pobieram {spec['file']} ({spec['bytes'] / 1e6:.0f} MB)")
            tmp = p.with_suffix(p.suffix + ".part")
            for attempt in range(4):
                try:
                    req = urllib.request.Request(spec["url"], headers={"User-Agent": "eg-pipeline"})
                    with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "wb") as fh:
                        shutil.copyfileobj(r, fh, 1 << 20)
                    break
                except OSError as e:
                    if attempt == 3:
                        raise RuntimeError(f"pobieranie {spec['url']}: {e}") from e
                    time.sleep(3 + 5 * attempt)
            tmp.replace(p)
        if verify:
            got = _sha256(p)
            if got != spec["sha256"]:
                p.unlink(missing_ok=True)
                raise RuntimeError(f"{spec['file']}: sha256 {got} ≠ {spec['sha256']}")
        paths.append(p)
    return paths[0], paths[1]


# --- silnik -------------------------------------------------------------------------------------------------------------
def cpu_count() -> int:
    try:
        return max(1, len(os.sched_getaffinity(0)))
    except (AttributeError, OSError):
        return max(1, os.cpu_count() or 1)


def audio_procs() -> int:
    """Liczba procesów syntezy w jobie: EG_AUDIO_PROCS albo liczba rdzeni (2 vCPU runnera -> 2)."""
    raw = (os.environ.get("EG_AUDIO_PROCS") or "").strip()
    return max(1, int(raw)) if raw else cpu_count()


def ort_threads() -> int:
    """Wątki onnxruntime na proces: EG_AUDIO_ORT_THREADS, domyślnie 1. Stała liczba wątków = deterministyczne sumy
    w ORT, więc bajty MP3 i czasy wyrazów nie zależą od liczby procesów ani rdzeni runnera."""
    raw = (os.environ.get("EG_AUDIO_ORT_THREADS") or "").strip()
    return max(0, int(raw)) if raw else 1


class Engine:
    """Proces rezydentny: model ładowany raz na job (w trybie puli: raz na proces roboczy)."""

    def __init__(self, model_path: Path, voices_path: Path, voice: str = DEFAULT_VOICE, threads: int | None = None) -> None:
        """`threads` = intra_op_num_threads sesji onnxruntime (None = ort_threads(); 0 = domyślne ORT)."""
        import onnxruntime as ort
        from kokoro_onnx import Kokoro

        threads = ort_threads() if threads is None else threads
        so = ort.SessionOptions()
        if threads > 0:
            so.intra_op_num_threads = threads
            so.inter_op_num_threads = 1
        sess = ort.InferenceSession(str(model_path), so, providers=["CPUExecutionProvider"])
        self.k = Kokoro.from_session(sess, str(voices_path))
        self.threads = threads
        outs = [o.name for o in self.k.sess.get_outputs()]
        if len(outs) < 2:
            raise RuntimeError(f"model bez wyjścia durations (wyjścia: {outs}) — potrzebny eksport timestamped")
        self.k.has_timings = True  # kokoro-onnx szuka wyjścia „duration”; eksport onnx-community nazywa je „durations”
        if voice not in self.k.voices:
            raise ValueError(f"nieznany głos {voice!r}")
        self.voice = voice
        self.vocab = self.k.tokenizer.vocab

    def phonemize_sentence(self, text: str) -> str:
        return " ".join(self.k.tokenizer.phonemize(text, "en-us").split())

    def phonemize_words(self, words: list[str]) -> list[str]:
        """Fonemy pojedynczych wyrazów, jedno wywołanie espeak; puste wejście -> ''."""
        import phonemizer
        from kokoro_onnx.tokenizer import _espeak_lock

        idx = [i for i, w in enumerate(words) if w]
        out = [""] * len(words)
        if not idx:
            return out
        with _espeak_lock:
            res = phonemizer.phonemize([words[i] for i in idx], "en-us", preserve_punctuation=False, with_stress=True)
        if len(res) != len(idx):  # phonemizer pomija wejścia dające pusty wynik — wtedy wyraz po wyrazie
            with _espeak_lock:
                res = [phonemizer.phonemize(words[i], "en-us", preserve_punctuation=False, with_stress=True) for i in idx]
        for i, r in zip(idx, res):
            out[i] = "".join(c for c in r if c in self.vocab).strip()
        return out

    def synth(self, phonemes: str):
        audio, sr, timings = self.k.create_timed(phonemes, self.voice, speed=SPEED, is_phonemes=True)
        if sr != SAMPLE_RATE:
            raise RuntimeError(f"Kokoro: częstotliwość {sr} ≠ {SAMPLE_RATE}")
        return audio, [(t.phoneme, t.start, t.end) for t in timings]


SNAP_FIRST_S = 0.12
QUIET_DB = -35.0  # ramka 10 ms ciszej niż szczyt zdania o tyle = cisza (przycinanie brzegów wyrazów)


def tighten(words: list[list[float]], audio, sr: int = SAMPLE_RATE, frame_s: float = 0.01) -> list[list[float]]:
    """Zwęża [start, end] wyrazów do części głośnej: czas fonemu ostatniego przed interpunkcją obejmuje też pauzę, którą
    Kokoro/kokoro-onnx dokłada po znaku — bez tego podświetlenie i wycięcie wyrazu ciągnęłyby się przez ciszę.
    Tylko zwęża (nigdy nie poszerza); wyraz bez głośnych ramek zostaje bez zmian."""
    import numpy as np

    f = max(1, int(frame_s * sr))
    n = len(audio) // f
    if n == 0:
        return words
    rms = np.sqrt((np.asarray(audio[: n * f], dtype=np.float32).reshape(n, f) ** 2).mean(1))
    loud = rms > float(rms.max()) * 10 ** (QUIET_DB / 20)
    out = []
    for ti, a, b in words:
        i0, i1 = int(a / frame_s), min(n, int(np.ceil(b / frame_s)))
        idx = np.nonzero(loud[i0:i1])[0]
        if len(idx) and b > a:
            na, nb = max(a, (i0 + idx[0]) * frame_s), min(b, (i0 + idx[-1] + 1) * frame_s)
            if nb > na:
                a, b = na, nb
        out.append([ti, a, b])
    # początek mowy: czasy z `durations` bywają o kilkadziesiąt ms spóźnione względem pierwszego głośnego dźwięku —
    # pierwszy wyraz zaczynamy od początku mowy (gdy jest nie dalej niż SNAP_FIRST_S przed nim)
    first = next((w for w in out if w[2] > w[1]), None)
    if first is not None and loud.any():
        onset = int(np.argmax(loud)) * frame_s
        if onset < first[1] and first[1] - onset <= SNAP_FIRST_S:
            first[1] = onset
    return out


@dataclass
class SentenceAudio:
    mp3: bytes
    words: list[list[float]] | None  # czasy od początku audio syntezy (bez opóźnienia kodera)
    phonemes: str = ""
    quality: dict = field(default_factory=dict)


MIN_RATIO = 0.55  # podobieństwo fonemów zdania i wyrazów poniżej -> words: null
MAX_MISSING = 0.2  # odsetek tokenów bez własnych fonemów powyżej -> words: null


def synth_sentence(engine: Engine, sentence: dict) -> tuple[object, list[list[float]] | None, str, dict]:
    import numpy as np

    tokens = sentence.get("tokens") or []
    ph = engine.phonemize_sentence(speech_text(sentence["text"]))
    if not ph:
        raise RuntimeError(f"{sentence.get('sentence_id')}: brak fonemów")
    wph = engine.phonemize_words([token_word(t) for t in tokens])
    labels, ratio = label_phonemes(ph, wph)
    ph2, labels2 = apply_overrides(ph, labels, homograph_overrides(tokens))
    audio, timed = engine.synth(ph2)
    times = match_timings(ph2, timed)
    words, missing = word_times(labels2, times, len(tokens))
    content = sum(1 for w in wph if w)
    q = {"ratio": round(ratio, 3), "missing": missing, "tokens": len(tokens)}
    if not tokens or ratio < MIN_RATIO or missing > max(1, MAX_MISSING * max(content, 1)):
        words = None
    else:
        words = tighten(words, audio)
    audio = np.concatenate([np.asarray(audio, dtype=np.float32), np.zeros(int(TAIL_SILENCE_S * SAMPLE_RATE), dtype=np.float32)])
    return audio, words, ph2, q


# --- pula procesów syntezy ----------------------------------------------------------------------------------------------
_W: dict = {}  # stan procesu roboczego: silnik i czas ładowania modelu


def _engine_factory(model_path: str, voices_path: str, voice: str, threads: int) -> "Engine":
    return Engine(Path(model_path), Path(voices_path), voice, threads)


def _worker_init(factory, args: tuple) -> None:
    t0 = time.time()
    _W["engine"] = factory(*args)
    _W["load_s"] = time.time() - t0


def store_sentence(cache_dir: Path, key: str, audio, words, ph, q) -> None:
    """Zdanie do cache: MP3 + JSON (words, fonemy, jakość); .mp3 przez .part -> atomowo."""
    mp3 = encode_mp3(audio)
    (cache_dir / f"{key}.json").write_text(json.dumps({"words": words, "phonemes": ph, "q": q}, ensure_ascii=False))
    tmp = cache_dir / f"{key}.mp3.part"
    tmp.write_bytes(mp3)
    tmp.replace(cache_dir / f"{key}.mp3")


def _worker_sentence(cache_dir: str, key: str, sentence: dict) -> dict:
    """Synteza + kodowanie + zapis do cache w procesie roboczym (zdania są niezależne: wynik nie zależy od procesu)."""
    import resource

    a = time.time()
    audio, words, ph, q = synth_sentence(_W["engine"], sentence)
    synth = time.time() - a
    store_sentence(Path(cache_dir), key, audio, words, ph, q)
    return {"key": key, "synth_s": synth, "pid": os.getpid(), "load_s": _W["load_s"],
            "rss_mb": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024}


class SynthPool:
    """N procesów roboczych (spawn), w każdym własny silnik (model ładowany raz na proces, ORT z `ort_threads()` wątkami).
    Proces startuje leniwie (przy pierwszym zdaniu do syntezy) — batch w całości z cache nie ładuje modelu ani razu.
    `factory(*args)` musi dać się zserializować (funkcja modułu); domyślnie Engine z plików modelu."""

    def __init__(self, procs: int, factory=None, args: tuple = ()) -> None:
        self.procs = max(1, int(procs))
        self.factory = factory or _engine_factory
        self.args = args
        self._ex: ProcessPoolExecutor | None = None

    @classmethod
    def for_models(cls, procs: int, model_path: Path, voices_path: Path, voice: str, threads: int | None = None):
        return cls(procs, _engine_factory, (str(model_path), str(voices_path), voice, ort_threads() if threads is None else threads))

    def submit(self, cache_dir: Path, key: str, sentence: dict):
        if self._ex is None:
            self._ex = ProcessPoolExecutor(max_workers=self.procs, mp_context=multiprocessing.get_context("spawn"),
                                           initializer=_worker_init, initargs=(self.factory, self.args))
        return self._ex.submit(_worker_sentence, str(cache_dir), key, sentence)

    def close(self) -> None:
        if self._ex is not None:
            self._ex.shutdown(wait=True, cancel_futures=True)
            self._ex = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def _build_pool(pool: SynthPool, sents: list[dict], todo: list[int], keys: list[str], cache_dir: Path,
                deadline: float | None, stats: dict) -> None:
    """Zdania `todo` przez pulę: najdłuższe pierwsze (krótszy czas całości), w locie najwyżej 2 × procesy (limit czasu
    sprawdzany przed wysłaniem kolejnego). Kolejność w pliku nie zależy od kolejności syntezy — składanie idzie z cache
    w kolejności batcha."""
    from concurrent.futures import FIRST_COMPLETED, wait

    order = sorted(todo, key=lambda i: (-len(speech_text(sents[i]["text"])), i))
    inflight: set = set()
    workers: dict[int, dict] = {}
    done = 0

    def collect(fs) -> None:
        nonlocal done
        for f in fs:
            r = f.result()  # wyjątek procesu roboczego -> tutaj (zdania gotowe wcześniej zostają w cache)
            done += 1
            stats["synth_s"] += r["synth_s"]
            w = workers.setdefault(r["pid"], {"load_s": round(r["load_s"], 1), "sentences": 0, "rss_mb": 0})
            w["sentences"] += 1
            w["rss_mb"] = max(w["rss_mb"], round(r["rss_mb"]))

    try:
        for i in order:
            if deadline and time.time() > deadline:
                wait(inflight)
                collect(inflight)
                inflight = set()
                raise DeadlineReached(f"limit czasu: gotowe {done + stats['cached']}/{len(sents)} zdań (zapisane w cache)")
            if len(inflight) >= 2 * pool.procs:
                fin, inflight = wait(inflight, return_when=FIRST_COMPLETED)
                collect(fin)
            inflight.add(pool.submit(cache_dir, keys[i], sents[i]))
        fin, _ = wait(inflight)
        inflight = set()
        collect(fin)
    finally:
        for f in inflight:
            f.cancel()
        stats["procs"] = pool.procs
        if workers:
            stats["workers"] = list(workers.values())


# --- batch --------------------------------------------------------------------------------------------------------------
def sentences_of(batch: dict) -> list[dict]:
    return [s for ch in batch.get("chapters") or [] for s in ch.get("sentences") or []]


def sentence_key(sentence: dict, voice: str) -> str:
    tokens = [t.get("t") for t in sentence.get("tokens") or []]
    raw = json.dumps({"v": AUDIO_VERSION, "model": MODEL["id"], "voices": VOICES["id"], "voice": voice, "speed": SPEED,
                      "enc": FFMPEG_ENCODE, "tail": TAIL_SILENCE_S, "text": sentence["text"], "tokens": tokens,
                      "upos": [t.get("upos") for t in sentence.get("tokens") or []]}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode()).hexdigest()


def cache_root() -> Path:
    return Path(os.environ.get("EG_AUDIO_CACHE") or Path.home() / ".cache" / "eg-audio" / "sent").expanduser()


class DeadlineReached(Exception):
    pass


class MissingSentences(RuntimeError):
    """Scalanie (bez silnika): części zdań brak w cache — np. shard przerwany limitem czasu albo nieudany."""


# --- shardy (równoległa synteza jednego batcha na kilku runnerach) --------------------------------------------------------
SHARD_CHARS = 5000  # ~2,5–3,5 min syntezy na runnerze 2 vCPU (zmierzone 04.12.2026: 23–41 ms na znak tekstu)
MAX_SHARDS = 6


def shard_count(batch: dict, shard_chars: int = SHARD_CHARS, max_shards: int = MAX_SHARDS) -> int:
    """Liczba shardów batcha: proporcjonalnie do długości tekstu (czas syntezy rośnie z liczbą znaków)."""
    chars = sum(len(speech_text(s["text"])) for s in sentences_of(batch))
    return max(1, min(max_shards, len(sentences_of(batch)), -(-chars // max(1, shard_chars))))


def assign_shards(sents: list[dict], shards: int) -> list[int]:
    """Shard każdego zdania: zachłannie najdłuższe zdanie do najmniej obciążonego shardu (LPT) — wyrównany czas shardów.
    Deterministyczne (remis: niższy indeks), więc każdy job macierzy liczy ten sam podział niezależnie."""
    load = [0] * max(1, shards)
    out = [0] * len(sents)
    for i in sorted(range(len(sents)), key=lambda i: (-len(speech_text(sents[i]["text"])), i)):
        k = min(range(len(load)), key=lambda j: (load[j], j))
        out[i] = k
        load[k] += len(speech_text(sents[i]["text"])) + 20  # +20: stały koszt zdania (espeak, kodowanie)
    return out


def window_indices(sents: list[dict], from_sid: str, k: int) -> list[int]:
    """Szybki start: indeksy K zdań batcha od zdania `from_sid` (miejsce czytelnika). Pusta lista = sid spoza batcha."""
    ids = [s["sentence_id"] for s in sents]
    if from_sid not in ids or k < 1:
        return []
    i = ids.index(from_sid)
    return list(range(i, min(len(sents), i + k)))


def build_batch(batch: dict, num: int | str, n: int, engine: "Engine | SynthPool | None", voice: str, cache_dir: Path | None = None,
                delay_samples: int | None = None, deadline: float | None = None,
                select: set[int] | None = None, window: list[int] | None = None) -> tuple[bytes, dict, dict]:
    """`window` (kolejne indeksy zdań) = szybki start: synteza i złożenie TYLKO tych zdań, metadane z `partial: true`
    (wycinki od 0, lista sid = podciąg batcha) — tymczasowy plik bNNN.mp3, który scalanie podmienia na pełny.
    `select` (indeksy zdań) = tryb shardu: syntetyzuje tylko te zdania do cache i zwraca (b"", {}, raport) bez składania
    pliku. Scalanie = wywołanie bez silnika (engine=None) po zebraniu cache wszystkich shardów (brak zdania ->
    MissingSentences). Złożony plik i metadane są te same co przy syntezie w jednym jobie (zdania są niezależne).
    Zwraca (bajty pliku bNNN.mp3, metadane audio/NNN.json, raport). Zdania z cache nie są syntetyzowane ponownie.
    `deadline` (time.time()) — po jego przekroczeniu DeadlineReached (gotowe zdania zostają w cache).
    `engine` = Engine (synteza w tym procesie), SynthPool (N procesów roboczych; kolejność i bajty jak przy Engine) albo None."""
    cache_dir = (Path(cache_dir).expanduser() if cache_dir else cache_root()) / voice
    cache_dir.mkdir(parents=True, exist_ok=True)
    sents = sentences_of(batch)
    if not sents:
        raise ValueError("batch bez zdań")
    delay = measure_encoder_delay() if delay_samples is None else delay_samples
    t0 = time.time()
    stats = {"sentences": len(sents), "cached": 0, "synth_s": 0.0, "audio_s": 0.0, "words_null": 0, "low_ratio": []}
    pending: dict[str, object] = {}
    keys = [sentence_key(s, voice) for s in sents]
    if isinstance(engine, SynthPool):
        todo = []
        for si, key in enumerate(keys):
            if (select is not None and si not in select) or (window is not None and si not in window):
                continue
            if (cache_dir / f"{key}.mp3").exists() and (cache_dir / f"{key}.json").exists():
                stats["cached"] += 1
            else:
                todo.append(si)
        try:
            _build_pool(engine, sents, todo, keys, cache_dir, deadline, stats)
            engine = None  # niżej tylko składanie z cache
        except BrokenProcessPool as e:
            # proces roboczy zabity (np. OOM przy N modelach w RAM): gotowe zdania są w cache, resztę robi ten proces
            # (1 model; pamięć procesów roboczych już zwolniona) — wynik ten sam, bo zdania są niezależne
            log(f"[audio] pula procesów przerwana ({e}) — dokańczam w jednym procesie")
            engine.close()
            stats["pool_broken"] = True
            engine = engine.factory(*engine.args)
    pool = ThreadPoolExecutor(max_workers=1)  # kodowanie MP3 równolegle z syntezą następnego zdania

    def store(key: str, audio, words, ph, q):
        store_sentence(cache_dir, key, audio, words, ph, q)

    try:
        for si, s in enumerate(sents):
            key = keys[si]
            if (select is not None and si not in select) or (window is not None and si not in window):
                continue
            if (cache_dir / f"{key}.mp3").exists() and (cache_dir / f"{key}.json").exists():
                if "procs" not in stats:
                    stats["cached"] += 1
                continue
            if deadline and time.time() > deadline:
                raise DeadlineReached(f"limit czasu: gotowe {si}/{len(sents)} zdań (zapisane w cache)")
            if engine is None:
                missing = [x["sentence_id"] for x in sents if not (cache_dir / f"{sentence_key(x, voice)}.mp3").exists()]
                raise MissingSentences(f"brak {len(missing)}/{len(sents)} zdań w cache (np. {missing[:3]})")
            a = time.time()
            audio, words, ph, q = synth_sentence(engine, s)
            stats["synth_s"] += time.time() - a
            pending[key] = pool.submit(store, key, audio, words, ph, q)
            if len(pending) > 2:
                for k in list(pending)[:-2]:
                    pending.pop(k).result()
        for f in pending.values():
            f.result()
    finally:
        pool.shutdown(wait=True)

    if select is not None:
        stats["sentences"] = len(select)
        stats["synth_s"] = round(stats["synth_s"], 1)
        stats["wall_s"] = round(time.time() - t0, 1)
        return b"", {}, stats

    parts: list[bytes] = []
    out_sents: list[dict] = []
    pos = 0
    dsec = delay / SAMPLE_RATE
    use = [i for i in range(len(sents)) if window is None or i in window]
    for s, key in ((sents[i], keys[i]) for i in use):
        mp3 = (cache_dir / f"{key}.mp3").read_bytes()
        info = json.loads((cache_dir / f"{key}.json").read_text())
        check_frames(mp3)
        dur = frames_duration(len(mp3))
        words = info.get("words")
        if words is not None:
            words = [[int(w[0]), round(min(w[1] + dsec, dur), 3), round(min(w[2] + dsec, dur), 3)] for w in words]
        else:
            stats["words_null"] += 1
        q = info.get("q") or {}
        if q.get("ratio", 1) < 0.8:
            stats["low_ratio"].append([s["sentence_id"], q.get("ratio")])
        out_sents.append({"sid": s["sentence_id"], "b0": pos, "b1": pos + len(mp3), "dur": round(dur, 3), "words": words})
        parts.append(mp3)
        pos += len(mp3)
        stats["audio_s"] += dur
    data = b"".join(parts)
    meta = {"v": 1, "book": str(num), "n": int(n), "voice": voice, "format": "mp3", "bitrate": BITRATE,
            "sample_rate": SAMPLE_RATE, "bytes": len(data), "asset": asset_name(n), "release": release_tag(num),
            "sentences": out_sents, "created": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "encoder_delay": round(dsec, 6), "engine": {"model": MODEL["id"], "speed": SPEED, "audio_version": AUDIO_VERSION}}
    if window is not None:
        meta["partial"] = True  # rozszerzenie kontraktu (szybki start): brak pola / false = plik pełny
        stats["sentences"] = len(use)
    stats["synth_s"] = round(stats["synth_s"], 1)
    stats["audio_s"] = round(stats["audio_s"], 1)
    stats["wall_s"] = round(time.time() - t0, 1)
    stats["bytes"] = len(data)
    stats["encoder_delay_samples"] = delay
    return data, meta, stats


# --- walidacja metadanych i pliku ---------------------------------------------------------------------------------------
META_KEYS = {"v", "book", "n", "voice", "format", "bitrate", "sample_rate", "bytes", "asset", "release", "sentences", "created"}
SID_RE = re.compile(r"^g[1-9][0-9]*:c[0-9]{2,}:s[0-9]{4,}$")


def validate_meta(meta: dict, batch: dict | None = None) -> list[str]:
    """Zgodność z KONTRAKTEM-AUDIO (pola wymagane; dodatkowe: encoder_delay, engine). Pusta lista = OK."""
    err: list[str] = []
    miss = META_KEYS - set(meta)
    if miss:
        err.append(f"brak pól: {sorted(miss)}")
        return err
    if meta["v"] != 1 or meta["format"] != "mp3" or meta["bitrate"] != BITRATE or meta["sample_rate"] != SAMPLE_RATE:
        err.append("v/format/bitrate/sample_rate niezgodne z kontraktem")
    if not isinstance(meta["book"], str) or not meta["book"].isdigit():
        err.append("book: numer jako tekst")
    if meta["asset"] != asset_name(meta["n"]) or meta["release"] != release_tag(meta["book"]):
        err.append("asset/release niezgodne z n/book")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", str(meta["created"])):
        err.append("created: ISO 8601 UTC")
    pos = 0
    toks = {s["sentence_id"]: len(s.get("tokens") or []) for s in sentences_of(batch)} if batch else None
    sids = [s.get("sid") for s in meta["sentences"]]
    if toks is not None and meta.get("partial"):
        order = list(toks)
        i0 = order.index(sids[0]) if sids and sids[0] in order else -1
        if i0 < 0 or order[i0:i0 + len(sids)] != sids:
            err.append("sentences (partial): nie jest ciągłym fragmentem batcha")
    elif toks is not None and sids != list(toks):
        err.append("sentences: inna lista/kolejność sid niż w batchu")
    for i, s in enumerate(meta["sentences"]):
        p = f"sentences[{i}]"
        if set(s) != {"sid", "b0", "b1", "dur", "words"}:
            err.append(f"{p}: pola sid,b0,b1,dur,words")
            continue
        if not SID_RE.match(str(s["sid"])):
            err.append(f"{p}.sid")
        if s["b0"] != pos or s["b1"] <= s["b0"] or (s["b1"] - s["b0"]) % FRAME_BYTES:
            err.append(f"{p}: b0/b1 nieciągłe albo nie na granicy ramki")
        pos = s["b1"]
        if abs(s["dur"] - frames_duration(s["b1"] - s["b0"])) > 0.0011:
            err.append(f"{p}.dur ≠ ramki × 576 / 24000")
        w = s["words"]
        if w is None:
            continue
        if toks is not None and len(w) != toks.get(s["sid"], -1):
            err.append(f"{p}.words: {len(w)} wpisów ≠ {toks.get(s['sid'])} tokenów")
        last = 0.0
        for k, e in enumerate(w):
            if not (isinstance(e, list) and len(e) == 3 and e[0] == k and 0 <= e[1] <= e[2] <= s["dur"] + 1e-6):
                err.append(f"{p}.words[{k}]: [ti, start, end] w granicach zdania")
                break
            if e[1] + 1e-6 < last - 0.05:
                err.append(f"{p}.words[{k}]: czasy cofają się")
                break
            last = max(last, e[1])
    if pos != meta["bytes"]:
        err.append(f"bytes {meta['bytes']} ≠ suma wycinków {pos}")
    return err


PRE_ONSET_TOLERANCE_S = 0.06  # głośna mowa wcześniej niż tyle przed pierwszym wyrazem = błąd czasów


def verify_audio(data: bytes, meta: dict) -> dict:
    """Każdy wycinek b0..b1 dekodowany SAMODZIELNIE (ffmpeg): liczba próbek = ramki × 576, niecisza, mowa po opóźnieniu."""
    import numpy as np

    check_frames(data)
    bad: list[str] = []
    peaks = []
    for s in meta["sentences"]:
        y = decode_mp3(data[s["b0"]:s["b1"]])
        exp = (s["b1"] - s["b0"]) // FRAME_BYTES * FRAME_SAMPLES
        if len(y) != exp:
            bad.append(f"{s['sid']}: {len(y)} próbek ≠ {exp}")
            continue
        peak = float(np.abs(y).max()) if len(y) else 0.0
        peaks.append(peak)
        if peak < 0.02:
            bad.append(f"{s['sid']}: cisza")
        if s["words"]:
            first = s["words"][0][1]
            pre = y[: int(max(first - PRE_ONSET_TOLERANCE_S, 0) * SAMPLE_RATE)]
            if len(pre) and float(np.abs(pre).max()) > 0.5 * peak:
                bad.append(f"{s['sid']}: głośny dźwięk przed pierwszym wyrazem")
    whole = decode_mp3(data)
    return {"slices_ok": len(meta["sentences"]) - len(bad), "slices": len(meta["sentences"]), "errors": bad,
            "whole_s": round(len(whole) / SAMPLE_RATE, 3), "sum_dur_s": round(sum(s["dur"] for s in meta["sentences"]), 3),
            "min_peak": round(min(peaks), 3) if peaks else None}


# --- manifest (status audio) --------------------------------------------------------------------------------------------
def audio_updater(ns: list[int], to: str, only_from: tuple[str, ...] | None = None, nbytes: int | None = None,
                  text_hash: str | None = None):
    """Funkcja dla GitHubBranch.update_json: pole `audio` (+ `audio_bytes` przy ready) wskazanych batchy.
    Brak pola = pending. None = nic do zapisu."""
    if to not in AUDIO_STATUSES:
        raise ValueError(f"nieznany status audio: {to}")

    def fn(m: dict | None) -> dict | None:
        if not m or not m.get("batches"):
            return None
        if text_hash and m.get("book", {}).get("text_hash") != text_hash:
            return None
        changed = False
        for b in m["batches"]:
            if b.get("n") not in ns or (only_from is not None and b.get("audio", "pending") not in only_from):
                continue
            before = (b.get("audio"), b.get("audio_bytes"))
            b["audio"] = to
            if to == "ready" and nbytes is not None:
                b["audio_bytes"] = int(nbytes)
            elif to != "ready":
                b.pop("audio_bytes", None)
            changed |= before != (b.get("audio"), b.get("audio_bytes"))
        return m if changed else None
    return fn


def _gh_output(**kw: str) -> None:
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as fh:
            for k, v in kw.items():
                fh.write(f"{k}={v}\n")


def cmd_check(br, num: int, n: int, force: bool) -> int:
    """skip=true, gdy: batch nie ma jeszcze tekstu (status ≠ ready) albo audio już ready (bez --force)."""
    try:
        m, _ = br.get_json(f"books/{num}/manifest.json")
    except (RuntimeError, ValueError) as e:
        log(f"[audio] check: {e} — przetwarzam")
        _gh_output(skip="false", reason="error")
        return 0
    b = next((x for x in (m or {}).get("batches") or [] if x.get("n") == n), None)
    if b is None or b.get("status") != "ready":
        reason = "brak batcha w manifeście" if b is None else f"tekst batcha: {b.get('status')}"
        print(f"[audio] książka {num} batch {n}: {reason} — pomijam (audio dopiero po tekście)")
        _gh_output(skip="true", reason="text-not-ready")
        return 0
    if b.get("audio") == "ready" and not force:
        print(f"[audio] książka {num} batch {n}: audio już ready — pomijam (bez kosztu)")
        _gh_output(skip="true", reason="audio-ready")
        return 0
    print(f"[audio] książka {num} batch {n}: do zrobienia (audio: {b.get('audio', 'pending')})")
    _gh_output(skip="false", reason="todo", text_hash=str((m.get("book") or {}).get("text_hash", "")))
    return 0


def quick_params(raw_book: str, raw_voice: str, raw_target: str) -> tuple[str, str, str]:
    """Walidacja jak w jobie `params` audio.yml (szybki start liczy ją sam, bez czekania na `params`)."""
    num = raw_book.strip().removeprefix("gutenberg:")
    if not re.fullmatch(r"[1-9][0-9]*", num):
        raise ValueError(f"Niepoprawna książka: {raw_book!r}")
    voice = (raw_voice or "").strip() or DEFAULT_VOICE
    if not re.fullmatch(r"[a-z]{2}_[a-z]+", voice):
        raise ValueError(f"Niepoprawny głos: {voice!r}")
    target = (raw_target or "").strip() or "books"
    if not re.fullmatch(r"books[A-Za-z0-9._-]*", target):
        raise ValueError(f"Niepoprawna gałąź: {target!r}")
    return num, voice, target


def cmd_quick_target(br, num: int, raw_batches: str, from_sid: str, force: bool) -> int:
    """Szybki start: batch zlecenia, do którego należy `from_sid` (first_sid..last_sid z manifestu, 1 zapytanie),
    i strażnik jak `check` (tekst ready, audio nie ready). Do GITHUB_OUTPUT: batch=N, skip=true|false."""
    from .batches import _sid_order

    try:
        m, _ = br.get_json(f"books/{num}/manifest.json")
    except (RuntimeError, ValueError) as e:
        print(f"[audio] szybki start: manifest niedostępny ({e}) — pomijam")
        _gh_output(skip="true", reason="error")
        return 0
    batches = (m or {}).get("batches") or []
    try:
        wanted = set(parse_batches(raw_batches.strip().strip("[]"), len(batches)))
        key = _sid_order(from_sid)
    except (ValueError, IndexError) as e:
        print(f"[audio] szybki start: {e} — pomijam")
        _gh_output(skip="true", reason="bad-input")
        return 0
    for b in batches:
        try:
            inside = _sid_order(b["first_sid"]) <= key <= _sid_order(b["last_sid"])
        except (KeyError, ValueError, IndexError, AttributeError):
            continue
        if not inside:
            continue
        n = b.get("n")
        if n not in wanted:
            print(f"[audio] szybki start: {from_sid} jest w batchu {n}, spoza zlecenia {raw_batches} — pomijam")
            _gh_output(skip="true", reason="not-in-range", batch=str(n))
            return 0
        if b.get("status") != "ready":
            print(f"[audio] szybki start: tekst batcha {n}: {b.get('status')} — pomijam")
            _gh_output(skip="true", reason="text-not-ready", batch=str(n))
            return 0
        if b.get("audio") == "ready" and not force:
            print(f"[audio] szybki start: audio batcha {n} już ready — pomijam")
            _gh_output(skip="true", reason="audio-ready", batch=str(n))
            return 0
        print(f"[audio] szybki start: {from_sid} -> batch {n}")
        _gh_output(skip="false", reason="todo", batch=str(n))
        return 0
    print(f"[audio] szybki start: {from_sid} nie należy do żadnego batcha — pomijam")
    _gh_output(skip="true", reason="sid-not-found")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="eg_pipeline.audio_build", description="Audio Kokoro dla batchy (KONTRAKT-AUDIO)")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check", help="strażnik: skip=true|false do GITHUB_OUTPUT")
    c.add_argument("--book", type=int, required=True)
    c.add_argument("--batch", type=int, required=True)
    c.add_argument("--force", action="store_true")
    s = sub.add_parser("status", help="pole audio w manifeście na gałęzi")
    s.add_argument("--book", type=int, required=True)
    s.add_argument("--batches", required=True)
    s.add_argument("--to", required=True, choices=AUDIO_STATUSES)
    s.add_argument("--only-from", default="")
    mo = sub.add_parser("models", help="pobierz model i głosy (sha256)")
    mo.add_argument("--dir", type=Path)
    b = sub.add_parser("build", help="synteza + MP3 + metadane (lokalnie, bez uploadu)")
    b.add_argument("--book", type=int, required=True)
    b.add_argument("--batch", type=int, required=True)
    b.add_argument("--out", type=Path, default=Path("out/audio"))
    b.add_argument("--batch-file", type=Path, help="lokalny batches/NNN.json (domyślnie z gałęzi przez Contents API)")
    b.add_argument("--voice", default="")
    b.add_argument("--models", type=Path)
    b.add_argument("--cache", type=Path)
    b.add_argument("--verify", action="store_true", help="dekoduj każdy wycinek osobno i sprawdź")
    b.add_argument("--shard", type=int, help="tylko zdania shardu I (z --shards N): synteza do cache, bez pliku/metadanych")
    b.add_argument("--shards", type=int, default=1)
    b.add_argument("--window-from", default="", help="szybki start: sid zdania czytelnika (z --window K)")
    b.add_argument("--window", type=int, default=0, help="szybki start: liczba zdań od --window-from")
    b.add_argument("--merge", action="store_true", help="złóż plik i metadane z cache (bez modelu); brak zdań -> kod 3")
    pl = sub.add_parser("plan", help="liczba shardów batcha -> shards=[0..N-1] do GITHUB_OUTPUT")
    pl.add_argument("--book", type=int, required=True)
    pl.add_argument("--batch", type=int, required=True)
    pl.add_argument("--batch-file", type=Path)
    pl.add_argument("--shard-chars", type=int, default=int(os.environ.get("EG_AUDIO_SHARD_CHARS") or SHARD_CHARS))
    pl.add_argument("--max-shards", type=int, default=int(os.environ.get("EG_AUDIO_MAX_SHARDS") or MAX_SHARDS))
    pu = sub.add_parser("publish", help="audio/NNN.json na gałąź + manifest audio=ready")
    pu.add_argument("--book", type=int, required=True)
    pu.add_argument("--batch", type=int, required=True)
    pu.add_argument("--out", type=Path, default=Path("out/audio"))
    pu.add_argument("--partial", action="store_true", help="tylko audio/NNN.json z partial:true (manifest bez zmian), "
                                                           "o ile na gałęzi nie ma już pełnych metadanych")
    pc = sub.add_parser("partial-ok", help="szybki start: partial=true do GITHUB_OUTPUT, gdy pełnego audio jeszcze nie ma")
    pc.add_argument("--book", type=int, required=True)
    pc.add_argument("--batch", type=int, required=True)
    ml = sub.add_parser("mp3libs", help="libmp3lame + libmpg123 z archiwum Ubuntu (sha256) — kodowanie bez ffmpeg")
    ml.add_argument("--dir", type=Path)
    qt = sub.add_parser("quick-target", help="szybki start: walidacja wejść + batch z from_sid -> GITHUB_OUTPUT")
    qt.add_argument("--book", required=True, help="surowe wejście (45 albo gutenberg:45)")
    qt.add_argument("--batches", required=True)
    qt.add_argument("--from-sid", required=True)
    qt.add_argument("--voice", default="")
    qt.add_argument("--target", default="")
    qt.add_argument("--force", action="store_true")
    a = p.parse_args(argv)

    if a.cmd == "mp3libs":
        from . import mp3codec

        t0 = time.time()
        d = mp3codec.install(a.dir)
        print(f"[audio] biblioteki MP3 OK w {d} ({time.time() - t0:.1f} s): {mp3codec.LIBS_VERSION}")
        return 0

    if a.cmd == "models":
        mp, vp = ensure_models(a.dir)
        print(f"[audio] modele OK: {mp} ({mp.stat().st_size} B), {vp} ({vp.stat().st_size} B)")
        return 0

    from .ghbranch import GitHubBranch, book_path

    if a.cmd == "quick-target":
        try:
            num, voice, target = quick_params(a.book, a.voice, a.target)
        except ValueError as e:
            print(f"BŁĄD: {e}", file=sys.stderr)
            return 2
        _gh_output(num=num, voice=voice, target=target)
        br = GitHubBranch(os.environ.get("REPO", ""), target, os.environ.get("GH_TOKEN", ""), None)
        return cmd_quick_target(br, int(num), a.batches, a.from_sid, a.force)

    if a.cmd == "check":
        return cmd_check(GitHubBranch.from_env(), a.book, a.batch, a.force)

    if a.cmd == "status":
        br = GitHubBranch.from_env()
        path = book_path(a.book, "manifest.json")
        cur, _ = br.get_json(path)
        if not cur or not cur.get("batches"):
            print(f"[audio] {path}: brak manifestu z batchami — nic do zmiany")
            return 0
        ns = parse_batches(a.batches, len(cur["batches"]))
        only = tuple(x for x in a.only_from.split(",") if x) or None
        br.update_json(path, audio_updater(ns, a.to, only), f"książka {a.book}: audio batchy {a.batches} -> {a.to}")
        print(f"[audio] {path}: audio batchy {ns} -> {a.to}")
        return 0

    def load_batch() -> dict | None:
        if a.batch_file:
            return json.loads(a.batch_file.read_text(encoding="utf-8"))
        raw, _ = GitHubBranch.from_env().get(book_path(a.book, "batches", batch_filename(a.batch)))
        if raw is None:
            print(f"BŁĄD: brak books/{a.book}/batches/{batch_filename(a.batch)} na gałęzi", file=sys.stderr)
            return None
        return json.loads(raw)

    if a.cmd == "plan":
        batch = load_batch()
        if batch is None:
            return 1
        n = shard_count(batch, a.shard_chars, a.max_shards)
        _gh_output(shards=json.dumps(list(range(n))), count=str(n))
        print(f"[audio] książka {a.book} batch {a.batch}: {len(sentences_of(batch))} zdań -> {n} shard(y)")
        return 0

    out: Path = getattr(a, "out", None) or Path("out/audio")  # partial-ok/plan/mp3libs nie mają --out
    if a.cmd == "build":
        voice = a.voice or os.environ.get("EG_VOICE") or DEFAULT_VOICE
        if not re.fullmatch(r"[a-z]{2}_[a-z]+", voice):
            print(f"BŁĄD: niepoprawny głos {voice!r}", file=sys.stderr)
            return 2
        batch = load_batch()
        if batch is None:
            return 1
        if a.shard is not None and not (a.shards >= 1 and 0 <= a.shard < a.shards):
            print(f"BŁĄD: --shard {a.shard} poza 0..{a.shards - 1}", file=sys.stderr)
            return 2
        select = window = None
        if a.window_from:
            window = window_indices(sentences_of(batch), a.window_from, a.window or 8)
            if not window:
                print(f"[audio] {a.window_from} nie należy do batcha {a.batch} — szybki start pominięty")
                _gh_output(window="false")
                return 0
        if a.shard is not None:
            select = {i for i, k in enumerate(assign_shards(sentences_of(batch), a.shards)) if k == a.shard}
        t0 = time.time()
        engine = None
        procs = audio_procs()
        if not a.merge:
            mp, vp = ensure_models(a.models)
            # pula tylko, gdy jest co dzielić: >1 zdanie do syntezy (szybki start: okno, shard: jego zdania)
            todo = len(window) if window is not None else len(select) if select is not None else len(sentences_of(batch))
            procs = max(1, min(procs, todo))
            # pula: model ładuje każdy proces roboczy (równolegle, wliczone w wall_s); 1 proces: model w tym procesie
            engine = SynthPool.for_models(procs, mp, vp, voice) if procs > 1 else Engine(mp, vp, voice)
        load_s = time.time() - t0
        dl = float(os.environ.get("EG_AUDIO_DEADLINE_SECONDS") or 0)
        try:
            data, meta, stats = build_batch(batch, a.book, a.batch, engine, voice, a.cache,
                                            deadline=(time.time() + dl) if dl > 0 else None, select=select, window=window)
        except (DeadlineReached, MissingSentences) as e:
            print(f"WZNOWIENIE: {e}", file=sys.stderr)
            return 3
        finally:
            if isinstance(engine, SynthPool):
                engine.close()
        stats.setdefault("procs", 1 if engine is not None else 0)
        stats["ort_threads"] = ort_threads()
        if select is not None:
            stats["model_load_s"] = round(load_s, 1)
            stats["shard"] = [a.shard, a.shards]
            out.mkdir(parents=True, exist_ok=True)
            (out / f"report-{a.batch:03d}-s{a.shard}.json").write_text(json.dumps(stats, ensure_ascii=False, indent=1),
                                                                        encoding="utf-8")
            print(json.dumps(stats, ensure_ascii=False, indent=1))
            return 0
        errs = validate_meta(meta, batch)
        if errs:
            print("BŁĄD: metadane niezgodne z kontraktem: " + "; ".join(errs[:5]), file=sys.stderr)
            return 1
        out.mkdir(parents=True, exist_ok=True)
        (out / asset_name(a.batch)).write_bytes(data)
        (out / batch_filename(a.batch)).write_text(json.dumps(meta, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        stats["model_load_s"] = round(load_s, 1)
        if window is not None:
            _gh_output(window="true")
        if a.verify:
            stats["verify"] = verify_audio(data, meta)
            if stats["verify"]["errors"]:
                print(json.dumps(stats, ensure_ascii=False, indent=1))
                print("BŁĄD: weryfikacja wycinków: " + "; ".join(stats["verify"]["errors"][:5]), file=sys.stderr)
                return 1
        (out / f"report-{a.batch:03d}.json").write_text(json.dumps(stats, ensure_ascii=False, indent=1), encoding="utf-8")
        print(json.dumps(stats, ensure_ascii=False, indent=1))
        return 0

    if a.cmd == "partial-ok":
        cur, _ = GitHubBranch.from_env().get_json(meta_path(a.book, a.batch))
        ok = not cur or bool(cur.get("partial"))
        # full_bytes: rozmiar pełnego pliku z metadanych — kontrola po wysłaniu tymczasowego (czy nie nadpisał pełnego)
        _gh_output(partial="true" if ok else "false", full_bytes="" if ok else str(cur.get("bytes", "")))
        print(f"[audio] szybki start batcha {a.batch}: {'publikuję' if ok else 'pełne audio już jest — pomijam'}")
        return 0

    if a.cmd == "publish":
        meta = json.loads((out / batch_filename(a.batch)).read_text(encoding="utf-8"))
        if meta.get("n") != a.batch or meta.get("book") != str(a.book):
            print("BŁĄD: metadane z innego batcha/książki", file=sys.stderr)
            return 2
        asset = out / asset_name(a.batch)
        if not asset.exists() or asset.stat().st_size != meta["bytes"]:
            print(f"BŁĄD: {asset} nie ma {meta['bytes']} B (meta.bytes) — Worker oznaczyłby audio jako nieaktualne", file=sys.stderr)
            return 1
        # kolejność (uzgodniona z Workerem): asset w release (krok workflow) -> audio/NNN.json -> manifest audio=ready
        br = GitHubBranch.from_env()
        if a.partial or meta.get("partial"):
            if not meta.get("partial"):
                print("BŁĄD: --partial dla pełnych metadanych", file=sys.stderr)
                return 2
            cur, _ = br.get_json(meta_path(a.book, a.batch))
            if cur and not cur.get("partial"):
                print("[audio] pełne metadane już są — szybki start nie nadpisuje")
                return 0
            br.put_file(meta_path(a.book, a.batch), json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
                        f"książka {a.book}: audio batcha {a.batch} — szybki start ({len(meta['sentences'])} zdań)")
            print(f"[audio] {meta_path(a.book, a.batch)} (partial, {len(meta['sentences'])} zdań) zapisane; manifest bez zmian")
            return 0
        br.put_file(meta_path(a.book, a.batch), json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
                    f"książka {a.book}: audio batcha {a.batch} ({meta['bytes']} B)")
        br.update_json(book_path(a.book, "manifest.json"), audio_updater([a.batch], "ready", nbytes=meta["bytes"]),
                       f"książka {a.book}: audio batcha {a.batch} -> ready")
        print(f"[audio] {meta_path(a.book, a.batch)} zapisane; manifest: audio batcha {a.batch} = ready ({meta['bytes']} B)")
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
