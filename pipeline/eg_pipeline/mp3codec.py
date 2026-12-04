"""MP3 bez ffmpeg: koder LAME i dekoder mpg123 przez ctypes (KONTRAKT-AUDIO, 04.12.2026).

Po co: instalacja ffmpeg przez apt w CI trwała 17–57 s na job (dominowała w ścieżce szybkiego startu). Zamiast tego dwie
małe biblioteki z archiwum Ubuntu 24.04 (noble, pocket release — adresy stałe), pobierane z kontrolą sha256 i rozpakowane
`dpkg-deb -x` do ~/.cache/eg-mp3libs (`python -m eg_pipeline.audio_build mp3libs`, ~0,3 MB, ~1 s):
  - libmp3lame0 3.100-6build1 (ta sama biblioteka, której używa ffmpeg 6.1.1 z Ubuntu 24.04),
  - libmpg123-0t64 1.32.5-1ubuntu1 (tylko dekodowanie własnych plików: pomiar opóźnienia i weryfikacja wycinków).

`LameEncoder` odtwarza DOKŁADNIE wywołania koderu libmp3lame w ffmpeg 6.1 (libavcodec/libmp3lame.c) dla
`-c:a libmp3lame -b:a 24k -ar 24000 -ac 1 -reservoir 0` (od 04.12.2026; wcześniej 32k) z wejściem f32le: lame_init, mono,
24 kHz in/out, brate 24,
bez tagu Xing, bez rezerwuaru, copyright 0, original 1; format FLTP -> próbki × 32768.0f (mnożenie przez potęgę 2 jest
dokładne w float32), lame_encode_buffer_float po ramce 576 próbek (ostatnia krótsza), na końcu lame_encode_flush.
Muxer mp3 ffmpeg z -write_xing 0 -id3v2_version 0 -write_id3v1 0 nie dodaje nic poza pakietami, więc bajty są te same
(test: tests/test_audio_build.py porównuje z ffmpeg, gdy jest w PATH).

Opóźnienie kodera+dekodera: lame_get_encoder_delay() (576) + 529 (opóźnienie syntezy polifazowej dekodera, to samo
w ffmpeg i mpg123) = 1105 próbek — mierzone i tak impulsem w audio_build.measure_encoder_delay.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import hashlib
import os
import shutil
import subprocess
import tempfile
import urllib.request
from pathlib import Path

SAMPLE_RATE = 24000
DEFAULT_KBPS = 24  # = audio_build.BITRATE // 1000 (audio_build przekazuje bitrate jawnie; test pilnuje zgodności)
FRAME_SAMPLES = 576
DECODER_DELAY = 529

# Ubuntu 24.04 (noble), pocket release: pliki w pool/ nie znikają przez cały okres wsparcia wydania.
DEBS = {
    "lame": {
        "deb": "libmp3lame0_3.100-6build1_amd64.deb",
        "path": "pool/main/l/lame/libmp3lame0_3.100-6build1_amd64.deb",
        "sha256": "d739e9a3565f98b8b72a9e203a9a537bd1090af6cafb94c98adf8e27f9d3fb94",
        "so": "usr/lib/x86_64-linux-gnu/libmp3lame.so.0",
    },
    "mpg123": {
        "deb": "libmpg123-0t64_1.32.5-1ubuntu1_amd64.deb",
        "path": "pool/main/m/mpg123/libmpg123-0t64_1.32.5-1ubuntu1_amd64.deb",
        "sha256": "5c297ac68cecdab93a7bcf694d769e553234999c446e019257d7df0d4be4bbc2",
        "so": "usr/lib/x86_64-linux-gnu/libmpg123.so.0",
    },
}
MIRRORS = ("http://azure.archive.ubuntu.com/ubuntu/", "http://archive.ubuntu.com/ubuntu/",
           "http://security.ubuntu.com/ubuntu/")
LIBS_VERSION = "lame3.100-6build1-mpg123-1.32.5-1ubuntu1"


def libs_dir() -> Path:
    return Path(os.environ.get("EG_MP3_LIBS") or Path.home() / ".cache" / "eg-mp3libs").expanduser()


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def install(d: Path | None = None, timeout: float = 20.0) -> Path:
    """Pobiera i rozpakowuje biblioteki (sha256 pliku .deb); gotowe (z cache) tylko sprawdza. Zwraca katalog."""
    d = (d or libs_dir()).expanduser()
    d.mkdir(parents=True, exist_ok=True)
    for name, spec in DEBS.items():
        so = d / spec["so"]
        stamp = d / f"{name}.sha256"
        if so.exists() and stamp.exists() and stamp.read_text().strip() == spec["sha256"]:
            continue
        deb = d / spec["deb"]
        if not deb.exists() or _sha256(deb) != spec["sha256"]:
            errs = []
            for m in MIRRORS:
                try:
                    with urllib.request.urlopen(m + spec["path"], timeout=timeout) as r:
                        deb.write_bytes(r.read())
                except OSError as e:
                    errs.append(f"{m}: {e}")
                    continue
                if _sha256(deb) == spec["sha256"]:
                    break
                errs.append(f"{m}: zła suma sha256")
                deb.unlink()
            else:
                raise RuntimeError(f"{spec['deb']}: nie udało się pobrać ({'; '.join(errs)})")
        subprocess.run(["dpkg-deb", "-x", str(deb), str(d)], check=True)
        if not so.exists():
            raise RuntimeError(f"{spec['deb']}: brak {spec['so']} po rozpakowaniu")
        stamp.write_text(spec["sha256"] + "\n")
        deb.unlink()
    return d


def _find(name: str) -> str | None:
    p = libs_dir() / DEBS[name]["so"]
    if p.exists():
        return str(p)
    return ctypes.util.find_library("mp3lame" if name == "lame" else "mpg123")


_LIBS: dict[str, ctypes.CDLL | None] = {}


def load(name: str) -> ctypes.CDLL | None:
    """Biblioteka z ~/.cache/eg-mp3libs albo systemowa; None = brak (wtedy audio_build używa ffmpeg)."""
    if name not in _LIBS:
        path = _find(name)
        lib = None
        if path:
            try:
                lib = ctypes.CDLL(path)
            except OSError:
                lib = None
        if lib is not None:
            _declare(name, lib)
        _LIBS[name] = lib
    return _LIBS[name]


def _declare(name: str, lib: ctypes.CDLL) -> None:
    vp, ci, cl, cs = ctypes.c_void_p, ctypes.c_int, ctypes.c_long, ctypes.c_size_t
    if name == "lame":
        lib.lame_init.restype = vp
        lib.lame_init.argtypes = []
        for f in ("lame_set_num_channels", "lame_set_mode", "lame_set_in_samplerate", "lame_set_out_samplerate",
                  "lame_set_brate", "lame_set_bWriteVbrTag", "lame_set_disable_reservoir", "lame_set_copyright",
                  "lame_set_original"):
            getattr(lib, f).argtypes = [vp, ci]
            getattr(lib, f).restype = ci
        for f in ("lame_init_params", "lame_get_encoder_delay", "lame_get_framesize", "lame_close"):
            getattr(lib, f).argtypes = [vp]
            getattr(lib, f).restype = ci
        lib.lame_encode_buffer_float.argtypes = [vp, vp, vp, ci, vp, ci]
        lib.lame_encode_buffer_float.restype = ci
        lib.lame_encode_flush.argtypes = [vp, vp, ci]
        lib.lame_encode_flush.restype = ci
    else:
        lib.mpg123_init.restype = ci
        lib.mpg123_new.argtypes = [ctypes.c_char_p, ctypes.POINTER(ci)]
        lib.mpg123_new.restype = vp
        lib.mpg123_param.argtypes = [vp, ci, cl, ctypes.c_double]
        lib.mpg123_param.restype = ci
        lib.mpg123_format_none.argtypes = [vp]
        lib.mpg123_format_none.restype = ci
        lib.mpg123_format.argtypes = [vp, cl, ci, ci]
        lib.mpg123_format.restype = ci
        lib.mpg123_open.argtypes = [vp, ctypes.c_char_p]
        lib.mpg123_open.restype = ci
        lib.mpg123_read.argtypes = [vp, vp, cs, ctypes.POINTER(cs)]
        lib.mpg123_read.restype = ci
        lib.mpg123_close.argtypes = [vp]
        lib.mpg123_close.restype = ci
        lib.mpg123_delete.argtypes = [vp]
        lib.mpg123_delete.restype = None
        lib.mpg123_plain_strerror.argtypes = [ci]
        lib.mpg123_plain_strerror.restype = ctypes.c_char_p
        lib.mpg123_init()


def available() -> bool:
    return load("lame") is not None and load("mpg123") is not None


def encode(samples, bitrate_kbps: int = DEFAULT_KBPS) -> bytes:
    """float32 mono 24 kHz -> MP3 CBR (bajty jak ffmpeg 6.1 -c:a libmp3lame ... -reservoir 0, bez Xing/ID3)."""
    import numpy as np

    lib = load("lame")
    if lib is None:
        raise RuntimeError("brak libmp3lame (python -m eg_pipeline.audio_build mp3libs)")
    x = np.ascontiguousarray(samples, dtype=np.float32) * np.float32(32768.0)
    gfp = lib.lame_init()
    if not gfp:
        raise RuntimeError("lame_init")
    try:
        lib.lame_set_num_channels(gfp, 1)
        lib.lame_set_mode(gfp, 3)  # MONO
        lib.lame_set_in_samplerate(gfp, SAMPLE_RATE)
        lib.lame_set_out_samplerate(gfp, SAMPLE_RATE)
        lib.lame_set_brate(gfp, bitrate_kbps)
        lib.lame_set_bWriteVbrTag(gfp, 0)
        lib.lame_set_disable_reservoir(gfp, 1)
        lib.lame_set_copyright(gfp, 0)
        lib.lame_set_original(gfp, 1)
        if lib.lame_init_params(gfp) < 0:
            raise RuntimeError("lame_init_params")
        fs = lib.lame_get_framesize(gfp)
        cap = 16384 + len(x) // 2
        buf = ctypes.create_string_buffer(cap)
        out = bytearray()
        for i in range(0, len(x), fs):
            chunk = np.ascontiguousarray(x[i:i + fs])
            n = lib.lame_encode_buffer_float(gfp, chunk.ctypes.data, None, len(chunk), buf, cap)
            if n < 0:
                raise RuntimeError(f"lame_encode_buffer_float: {n}")
            out += buf.raw[:n]
        if len(x):
            n = lib.lame_encode_flush(gfp, buf, cap)
            if n < 0:
                raise RuntimeError(f"lame_encode_flush: {n}")
            out += buf.raw[:n]
        return bytes(out)
    finally:
        lib.lame_close(gfp)


def encoder_delay(bitrate_kbps: int = DEFAULT_KBPS) -> int:
    """lame_get_encoder_delay() przy tych samych ustawieniach co encode() (576 dla 24 i 32 kbps @ 24 kHz)."""
    lib = load("lame")
    gfp = lib.lame_init()
    try:
        lib.lame_set_num_channels(gfp, 1)
        lib.lame_set_mode(gfp, 3)
        lib.lame_set_in_samplerate(gfp, SAMPLE_RATE)
        lib.lame_set_out_samplerate(gfp, SAMPLE_RATE)
        lib.lame_set_brate(gfp, bitrate_kbps)
        lib.lame_init_params(gfp)
        return lib.lame_get_encoder_delay(gfp)
    finally:
        lib.lame_close(gfp)


_MPG123_FLAGS_REMOVE = 13  # MPG123_REMOVE_FLAGS
_MPG123_ADD_FLAGS = 2
_MPG123_GAPLESS = 0x40
_MPG123_QUIET = 0x20
_MPG123_ENC_FLOAT_32 = 0x200
_MPG123_OK, _MPG123_DONE, _MPG123_NEW_FORMAT = 0, -12, -11


def decode(data: bytes):
    """MP3 -> float32 mono 24 kHz bez przycinania (bez gapless), jak ffmpeg bez nagłówka LAME: ramki × 576 próbek."""
    import numpy as np

    lib = load("mpg123")
    if lib is None:
        raise RuntimeError("brak libmpg123 (python -m eg_pipeline.audio_build mp3libs)")
    err = ctypes.c_int(0)
    mh = lib.mpg123_new(None, ctypes.byref(err))
    if not mh:
        raise RuntimeError(f"mpg123_new: {err.value}")
    fd, tmp = tempfile.mkstemp(suffix=".mp3", dir="/dev/shm" if os.path.isdir("/dev/shm") else None)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        lib.mpg123_param(mh, _MPG123_FLAGS_REMOVE, _MPG123_GAPLESS, 0.0)
        lib.mpg123_param(mh, _MPG123_ADD_FLAGS, _MPG123_QUIET, 0.0)
        lib.mpg123_format_none(mh)
        lib.mpg123_format(mh, SAMPLE_RATE, 1, _MPG123_ENC_FLOAT_32)
        if lib.mpg123_open(mh, tmp.encode()) != _MPG123_OK:
            raise RuntimeError("mpg123_open")
        cap = 1 << 16
        buf = ctypes.create_string_buffer(cap)
        done = ctypes.c_size_t(0)
        out = bytearray()
        while True:
            r = lib.mpg123_read(mh, buf, cap, ctypes.byref(done))
            out += buf.raw[:done.value]
            if r == _MPG123_DONE:
                break
            if r not in (_MPG123_OK, _MPG123_NEW_FORMAT):
                raise RuntimeError(f"mpg123_read: {lib.mpg123_plain_strerror(r).decode(errors='replace')}")
        lib.mpg123_close(mh)
        return np.frombuffer(bytes(out), dtype=np.float32)
    finally:
        lib.mpg123_delete(mh)
        os.unlink(tmp)


def has_ffmpeg() -> bool:
    return shutil.which("ffmpeg") is not None
