"""Wymuszone wyrównanie (forced alignment) tekstu zdania do nagrania — czasy wyrazów dla silników TTS, które ich nie
zwracają (Phonon 31m: oficjalny runtime `ptts` daje tylko falę).

Model: wav2vec2-base-960h (Facebook/Meta, Apache-2.0) w eksporcie ONNX (Xenova/wav2vec2-base-960h, przypięta rewizja,
sha256 w FA_MODEL), wykonywany przez onnxruntime — bez torcha. Akustyczny model CTC (connectionist temporal classification)
daje dla każdej ramki 20 ms log-prawdopodobieństwa 32 znaków (A–Z, apostrof, „|” = granica wyrazu, blank). Wyrównanie =
najbardziej prawdopodobna ścieżka CTC dokładnie przez znaki transkryptu (algorytm Viterbiego jak `torchaudio.functional.
forced_align`, tu w numpy). Czas wyrazu = od pierwszej do ostatniej ramki jego liter.

Transkrypt buduje wywołujący: jeden wpis na token zdania (lista może mieć puste wpisy — interpunkcja; te tokeny nie
dostają czasu i `audio_build.word_times` daje im odcinek zerowy na granicy sąsiadów). Liczba tokenów się nie zmienia.

Warianty (EG_PHONON_TIMING, `timing_mode`): `ctc` = model fp32; `ctc-int8` (domyślny) = ten sam model z MatMul w int8
(plik pochodny, `quantize_int8`) — czasy identyczne, ~40% mniej CPU. Czasy z uwagi Phonona (`attn`, jak blixt/phonon)
niedostępne: runtime `ptts` nie wystawia wag uwagi.

Użycie:
    al = Aligner(model_path)                    # sesja ORT ładowana raz
    spans = al.align(audio_24k, ["MISSUS", "RACHEL", ""])   # [(start_s, end_s) | None] na wpis
"""

from __future__ import annotations

import re
import unicodedata

FA_SAMPLE_RATE = 16000
FA_FRAME_S = 0.02  # krok ramek wav2vec2 (320 próbek przy 16 kHz)
FA_MODEL = {  # fp32 (wariant `ctc`); źródło wariantu `ctc-int8`
    "id": "wav2vec2-base-960h-onnx-fp32@a19f851b",
    "file": "wav2vec2-base-960h-fp32.onnx",
    "url": "https://huggingface.co/Xenova/wav2vec2-base-960h/resolve/a19f851b3d42865797e410752b4c570c871e4825/"
           "onnx/model.onnx",
    "sha256": "e46614273f03ff4b87923a965e417fa72004825522cb007c9c25633b8475490d",
    "bytes": 377887594,
}
# Wariant `ctc-int8` (04.12.2026): ten sam model z mnożeniami macierzy (MatMul, transformer) w int8 — kwantyzacja
# dynamiczna onnxruntime, wagi QInt8 per kanał z reduce_range (7 bitów: bez nasycenia akumulatora int16 na CPU bez VNNI,
# np. AMD EPYC 7763 / AVX2; bez reduce_range czasy rozjeżdżały się tam o 180 ms). Splot ekstraktora cech zostaje fp32
# (gotowy eksport int8 z HF kwantyzuje też sploty i jest na CPU 1,8× WOLNIEJSZY od fp32). Plik pochodny liczony raz z fp32
# przy `audio_build models` (onnx + onnxruntime przypięte w requirements -> te same bajty, sha256 sprawdzane).
# Zmierzone (batch 5 książki 45, Phonon/Easton, 1 wątek): koszt modelu 147 -> 88 ms CPU na sekundę nagrania (EPYC 9V74),
# czasy wyrazów identyczne jak fp32 (mediana i p90 różnicy 0 ms; względem natywnych czasów Kokoro 17/47 ms start).
FA_MODEL_INT8 = {
    "id": "wav2vec2-base-960h-onnx-mm-int8rr@a19f851b",
    "file": "wav2vec2-base-960h-mm-int8rr.onnx",
    "from": FA_MODEL["file"],
    "quant": {"op_types_to_quantize": ["MatMul"], "weight_type": "QInt8", "per_channel": True, "reduce_range": True},
    "sha256": "c9567efbe9c1b350c00a89a4cc9afa8456e83f0a632847ac176db66d8dee9a4a",
}
# Źródło czasów wyrazów Phonona (EG_PHONON_TIMING). `attn` (uwaga modelu jak w runtime przeglądarkowym blixt/phonon) nie
# jest dostępne: `ptts` nie wystawia wag uwagi (zob. docs w raporcie z 04.12.2026).
TIMING_MODES = {"ctc": FA_MODEL, "ctc-int8": FA_MODEL_INT8}
TIMING_DEFAULT = "ctc-int8"


def timing_mode(raw: str | None = None) -> str:
    """Wariant wyrównania: argument > EG_PHONON_TIMING > TIMING_DEFAULT. Nieznana nazwa -> ValueError."""
    import os

    m = (raw if raw is not None else os.environ.get("EG_PHONON_TIMING", "")).strip().lower() or TIMING_DEFAULT
    if m not in TIMING_MODES:
        raise ValueError(f"EG_PHONON_TIMING={m!r}: dostępne {', '.join(TIMING_MODES)}")
    return m


def timing_model(raw: str | None = None) -> dict:
    """Spec modelu wyrównania dla wariantu (id trafia do klucza cache zdań)."""
    return TIMING_MODES[timing_mode(raw)]


def quantize_int8(src, dst) -> None:
    """Plik wariantu `ctc-int8` z modelu fp32 (onnxruntime.quantization; wymaga pakietu onnx)."""
    from onnxruntime.quantization import QuantType, quantize_dynamic

    q = dict(FA_MODEL_INT8["quant"])
    q["weight_type"] = getattr(QuantType, q["weight_type"])
    quantize_dynamic(str(src), str(dst), **q)


# Kalibracja względem natywnych czasów Kokoro (książka 45, batch 5: 249 zdań, 3547 wyrazów): ścieżka CTC zaczyna i kończy
# wyraz wcześniej (mediana -30 / -54 ms). Przesunięcie + `tighten` (cisza) -> mediana błędu 17 ms (start) / 22 ms (koniec),
# p90 47 / 63 ms; bez korekty 34 / 54 ms (p90 68 / 103 ms).
FA_START_SHIFT_S = 0.03
FA_END_SHIFT_S = 0.05
# vocab.json modelu (Xenova/wav2vec2-base-960h = facebook/wav2vec2-base-960h)
VOCAB = {"<pad>": 0, "<s>": 1, "</s>": 2, "<unk>": 3, "|": 4, "E": 5, "T": 6, "A": 7, "O": 8, "N": 9, "I": 10, "H": 11,
         "S": 12, "R": 13, "D": 14, "L": 15, "U": 16, "M": 17, "W": 18, "C": 19, "F": 20, "G": 21, "Y": 22, "P": 23,
         "B": 24, "V": 25, "K": 26, "'": 27, "X": 28, "J": 29, "Q": 30, "Z": 31}
BLANK = 0
SEP = VOCAB["|"]

_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
         "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]


def number_words(n: int) -> str:
    """Liczba całkowita 0..999 999 po angielsku (tylko na potrzeby transkryptu wyrównania)."""
    if n < 20:
        return _ONES[n]
    if n < 100:
        return _TENS[n // 10] + ("" if n % 10 == 0 else " " + _ONES[n % 10])
    if n < 1000:
        return _ONES[n // 100] + " hundred" + ("" if n % 100 == 0 else " " + number_words(n % 100))
    if n < 1_000_000:
        return number_words(n // 1000) + " thousand" + ("" if n % 1000 == 0 else " " + number_words(n % 1000))
    return " ".join(_ONES[int(d)] for d in str(n))


def transcript_word(spoken: str) -> str:
    """Wyraz (już w formie wymawianej, np. „Missus”) -> litery modelu: A–Z i apostrof, „|” między członami
    (łącznik, liczby wielowyrazowe). Pusty wynik = token bez dźwięku (interpunkcja)."""
    s = unicodedata.normalize("NFKD", spoken)
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"\d+", lambda m: " " + number_words(int(m.group())) + " ", s)
    s = s.upper().replace("’", "'")
    parts = [re.sub(r"[^A-Z']", "", p).strip("'") for p in re.split(r"[\s\-–—/]+", s)]
    return "|".join(p for p in parts if p)


def resample_24k_to_16k(x):
    """24 kHz -> 16 kHz (×2, filtr dolnoprzepustowy okno Kaisera, ÷3) — numpy, bez scipy."""
    import numpy as np

    x = np.asarray(x, dtype=np.float32)
    up = np.zeros(len(x) * 2, dtype=np.float32)
    up[::2] = x
    taps = 97
    n = np.arange(taps) - (taps - 1) / 2
    fc = 7600.0 / 48000.0  # odcięcie (Nyquist wyjścia 8 kHz) przy 48 kHz
    h = 2 * fc * np.sinc(2 * fc * n) * np.kaiser(taps, 8.0)
    h = (h / h.sum() * 2).astype(np.float32)  # ×2: kompensacja wstawionych zer
    y = np.convolve(up, h, mode="same")
    return y[::3].astype(np.float32)


class Aligner:
    """Sesja ORT wav2vec2 (CTC) + Viterbi. `threads` = intra_op_num_threads (1 = osobny rdzeń obok syntezy)."""

    def __init__(self, model_path, threads: int = 1) -> None:
        import onnxruntime as ort

        so = ort.SessionOptions()
        so.intra_op_num_threads = max(1, int(threads))
        so.inter_op_num_threads = 1
        self.sess = ort.InferenceSession(str(model_path), so, providers=["CPUExecutionProvider"])
        self.input = self.sess.get_inputs()[0].name

    def logprobs(self, audio_24k):
        import numpy as np

        x = resample_24k_to_16k(audio_24k)
        x = (x - x.mean()) / np.sqrt(x.var() + 1e-7)  # do_normalize (preprocessor_config.json)
        logits = self.sess.run(None, {self.input: x[None, :].astype(np.float32)})[0][0]
        m = logits.max(axis=1, keepdims=True)
        return logits - m - np.log(np.exp(logits - m).sum(axis=1, keepdims=True))

    def align(self, audio_24k, words: list[str]) -> list[tuple[float, float] | None]:
        """Czas (start, koniec) w sekundach od początku `audio_24k` dla każdego wpisu `words` (litery jak
        `transcript_word`); pusty wpis albo brak ścieżki -> None."""
        lp = self.logprobs(audio_24k)
        return align_logprobs(lp, words)

    def greedy(self, audio_24k) -> str:
        """Rozpoznanie zachłanne (kontrola zrozumiałości bez transkryptu)."""
        import numpy as np

        ids = self.logprobs(audio_24k).argmax(1)
        inv = {v: k for k, v in VOCAB.items()}
        out, prev = [], -1
        for i in ids:
            if i != prev and i != BLANK:
                out.append(inv.get(int(i), ""))
            prev = i
        return "".join(out).replace("|", " ").strip()


def align_logprobs(lp, words: list[str]) -> list[tuple[float, float] | None]:
    import numpy as np

    toks: list[int] = []
    owner: list[int] = []  # indeks wpisu `words` dla każdego znaku (separator „|” między wpisami = -1)
    for wi, w in enumerate(words):
        if not w:
            continue
        if toks:
            toks.append(SEP)
            owner.append(-1)
        for c in w:
            toks.append(VOCAB.get(c, VOCAB["<unk>"]))
            owner.append(wi if c != "|" else -1)
    out: list[tuple[float, float] | None] = [None] * len(words)
    if not toks:
        return out
    path = ctc_viterbi(lp, toks)
    if path is None:
        return out
    for k, (f0, f1) in enumerate(path):
        wi = owner[k]
        if wi < 0:
            continue
        s, e = f0 * FA_FRAME_S + FA_START_SHIFT_S, (f1 + 1) * FA_FRAME_S + FA_END_SHIFT_S
        cur = out[wi]
        out[wi] = (s, e) if cur is None else (min(cur[0], s), max(cur[1], e))
    tmax = lp.shape[0] * FA_FRAME_S
    return [None if x is None else (min(x[0], tmax), min(x[1], tmax)) for x in out]


def ctc_viterbi(lp, toks: list[int]):
    """Najlepsza ścieżka CTC przez `toks` (z blankami między i na brzegach). Zwraca [(pierwsza, ostatnia ramka)] na znak
    albo None, gdy nagranie ma za mało ramek."""
    import numpy as np

    T = lp.shape[0]
    L = len(toks)
    S = 2 * L + 1
    if T < L:
        return None
    lab = np.full(S, BLANK, dtype=np.int64)
    lab[1::2] = toks
    # przejście s-2 -> s dozwolone dla znaku różnego od znaku dwa stany wcześniej
    skip = np.zeros(S, dtype=bool)
    skip[3::2] = lab[3::2] != lab[1:-2:2]
    NEG = -1e30
    alpha = np.full(S, NEG, dtype=np.float64)
    alpha[0] = lp[0, lab[0]]
    alpha[1] = lp[0, lab[1]]
    bp = np.zeros((T, S), dtype=np.int8)  # 0 = z s, 1 = z s-1, 2 = z s-2
    emit = lp[:, lab]  # [T, S]
    for t in range(1, T):
        a0 = alpha
        a1 = np.concatenate(([NEG], alpha[:-1]))
        a2 = np.where(skip, np.concatenate(([NEG, NEG], alpha[:-2])), NEG)
        stack = np.stack([a0, a1, a2])
        best = stack.argmax(0)
        alpha = stack[best, np.arange(S)] + emit[t]
        bp[t] = best
    s = S - 1 if alpha[S - 1] >= alpha[S - 2] else S - 2
    if alpha[s] <= NEG / 2:
        return None
    states = np.empty(T, dtype=np.int64)
    for t in range(T - 1, -1, -1):
        states[t] = s
        s -= int(bp[t, s])
    spans: list[list[int]] = [[-1, -1] for _ in range(L)]
    for t, st in enumerate(states):
        if st % 2 == 1:
            k = st // 2
            if spans[k][0] < 0:
                spans[k][0] = t
            spans[k][1] = t
    return [(a, b) for a, b in spans]
