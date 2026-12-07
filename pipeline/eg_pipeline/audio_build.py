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
Zmienne: EG_TTS_ENGINE (phonon-31m | kokoro; domyślnie phonon-31m), EG_VOICE (domyślnie Easton / af_heart), EG_AUDIO_MODELS, EG_AUDIO_CACHE,
EG_AUDIO_DEADLINE_SECONDS, GH_TOKEN, REPO, TARGET_BRANCH.

Silnik produkcyjny (domyślny od 04.12.2026, wcześniej Kokoro; Kokoro nadal dostępny: EG_TTS_ENGINE=kokoro): Phonon 31m EN q8 (Gradium, Apache-2.0, pip `ptts`), głos Easton,
1 wątek (na 2 vCPU najszybciej), stałe ziarno (`PHONON_SEED`) -> powtarzalny wynik i stabilny cache zdań. Runtime nie zwraca
czasów wyrazów, więc liczy je wymuszone wyrównanie (`forced_align.py`: wav2vec2-base-960h ONNX + Viterbi CTC) w DRUGIM
procesie (1 wątek ORT): synteza zdania i+1 idzie równolegle z wyrównaniem i kodowaniem zdania i. Tekst do syntezy
(`phonon_text`): skróty rozwinięte słownie (Mrs. -> Missus, St. -> Saint/Street…) i wyrazy WERSALIKAMI pisane zwykle
(Phonon czyta MRS/wersaliki jak litery); transkrypt wyrównania = jeden wpis na token (`phonon_spoken`), więc liczba tokenów
i indeksy `ti` się nie zmieniają. Kontrola zrozumiałości: rozpoznanie zachłanne CTC z tych samych ramek porównane z
transkryptem (`q.asr`); poniżej PHONON_RETRY_ASR -> jedno ponowienie z innym ziarnem, zostaje lepsze.
Próbny przebieg na gałąź inną niż `books` publikuje do osobnego release `audio-g<num>-<gałąź>` (release_tag).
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
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from .batches import batch_filename, parse_batches

# --- stałe kontraktu ----------------------------------------------------------------------------------------------------
SAMPLE_RATE = 24000
BITRATE = 32000  # 32 kbps (decyzja 04.12.2026 po odsłuchu 32/24/16; batche 24k zostają odtwarzalne — pole `bitrate` w meta)
FRAME_SAMPLES = 576  # MPEG-2 Layer III
FRAME_BYTES = 72 * BITRATE // SAMPLE_RATE  # 96 B, bez bitu paddingu (72 × BITRATE / 24000 musi być całkowite)
# indeksy w nagłówku ramki MPEG-2 Layer III (ISO 13818-3): bitrate (kbps) i częstotliwość próbkowania (Hz)
_MPEG2_L3_KBPS = (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)
_MPEG2_RATES = (22050, 24000, 16000)
assert 72 * BITRATE % SAMPLE_RATE == 0 and BITRATE // 1000 in _MPEG2_L3_KBPS and SAMPLE_RATE in _MPEG2_RATES
# 3. bajt nagłówka: 4 bity indeksu bitrate, 2 bity indeksu częstotliwości, padding 0, bit prywatny 0
# (24 kbps @ 24 kHz -> 0x34; 32 kbps @ 24 kHz -> 0x44)
FRAME_HDR2 = (_MPEG2_L3_KBPS.index(BITRATE // 1000) << 4) | (_MPEG2_RATES.index(SAMPLE_RATE) << 2)
DEFAULT_VOICE = "af_heart"
SPEED = 1.0
# Pauza między zdaniami (04.12.2026, tor „pauza w aplikacji”): NIE jest już doklejana do pliku (było 0,30 s ciszy po każdym
# zdaniu ≈ 6 % bajtów książki) — meta niesie `gap_s`, a aplikacja (EG.audio) wstawia ją przy odtwarzaniu kwestii.
# W pliku zostaje tylko margines: po ostatniej ramce 10 ms głośniejszej niż TAIL_QUIET_DB względem szczytu zdania musi być
# co najmniej MIN_TAIL_S ciszy (brakujące zera dopełniane). Pomiar surowych fal 04.12.2026 (8 zdań): Phonon kończy się
# 0,51–0,75 s poniżej -50 dB (dopełnienie nie występuje), Kokoro 0,04–0,24 s (dopełnienie rzadko, do MIN_TAIL_S).
GAP_S = 0.30  # rekomendowana pauza po zdaniu w odtwarzaniu ciągłym (meta.gap_s)
MIN_TAIL_S = 0.05
TAIL_QUIET_DB = -50.0
TAIL_SILENCE_S = 0.0  # stałe dopełnienie (było 0.30)
TAIL_KEY = f"{TAIL_SILENCE_S}+min{MIN_TAIL_S}@{TAIL_QUIET_DB}"  # w kluczu cache zdań (zmiana -> nowe klucze)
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

# Phonon 31m EN (Gradium, Apache-2.0): pliki z HF przypięte do rewizji, sha256 sprawdzane po pobraniu; głosy z katalogu
# gradium/phonon-voices (osadzenia safetensors). Wyrównanie: forced_align.FA_MODEL.
PHONON_REV = "8f7a37c94a4c58b04c8287300c53f11d2e208eae"
PHONON_VOICES_REV = "da6c9ec0d47be8df5c87c730a3aa97187f3229c3"
PHONON = {
    "id": "phonon-31m-en-q8@8f7a37c9",
    "files": [
        {"file": "config.json", "sha256": "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85", "bytes": 4634},
        {"file": "tokenizer.json", "sha256": "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936", "bytes": 277967},
        {"file": "default-voice.safetensors", "sha256": "dc537478eaadc1a5257fcda2e3501ab81e14c111a5d95a5838f350db2afd0f1a",
         "bytes": 256136},
        {"file": "model.q8.gguf", "sha256": "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae", "bytes": 64512352},
    ],
    "base": f"https://huggingface.co/gradium/phonon-31m-en/resolve/{PHONON_REV}/",
}
PHONON_VOICE_FILES = {  # nazwa głosu -> plik osadzenia w katalogu gradium/phonon-voices
    "Easton": {"file": "voices/LMDIYE0Oa377Qh6Z.safetensors", "bytes": 256136,
               "sha256": "45c582673cb20edb04ddcca2b5a8865ddfb0a82599efadb269021e87d20fbdd4"},
}
PHONON_SEED = 4242  # stałe ziarno: ta sama fala dla tego samego tekstu (sprawdzone: różnica ≤ 1e-7)
PHONON_TEMPERATURE = 0.3  # domyślna ptts (ta była w ślepym odsłuchu)
PHONON_RETRY_ASR = 0.75  # podobieństwo rozpoznania zachłannego do transkryptu poniżej -> jedno ponowienie z innym ziarnem
PHONON_TEXT_VERSION = 1  # wersja phonon_text/phonon_spoken (zmiana -> nowe klucze cache zdań Phonona)
PHONON_FA_VERSION = 2  # wersja obróbki czasów z wyrównania (przesunięcia, tighten/snap) — też w kluczu cache
ENGINES = ("kokoro", "phonon-31m")
DEFAULT_ENGINE = "phonon-31m"  # produkcja od 04.12.2026
ENGINE_DEFAULT_VOICE = {"kokoro": DEFAULT_VOICE, "phonon-31m": "Easton"}


def engine_name(raw: str | None = None) -> str:
    """Silnik TTS: argument > EG_TTS_ENGINE > kokoro. Nieznana nazwa -> ValueError."""
    e = (raw if raw is not None else os.environ.get("EG_TTS_ENGINE", "")).strip().lower() or DEFAULT_ENGINE
    if e not in ENGINES:
        raise ValueError(f"nieznany silnik TTS {e!r} (dozwolone: {', '.join(ENGINES)})")
    return e


def resolve_voice(raw: str | None, engine: str) -> str:
    """Głos dla silnika: puste -> domyślny; przy Phononie głos spoza PHONON_VOICE_FILES (np. af_heart z EG_VOICE dla
    Kokoro) -> domyślny głos Phonona (Easton)."""
    v = (raw or "").strip()
    if not v or (engine == "phonon-31m" and v not in PHONON_VOICE_FILES):
        return ENGINE_DEFAULT_VOICE[engine]
    return v


def voice_valid(voice: str, engine: str) -> bool:
    """Kokoro: af_heart itp.; Phonon: tylko głosy z PHONON_VOICE_FILES (pliki osadzeń przypięte sha256)."""
    if engine == "phonon-31m":
        return voice in PHONON_VOICE_FILES
    return bool(re.fullmatch(r"[a-z]{2}_[a-z]+", voice))


FFMPEG_ENCODE = ["-c:a", "libmp3lame", "-b:a", f"{BITRATE // 1000}k", "-ar", str(SAMPLE_RATE), "-ac", "1", "-reservoir", "0",
                 "-write_xing", "0", "-id3v2_version", "0", "-write_id3v1", "0", "-f", "mp3"]


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def asset_name(n: int) -> str:
    return f"b{n:03d}.mp3"


def release_tag(num: int | str, target: str | None = None) -> str:
    """`audio-g<num>` dla gałęzi books (kontrakt Workera). Inna gałąź docelowa (test) -> osobny release
    `audio-g<num>-<gałąź>`, żeby próbny przebieg nie nadpisał assetów aplikacji (workflow liczy tag tak samo)."""
    target = (target if target is not None else os.environ.get("TARGET_BRANCH", "")).strip() or "books"
    return f"audio-g{num}" if target == "books" else f"audio-g{num}-{target}"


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


# Phonon: skróty czytane słownie (bez rozwinięcia Phonon czyta „MRS” jak litery, a „St” bez kropki bywa przekręcane).
# Każdy skrót = jeden wyraz, więc rozwinięcie nie zmienia liczby tokenów wyrównania.
PHONON_ABBR = {"mrs": "Missus", "mr": "Mister", "messrs": "Messieurs", "dr": "Doctor", "mme": "Madame",
               "mlle": "Mademoiselle", "prof": "Professor", "rev": "Reverend", "capt": "Captain", "col": "Colonel",
               "gen": "General", "jr": "Junior", "sr": "Senior", "lt": "Lieutenant", "sgt": "Sergeant"}
_PH_ABBR_RE = re.compile(r"\b(" + "|".join(sorted(set(PHONON_ABBR) | {"st"}, key=len, reverse=True)) + r")\.(?=\s*(\S?))",
                         re.IGNORECASE)
_ROMAN_RE = re.compile(r"^[IVXLCDM]+$")
_CAPS_RE = re.compile(r"\b[A-Z][A-Z']*[A-Z]\b")


def _abbr_spoken(abbr: str, nxt: str) -> str:
    a = abbr.lower()
    if a == "st":  # St. Lawrence / St. John's = Saint; „Baker St.” na końcu albo przed małą literą = Street
        return "Saint" if nxt[:1].isupper() else "Street"
    return PHONON_ABBR[a]


def _uncaps(m: re.Match) -> str:
    w = m.group(0)
    return w if _ROMAN_RE.match(w) else w.capitalize()


def phonon_text(text: str) -> str:
    """Tekst zdania -> tekst do syntezy Phonona: jak speechText() aplikacji (`_`, `--`), skróty rozwinięte słownie,
    wyrazy WERSALIKAMI zwykłą pisownią (poza liczbami rzymskimi)."""
    s = text.replace("_", "").replace("--", " — ")
    s = _PH_ABBR_RE.sub(lambda m: _abbr_spoken(m.group(1), m.group(2) or ""), s)
    s = _CAPS_RE.sub(_uncaps, s)
    return re.sub(r"\s+", " ", s).strip()


SILENT_S = 0.3  # zdanie bez nic do powiedzenia (np. „* * * * *”, „—”, „...”): klip ciszy tej długości zamiast syntezy
_SPEAKABLE_RE = re.compile(r"[^\W_]")  # litera albo cyfra (Unicode)


def has_speech(text: str) -> bool:
    """Czy po normalizacji (speech_text / phonon_text) zostaje cokolwiek do wymówienia (litera albo cyfra). Zdania z samej
    interpunkcji (separatory gwiazdek, myślniki, wielokropki) dają w TTS pusty tekst -> klip ciszy SILENT_S."""
    return bool(_SPEAKABLE_RE.search(speech_text(text or ""))) and bool(_SPEAKABLE_RE.search(phonon_text(text or "")))


def silent_audio(seconds: float = SILENT_S):
    """Fala ciszy (float32, SAMPLE_RATE) — koduje się do zwykłych niezależnych ramek MP3 jak każde inne zdanie."""
    import numpy as np

    return np.zeros(int(round(seconds * SAMPLE_RATE)), dtype=np.float32)


def phonon_spoken(tokens: list[dict]) -> list[str]:
    """Forma wymawiana każdego tokenu (transkrypt wyrównania): ta sama zamiana skrótów co w `phonon_text`.
    Długość listy = liczba tokenów; token bez liter/cyfr -> ''."""
    out = []
    for i, t in enumerate(tokens):
        raw = str(t.get("t", ""))
        w = token_word(t)
        if w.lower() in PHONON_ABBR or w.lower() == "st":
            if re.search(r"\.\W*$", raw) or raw.rstrip().endswith("."):
                nxt = token_word(tokens[i + 1]) if i + 1 < len(tokens) else ""
                w = _abbr_spoken(w, nxt)
        out.append(w)
    return out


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
    """float32 mono 24 kHz -> MP3 CBR BITRATE (bez ID3/Xing/rezerwuaru). Długość = wielokrotność ramki FRAME_BYTES."""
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
    """Sprawdza, że dane to same ramki MPEG-2 Layer III BITRATE/SAMPLE_RATE mono po FRAME_BYTES B, bez rezerwuaru
    (main_data_begin = 0 w każdej ramce). Zwraca liczbę ramek."""
    if not data or len(data) % FRAME_BYTES:
        raise ValueError(f"MP3: długość {len(data)} B nie jest wielokrotnością ramki {FRAME_BYTES} B")
    for off in range(0, len(data), FRAME_BYTES):
        h = data[off:off + 4]
        # 0xFFF3 = sync + MPEG-2 + Layer III + bez CRC; FRAME_HDR2 = bitrate + częstotliwość + bez paddingu; 3 = mono
        if h[0] != 0xFF or h[1] != 0xF3 or h[2] != FRAME_HDR2 or (h[3] >> 6) != 3:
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
def models_dir(engine: str | None = None) -> Path:
    sub = "eg-phonon" if engine_name(engine) == "phonon-31m" else "eg-kokoro"
    return Path(os.environ.get("EG_AUDIO_MODELS") or Path.home() / ".cache" / sub).expanduser()


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _fetch(spec: dict, p: Path, verify: bool) -> Path:
    p.parent.mkdir(parents=True, exist_ok=True)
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
    return p


def phonon_specs() -> list[tuple[dict, str]]:
    """(spec z url, ścieżka względna w katalogu modeli) — model Phonona, głosy i model wyrównania."""
    from .forced_align import FA_MODEL

    out = [(dict(f, url=PHONON["base"] + f["file"]), "phonon-31m-en/" + f["file"]) for f in PHONON["files"]]
    for name, v in PHONON_VOICE_FILES.items():
        out.append((dict(v, url=f"https://huggingface.co/gradium/phonon-voices/resolve/{PHONON_VOICES_REV}/{v['file']}"),
                    f"phonon-31m-en/voices/{name}.safetensors"))
    out.append((FA_MODEL, FA_MODEL["file"]))
    return out


def ensure_models(d: Path | None = None, verify: bool = True, engine: str | None = None) -> tuple[Path, Path]:
    """Kokoro: (model, głosy). Phonon: (katalog modelu Phonona, plik ONNX wyrównania)."""
    engine = engine_name(engine)
    d = Path(d).expanduser() if d else models_dir(engine)
    d.mkdir(parents=True, exist_ok=True)
    if engine == "phonon-31m":
        paths = [_fetch(spec, d / rel, verify) for spec, rel in phonon_specs()]
        return d / "phonon-31m-en", paths[-1]
    return _fetch(MODEL, d / MODEL["file"], verify), _fetch(VOICES, d / VOICES["file"], verify)


# --- silnik -------------------------------------------------------------------------------------------------------------
class Engine:
    """Proces rezydentny: model ładowany raz na job."""

    name = "kokoro"

    def __init__(self, model_path: Path, voices_path: Path, voice: str = DEFAULT_VOICE) -> None:
        from kokoro_onnx import Kokoro

        self.k = Kokoro(str(model_path), str(voices_path))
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
# wyrównanie CTC spóźnia początek wyrazu zaczynającego się samogłoską (np. „Oh”) nawet o 0,17 s; przed pierwszym wyrazem
# zdania nie ma innej mowy, więc dla Phonona przyciągamy go do początku mowy z większego zakresu (na czasach Kokoro z batcha
# 5: maks. błąd startu 1. wyrazu 174 -> 44 ms, reszta bez zmian)
FA_SNAP_FIRST_S = 0.3
QUIET_DB = -35.0  # ramka 10 ms ciszej niż szczyt zdania o tyle = cisza (przycinanie brzegów wyrazów)


def tighten(words: list[list[float]], audio, sr: int = SAMPLE_RATE, frame_s: float = 0.01,
            snap_first: float = SNAP_FIRST_S) -> list[list[float]]:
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
        if onset < first[1] and first[1] - onset <= snap_first:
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


def tail_pad(audio, sr: int = SAMPLE_RATE, frame_s: float = 0.01, min_tail: float = MIN_TAIL_S,
             quiet_db: float = TAIL_QUIET_DB) -> int:
    """Liczba zer do dopisania, żeby po ostatniej głośnej ramce (> quiet_db względem szczytu) było ≥ min_tail ciszy."""
    import numpy as np

    a = np.asarray(audio, dtype=np.float32)
    f = max(1, int(frame_s * sr))
    n = len(a) // f
    if n == 0:
        return int(min_tail * sr)
    rms = np.sqrt((a[: n * f].reshape(n, f) ** 2).mean(1))
    if float(rms.max()) <= 0:
        return 0
    loud = np.nonzero(rms > float(rms.max()) * 10 ** (quiet_db / 20))[0]
    end = (int(loud[-1]) + 1) * f
    return max(0, int(round(min_tail * sr)) - (len(a) - end))


def with_tail(audio):
    """Fala + stała cisza TAIL_SILENCE_S + dopełnienie do marginesu MIN_TAIL_S (bez ucięcia wybrzmienia)."""
    import numpy as np

    a = np.asarray(audio, dtype=np.float32)
    a = np.concatenate([a, np.zeros(int(TAIL_SILENCE_S * SAMPLE_RATE), dtype=np.float32)])
    pad = tail_pad(a)
    return np.concatenate([a, np.zeros(pad, dtype=np.float32)]) if pad else a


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
    audio = with_tail(audio)
    return audio, words, ph2, q


# --- Phonon 31m: synteza (proces główny, 1 wątek) + wyrównanie/kodowanie (proces pomocniczy, 1 wątek ORT) ----------------
_FA = None  # Aligner w procesie pomocniczym


def _fa_init(model_path: str, mp3_libs: str) -> None:
    global _FA
    if mp3_libs:
        os.environ["EG_MP3_LIBS"] = mp3_libs
    from .forced_align import Aligner

    _FA = Aligner(model_path, threads=1)


def _fa_ready() -> bool:
    return _FA is not None


def phonon_post(audio, spoken: list[str], tokens_n: int) -> tuple[object, list[list[float]] | None, dict]:
    """Proces pomocniczy: wyrównanie (czasy wyrazów) + kontrola zrozumiałości + cisza na końcu. Zwraca (fala z ciszą,
    words | None, q). `words` w sekundach od początku fali syntezy (jak Kokoro, przed opóźnieniem kodera)."""
    import difflib as _dl

    import numpy as np

    from .forced_align import VOCAB, align_logprobs, transcript_word

    t0 = time.process_time()
    lp = _FA.logprobs(audio)
    tr = [transcript_word(w) for w in spoken]
    spans = align_logprobs(lp, tr)
    # rozpoznanie zachłanne z tych samych ramek (bez kosztu modelu) vs transkrypt -> podobieństwo znaków
    ids = lp.argmax(1)
    inv = {v: k for k, v in VOCAB.items()}
    hyp, prev = [], -1
    for i in ids:
        if i != prev and i != 0:
            hyp.append(inv.get(int(i), ""))
        prev = i
    hyp_s = " ".join("".join(hyp).replace("|", " ").split())
    ref_s = " ".join(" ".join(w for w in tr if w).replace("|", " ").split())
    asr = _dl.SequenceMatcher(None, ref_s, hyp_s, autojunk=False).ratio() if ref_s else 1.0
    words, missing = word_times(list(range(tokens_n)), spans, tokens_n)
    content = sum(1 for w in tr if w)
    lost = sum(1 for w, sp in zip(tr, spans) if w and sp is None)
    q = {"asr": round(asr, 3), "missing": missing, "lost": lost, "tokens": tokens_n, "fa_cpu_s": 0.0}
    if not tokens_n or not content or lost > max(1, MAX_MISSING * content):
        words = None
    else:
        words = tighten(words, audio, snap_first=FA_SNAP_FIRST_S)
    q["fa_cpu_s"] = round(time.process_time() - t0, 3)
    audio = with_tail(audio)
    return audio, words, q


def phonon_post_store(cache_dir: str, key: str, audio, spoken: list[str], tokens_n: int, text: str, seed: int,
                      keep_if_better: bool = False) -> dict:
    """Proces pomocniczy: phonon_post + MP3 + zapis do cache zdań. `keep_if_better` (ponowienie): nadpisuje wpis tylko,
    gdy nowe podobieństwo ASR jest wyższe."""
    a = time.time()
    audio2, words, q = phonon_post(audio, spoken, tokens_n)
    q["seed"] = seed
    d = Path(cache_dir)
    if keep_if_better and (d / f"{key}.json").exists():
        old = json.loads((d / f"{key}.json").read_text()).get("q") or {}
        if old.get("asr", 0) >= q["asr"]:
            return dict(old, kept=True)
    mp3 = encode_mp3(audio2)
    (d / f"{key}.json").write_text(json.dumps({"words": words, "phonemes": text, "q": q}, ensure_ascii=False))
    tmp = d / f"{key}.mp3.part"
    tmp.write_bytes(mp3)
    tmp.replace(d / f"{key}.mp3")
    q["post_wall_s"] = round(time.time() - a, 3)
    return q


class PhononEngine:
    """Phonon 31m q8 przez `ptts` (1 wątek) + proces pomocniczy z wyrównaniem wav2vec2 (ładuje się równolegle z modelem)."""

    name = "phonon-31m"

    def __init__(self, model_dir: Path, fa_model: Path, voice: str = "Easton", threads: int = 1) -> None:
        import multiprocessing as mp

        # najpierw proces pomocniczy (ładowanie ONNX wyrównania równolegle z modelem Phonona)
        from . import mp3codec

        libs = str(mp3codec.libs_dir())
        self.pool = ProcessPoolExecutor(max_workers=1, mp_context=mp.get_context("spawn"), initializer=_fa_init,
                                        initargs=(str(fa_model), libs))
        self._warm = self.pool.submit(_fa_ready)
        import ptts

        ptts.set_num_threads(max(1, int(os.environ.get("EG_AUDIO_THREADS") or threads)))
        self.tts = ptts.TTS(str(model_dir), lang="en", quant="q8")
        vf = Path(model_dir) / "voices" / f"{voice}.safetensors"
        if voice not in PHONON_VOICE_FILES or not vf.exists():
            raise ValueError(f"nieznany głos Phonona {voice!r} (dostępne: {', '.join(PHONON_VOICE_FILES)})")
        self.tts.add_voice(voice, str(vf))
        if self.tts.sample_rate != SAMPLE_RATE:
            raise RuntimeError(f"Phonon: częstotliwość {self.tts.sample_rate} ≠ {SAMPLE_RATE}")
        self.voice = voice

    def synth(self, text: str, seed: int = PHONON_SEED):
        return self.tts.synth(text, voice=self.voice, seed=seed, temperature=PHONON_TEMPERATURE)

    def close(self) -> None:
        self.pool.shutdown(wait=True)


# --- batch --------------------------------------------------------------------------------------------------------------
DAILY_SID_RE = re.compile(r"^d[1-9][0-9]*-b[0-9]{3}-[0-9]{2}$")


def daily_sentences(batch: dict) -> list[dict]:
    """Zdania „z codziennego języka” (games.daily) jako zdania syntetyczne do budowy audio: sentence_id = id elementu
    (d<książka>-b<batch>-NN), text = en, tokens = [{"t": fragment tekstu przyklejony do wyrazu, "upos": ...}] w tej samej
    kolejności co `toks` (tak samo jak w aplikacji: interpunkcja przyklejona do wyrazu). Pomija elementy bez en/toks."""
    out: list[dict] = []
    seen: set[str] = set()
    for ch in batch.get("chapters") or []:
        for x in ((ch.get("games") or {}).get("daily") or []):
            if not isinstance(x, dict) or not DAILY_SID_RE.match(str(x.get("id", ""))) or x["id"] in seen:
                continue
            en, toks = x.get("en"), x.get("toks")
            if not isinstance(en, str) or not en.strip() or not isinstance(toks, list) or len(toks) < 2:
                continue
            chunks, pos = [], 0
            for t in toks:
                w = str(t[0]).strip() if isinstance(t, list) and t else ""
                if not w:
                    chunks = []
                    break
                at = en.find(w, pos)
                if at < 0:
                    chunks.append(w)
                    continue
                a, b = at, at + len(w)
                while a > pos and not en[a - 1].isspace():
                    a -= 1
                while b < len(en) and not en[b].isspace():
                    b += 1
                chunks.append(en[a:b])
                pos = b
            if len(chunks) != len(toks):
                continue
            seen.add(x["id"])
            out.append({"sentence_id": x["id"], "text": en, "tokens": [{"t": c} for c in chunks], "daily": True})
    return out


def sentences_of(batch: dict) -> list[dict]:
    base = [s for ch in batch.get("chapters") or [] for s in ch.get("sentences") or []]
    return base + daily_sentences(batch)


def sentence_key(sentence: dict, voice: str, engine: str = "kokoro") -> str:
    tokens = [t.get("t") for t in sentence.get("tokens") or []]
    if engine == "phonon-31m":
        from .forced_align import FA_MODEL

        raw = json.dumps({"v": AUDIO_VERSION, "engine": engine, "model": PHONON["id"], "voice": voice, "seed": PHONON_SEED,
                          "temp": PHONON_TEMPERATURE, "text_v": PHONON_TEXT_VERSION, "fa": FA_MODEL["id"], "fa_v": PHONON_FA_VERSION,
                          "enc": FFMPEG_ENCODE, "tail": TAIL_KEY, "text": sentence["text"], "tokens": tokens},
                         ensure_ascii=False, sort_keys=True)
        return hashlib.sha256(raw.encode()).hexdigest()
    raw = json.dumps({"v": AUDIO_VERSION, "model": MODEL["id"], "voices": VOICES["id"], "voice": voice, "speed": SPEED,
                      "enc": FFMPEG_ENCODE, "tail": TAIL_KEY, "text": sentence["text"], "tokens": tokens,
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
    sents = [s for s in sents if not s.get("daily")]  # szybki start dotyczy tekstu książki; zdania daily są na końcu listy
    ids = [s["sentence_id"] for s in sents]
    if from_sid not in ids or k < 1:
        return []
    i = ids.index(from_sid)
    return list(range(i, min(len(sents), i + k)))


def build_batch(batch: dict, num: int | str, n: int, engine, voice: str, cache_dir: Path | None = None,
                delay_samples: int | None = None, deadline: float | None = None,
                select: set[int] | None = None, window: list[int] | None = None,
                engine_id: str | None = None) -> tuple[bytes, dict, dict]:
    """`window` (kolejne indeksy zdań) = szybki start: synteza i złożenie TYLKO tych zdań, metadane z `partial: true`
    (wycinki od 0, lista sid = podciąg batcha) — tymczasowy plik bNNN.mp3, który scalanie podmienia na pełny.
    `select` (indeksy zdań) = tryb shardu: syntetyzuje tylko te zdania do cache i zwraca (b"", {}, raport) bez składania
    pliku. Scalanie = wywołanie bez silnika (engine=None) po zebraniu cache wszystkich shardów (brak zdania ->
    MissingSentences). Złożony plik i metadane są te same co przy syntezie w jednym jobie (zdania są niezależne).
    Zwraca (bajty pliku bNNN.mp3, metadane audio/NNN.json, raport). Zdania z cache nie są syntetyzowane ponownie.
    `deadline` (time.time()) — po jego przekroczeniu DeadlineReached (gotowe zdania zostają w cache)."""
    engine_id = engine_name(getattr(engine, "name", None) or engine_id)
    phonon = engine_id == "phonon-31m"
    cache_dir = (Path(cache_dir).expanduser() if cache_dir else cache_root()) / voice
    cache_dir.mkdir(parents=True, exist_ok=True)
    sents = sentences_of(batch)
    if not sents:
        raise ValueError("batch bez zdań")
    delay = measure_encoder_delay() if delay_samples is None else delay_samples
    t0 = time.time()
    stats = {"sentences": len(sents), "cached": 0, "synth_s": 0.0, "audio_s": 0.0, "words_null": 0, "low_ratio": []}
    if phonon:
        stats.update({"engine": engine_id, "align_cpu_s": 0.0, "wait_s": 0.0, "retries": 0, "asr_low": []})
    pending: dict[str, object] = {}
    # Kokoro: kodowanie MP3 w wątku równolegle z syntezą następnego zdania; Phonon: wyrównanie + kodowanie w procesie
    # pomocniczym silnika (engine.pool)
    pool = ThreadPoolExecutor(max_workers=1)
    retry: list[tuple[str, dict]] = []
    # pomiar diagnostyczny: EG_PHONON_SERIAL=1 -> wyrównanie zdania czeka na koniec syntezy (bez nakładania): synth_s =
    # czysta synteza, wait_s = wyrównanie + MP3
    serial = phonon and os.environ.get("EG_PHONON_SERIAL") == "1"
    if phonon:
        stats["serial"] = serial

    def collect(key: str, fut) -> None:
        r = fut.result()
        if phonon and isinstance(r, dict):
            stats["align_cpu_s"] += r.get("fa_cpu_s", 0.0)
            if r.get("asr", 1) < PHONON_RETRY_ASR and r.get("seed") == PHONON_SEED:
                retry.append((key, r))

    def store(key: str, audio, words, ph, q):
        mp3 = encode_mp3(audio)
        (cache_dir / f"{key}.json").write_text(json.dumps({"words": words, "phonemes": ph, "q": q}, ensure_ascii=False))
        tmp = cache_dir / f"{key}.mp3.part"
        tmp.write_bytes(mp3)
        tmp.replace(cache_dir / f"{key}.mp3")

    try:
        keys = []
        by_key: dict[str, dict] = {}
        for si, s in enumerate(sents):
            key = sentence_key(s, voice, engine_id)
            by_key[key] = s
            keys.append(key)
            if (select is not None and si not in select) or (window is not None and si not in window):
                continue
            if (cache_dir / f"{key}.mp3").exists() and (cache_dir / f"{key}.json").exists():
                stats["cached"] += 1
                continue
            if deadline and time.time() > deadline:
                raise DeadlineReached(f"limit czasu: gotowe {len(keys) - 1}/{len(sents)} zdań (zapisane w cache)")
            if not has_speech(s["text"]):
                # nic do wymówienia: klip ciszy, words: null (kontrakt: brak czasów wyrazów), bez syntezy, wyrównania
                # i kontroli ASR (silnik dla pustego tekstu rzuca „nothing to synthesize” / „brak fonemów”)
                store(key, silent_audio(), None, "", {"silent": True, "tokens": len(s.get("tokens") or [])})
                stats["silent"] = stats.get("silent", 0) + 1
                continue
            if engine is None:
                missing = [x["sentence_id"] for x in sents
                           if not (cache_dir / f"{sentence_key(x, voice, engine_id)}.mp3").exists()]
                raise MissingSentences(f"brak {len(missing)}/{len(sents)} zdań w cache (np. {missing[:3]})")
            a = time.time()
            if phonon:
                text = phonon_text(s["text"])
                audio = engine.synth(text)
                stats["synth_s"] += time.time() - a
                pending[key] = engine.pool.submit(phonon_post_store, str(cache_dir), key, audio,
                                                  phonon_spoken(s.get("tokens") or []), len(s.get("tokens") or []),
                                                  text, PHONON_SEED)
            else:
                audio, words, ph, q = synth_sentence(engine, s)
                stats["synth_s"] += time.time() - a
                pending[key] = pool.submit(store, key, audio, words, ph, q)
            if len(pending) > (0 if serial else 2):
                w = time.time()
                for k in list(pending)[:(None if serial else -2)]:
                    collect(k, pending.pop(k))
                if phonon:
                    stats["wait_s"] += time.time() - w
        w = time.time()
        for k in list(pending):
            collect(k, pending.pop(k))
        if phonon:
            stats["wait_s"] += time.time() - w
            # ponowienie słabo zrozumiałych zdań z innym ziarnem (zostaje lepsze z dwóch)
            for key, r in retry:
                s = by_key[key]
                text = phonon_text(s["text"])
                a = time.time()
                audio = engine.synth(text, seed=PHONON_SEED + 1)
                stats["synth_s"] += time.time() - a
                r2 = engine.pool.submit(phonon_post_store, str(cache_dir), key, audio, phonon_spoken(s.get("tokens") or []),
                                        len(s.get("tokens") or []), text, PHONON_SEED + 1, True).result()
                stats["retries"] += 1
                stats["align_cpu_s"] += r2.get("fa_cpu_s", 0.0) if not r2.get("kept") else 0.0
                best = max(r.get("asr", 0), r2.get("asr", 0))
                if best < PHONON_RETRY_ASR:
                    stats["asr_low"].append([s["sentence_id"], best])
    finally:
        pool.shutdown(wait=True)

    for k in ("align_cpu_s", "wait_s"):
        if k in stats:
            stats[k] = round(stats[k], 1)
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
        elif not (info.get("q") or {}).get("silent"):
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
            "encoder_delay": round(dsec, 6), "gap_s": GAP_S, "engine": {"model": MODEL["id"], "speed": SPEED, "audio_version": AUDIO_VERSION}}
    if phonon:
        from .forced_align import FA_MODEL

        meta["engine"] = {"name": engine_id, "model": PHONON["id"], "seed": PHONON_SEED, "temperature": PHONON_TEMPERATURE,
                          "align": FA_MODEL["id"], "align_version": PHONON_FA_VERSION, "text_version": PHONON_TEXT_VERSION, "audio_version": AUDIO_VERSION}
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
    """Zgodność z KONTRAKTEM-AUDIO (pola wymagane; dodatkowe: encoder_delay, engine, partial, gap_s). Pusta lista = OK."""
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
    if "gap_s" in meta and not (isinstance(meta["gap_s"], (int, float)) and not isinstance(meta["gap_s"], bool)
                                and 0 <= meta["gap_s"] <= 2):
        err.append("gap_s: liczba sekund 0..2")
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
        if not (SID_RE.match(str(s["sid"])) or DAILY_SID_RE.match(str(s["sid"]))):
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


def verify_audio(data: bytes, meta: dict, silent: set[str] | None = None) -> dict:
    """Każdy wycinek b0..b1 dekodowany SAMODZIELNIE (ffmpeg): liczba próbek = ramki × 576, niecisza, mowa po opóźnieniu.
    `silent` = sid zdań bez nic do wymówienia (has_speech False) — ich wycinek MA być ciszą."""
    silent = silent or set()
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
        if s["sid"] in silent:
            if peak > 0.02:
                bad.append(f"{s['sid']}: zdanie bez mowy, a wycinek nie jest ciszą")
            continue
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


def cpu_model() -> str:
    """Model procesora runnera (różne runnery Actions mają różne CPU — do porównań czasów)."""
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                return f"{line.split(':', 1)[1].strip()} ×{os.cpu_count()}"
    except OSError:
        pass
    return ""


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
    eng = engine_name()
    voice = resolve_voice(raw_voice, eng)
    if not voice_valid(voice, eng):
        raise ValueError(f"Niepoprawny głos: {voice!r}")
    target = (raw_target or "").strip() or "books"
    if not re.fullmatch(r"books[A-Za-z0-9._-]*", target):
        raise ValueError(f"Niepoprawna gałąź: {target!r}")
    return num, voice, target


def is_book_start(num: int | str, sid: str) -> bool:
    """`sid` = pierwsze zdanie książki `num` (g<num>:c01:s0001; sid z konwencji batches.sentence_id, rozdziały i zdania od 1)."""
    m = re.fullmatch(r"g(\d+):c(\d+):s(\d+)", (sid or "").strip())
    return bool(m) and int(m.group(1)) == int(num) and int(m.group(2)) == 1 and int(m.group(3)) == 1


def cmd_quick_target(br, num: int, raw_batches: str, from_sid: str, force: bool, wait_text: bool = False,
                     save_manifest: Path | None = None) -> int:
    """Szybki start: batch zlecenia, do którego należy `from_sid` (first_sid..last_sid z manifestu, 1 zapytanie),
    i strażnik jak `check` (tekst ready, audio nie ready). Do GITHUB_OUTPUT: batch=N, skip=true|false, text=ready|wait.
    `wait_text` (audio-from-en, wywołanie z book.yml równolegle z tekstem): batch bez gotowego tekstu NIE jest pomijany —
    synteza czeka na plik częściowy z samym angielskim (audio_text.wait_for_text)."""
    from .batches import _sid_order

    try:
        m, _ = br.get_json(f"books/{num}/manifest.json")
    except (RuntimeError, ValueError) as e:
        print(f"[audio] szybki start: manifest niedostępny ({e}) — pomijam")
        _gh_output(skip="true", reason="error")
        return 0
    batches = (m or {}).get("batches") or []
    if not batches and wait_text and is_book_start(num, from_sid):
        # Nowa książka (04.12.2026, tor H): manifest powstaje dopiero po odpowiedziach modelu językowego dla batcha 1, a
        # pierwsze zdanie książki (c01:s0001 — pierwszy rekord segmentacji) należy do batcha 1 z definicji (plan_batches idzie
        # od początku książki). Bez czekania na manifest: tekst okna = plik częściowy EN z joba tekstu (batches/001.partial.json,
        # zapis zaraz po segmentacji prefiksu i anotacji) — te same sid co pełny batch, bo liczy je ten sam przebieg.
        try:
            wanted = set(parse_batches(raw_batches.strip().strip("[]"), 10**6))
        except ValueError as e:
            print(f"[audio] szybki start: {e} — pomijam")
            _gh_output(skip="true", reason="bad-input")
            return 0
        if 1 not in wanted:
            print(f"[audio] szybki start: nowa książka, batch 1 spoza zlecenia {raw_batches} — pomijam")
            _gh_output(skip="true", reason="not-in-range", batch="1")
            return 0
        print(f"[audio] szybki start: nowa książka (brak manifestu) — {from_sid} = początek książki -> batch 1, "
              "tekst z pliku częściowego EN (bez czekania na manifest)")
        _gh_output(skip="false", reason="todo", batch="1", text="wait", newbook="true")
        return 0
    if save_manifest is not None and m:
        # tor K: tekst okna liczony w jobie audio (quick_text local) bierze granice batcha i text_hash z tego manifestu
        save_manifest.parent.mkdir(parents=True, exist_ok=True)
        save_manifest.write_text(json.dumps(m, ensure_ascii=False), encoding="utf-8")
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
        if b.get("status") != "ready" and not wait_text:
            print(f"[audio] szybki start: tekst batcha {n}: {b.get('status')} — pomijam")
            _gh_output(skip="true", reason="text-not-ready", batch=str(n))
            return 0
        if b.get("audio") == "ready" and not force:
            print(f"[audio] szybki start: audio batcha {n} już ready — pomijam")
            _gh_output(skip="true", reason="audio-ready", batch=str(n))
            return 0
        # audio-from-en: tekst batcha jeszcze w drodze -> synteza z pliku częściowego EN (build --text-wait), bez tłumaczenia
        text = "ready" if b.get("status") == "ready" else "wait"
        print(f"[audio] szybki start: {from_sid} -> batch {n} (tekst: {b.get('status')})")
        _gh_output(skip="false", reason="todo", batch=str(n), text=text)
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
    mo.add_argument("--engine", default=None, help="kokoro | phonon-31m (domyślnie EG_TTS_ENGINE albo kokoro)")
    b = sub.add_parser("build", help="synteza + MP3 + metadane (lokalnie, bez uploadu)")
    b.add_argument("--book", type=int, required=True)
    b.add_argument("--batch", type=int, required=True)
    b.add_argument("--out", type=Path, default=Path("out/audio"))
    b.add_argument("--batch-file", type=Path, help="lokalny batches/NNN.json (domyślnie z gałęzi przez Contents API)")
    b.add_argument("--voice", default="")
    b.add_argument("--engine", default=None, help="kokoro | phonon-31m (domyślnie EG_TTS_ENGINE albo kokoro)")
    b.add_argument("--models", type=Path)
    b.add_argument("--cache", type=Path)
    b.add_argument("--verify", action="store_true", help="dekoduj każdy wycinek osobno i sprawdź")
    b.add_argument("--shard", type=int, help="tylko zdania shardu I (z --shards N): synteza do cache, bez pliku/metadanych")
    b.add_argument("--shards", type=int, default=1)
    b.add_argument("--window-from", default="", help="szybki start: sid zdania czytelnika (z --window K)")
    b.add_argument("--window", type=int, default=0, help="szybki start: liczba zdań od --window-from")
    b.add_argument("--merge", action="store_true", help="złóż plik i metadane z cache (bez modelu); brak zdań -> kod 3")
    b.add_argument("--text-wait", type=float, default=0, help="audio-from-en (z --window-from): model najpierw, potem czekaj "
                   "najwyżej S s na tekst okna (NNN.partial.json, także sam angielski, albo NNN.json) zamiast czytać NNN.json")
    b.add_argument("--text-local", type=Path, help="tor K (z --text-wait): tekst okna liczony w tym jobie (quick_text local); "
                   "pierwszy gotowy z: ten plik, gałąź; <plik>.failed = tylko gałąź")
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
    qt.add_argument("--wait-text", action="store_true", help="audio-from-en: batch bez gotowego tekstu -> text=wait (nie pomijaj)")
    qt.add_argument("--save-manifest", type=Path, help="tor K: zapisz pobrany manifest (dla quick_text local)")
    a = p.parse_args(argv)

    if a.cmd == "mp3libs":
        from . import mp3codec

        t0 = time.time()
        d = mp3codec.install(a.dir)
        print(f"[audio] biblioteki MP3 OK w {d} ({time.time() - t0:.1f} s): {mp3codec.LIBS_VERSION}")
        return 0

    if a.cmd == "models":
        eng = engine_name(a.engine)
        mp, vp = ensure_models(a.dir, engine=eng)
        print(f"[audio] modele {eng} OK: {mp}, {vp} ({vp.stat().st_size} B)")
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
        return cmd_quick_target(br, int(num), a.batches, a.from_sid, a.force, a.wait_text, a.save_manifest)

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
        try:
            eng = engine_name(a.engine)
        except ValueError as e:
            print(f"BŁĄD: {e}", file=sys.stderr)
            return 2
        voice = resolve_voice(a.voice or os.environ.get("EG_VOICE"), eng)
        if not voice_valid(voice, eng):
            print(f"BŁĄD: niepoprawny głos {voice!r}", file=sys.stderr)
            return 2

        def make_engine():
            """Silnik syntezy (jedno miejsce wyboru silnika — szybki start z angielskiego działa z każdym)."""
            mp, vp = ensure_models(a.models, engine=eng)
            return PhononEngine(mp, vp, voice) if eng == "phonon-31m" else Engine(mp, vp, voice)

        early = None
        if a.text_wait > 0 and a.window_from and not a.batch_file and not a.merge:
            # audio-from-en: model ładuje się w czasie, gdy tekst okna jest jeszcze liczony (book.yml, job build)
            from .audio_text import wait_for_text

            t_load = time.time()
            early = (make_engine(), time.time() - t_load)
            batch, kind, waited = wait_for_text(GitHubBranch.from_env(), a.book, a.batch, a.window_from, a.text_wait,
                                                local=a.text_local)
            _gh_output(text=kind, text_wait_s=str(waited))
            if batch is None:
                print(f"[audio] szybki start: brak tekstu okna po {waited} s — pominięty")
                _gh_output(window="false")
                return 0
            out.mkdir(parents=True, exist_ok=True)
            (out / f"text-{a.batch:03d}.json").write_text(json.dumps(batch, ensure_ascii=False), encoding="utf-8")
        else:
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
        if early is not None:
            engine, load_s = early
        else:
            if not a.merge:
                engine = make_engine()
            load_s = time.time() - t0
        dl = float(os.environ.get("EG_AUDIO_DEADLINE_SECONDS") or 0)
        try:
            data, meta, stats = build_batch(batch, a.book, a.batch, engine, voice, a.cache,
                                            deadline=(time.time() + dl) if dl > 0 else None, select=select, window=window,
                                            engine_id=eng)
        except (DeadlineReached, MissingSentences) as e:
            print(f"WZNOWIENIE: {e}", file=sys.stderr)
            return 3
        finally:
            if hasattr(engine, "close"):
                engine.close()
        stats["cpu"] = cpu_model()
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
            stats["verify"] = verify_audio(data, meta, {x["sentence_id"] for x in sentences_of(batch)
                                                        if not has_speech(x["text"])})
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
