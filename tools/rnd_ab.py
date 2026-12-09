"""Porownanie A (czasy slow Whisper small.en) i B (wyrownanie wymuszone MFA) dla jednego filmu.
Uzycie: python tools/rnd_ab.py VIDEO_ID  (zmienne: PROXY; MFA w PATH)
Wynik: /tmp/ab/ab_<id>.json  (metryki, czasy krokow, slowa A i B)."""
import json, os, re, glob, subprocess, sys, time, math, statistics, shutil
import yt_dlp

VID = sys.argv[1]
PROXY = os.environ["PROXY"]
OUT = "/tmp/ab"; os.makedirs(OUT, exist_ok=True)
T = {}
def tic(k): T[k] = time.time()
def toc(k): T[k] = round(time.time() - T[k], 1)
def mask(s): return str(s).replace(PROXY, "***")[:300]
def log(*a): print(*a, flush=True)

rec = {"id": VID, "timing_s": {}}
# --- metadane
tic("meta")
base = {"proxy": PROXY, "quiet": True, "no_warnings": True, "retries": 3, "socket_timeout": 30}
info = None
for i in range(4):
    try:
        info = yt_dlp.YoutubeDL(base).extract_info(f"https://www.youtube.com/watch?v={VID}", download=False); break
    except Exception as e:
        log("meta fail", mask(e)); time.sleep(5 * (i + 1))
toc("meta")
if not info:
    rec["status"] = "meta_failed"; json.dump(rec, open(f"{OUT}/ab_{VID}.json", "w")); sys.exit(0)
rec.update({"title": info["title"], "channel": info["channel"], "duration": info["duration"],
            "embed": info.get("playable_in_embed")})
log("META", VID, info["title"], info["duration"])

# --- pobranie audio
tic("download")
raw = f"{OUT}/{VID}.raw"
for f in glob.glob(raw + "*"): os.remove(f)
for i in range(4):
    subprocess.run(["yt-dlp", "--proxy", PROXY, "-f", "bestaudio", "-o", raw + ".%(ext)s", "--retries", "3",
                    f"https://www.youtube.com/watch?v={VID}"], capture_output=True, text=True)
    if glob.glob(raw + ".*"): break
    time.sleep(8)
toc("download")
src = glob.glob(raw + ".*")
if not src:
    rec["status"] = "download_failed"; rec["timing_s"] = T; json.dump(rec, open(f"{OUT}/ab_{VID}.json", "w")); sys.exit(0)
rec["download_bytes"] = os.path.getsize(src[0])
wav = f"{OUT}/{VID}.wav"
subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", src[0], "-ac", "1", "-ar", "16000", wav], check=True)

# --- A: Whisper
tic("whisper")
from faster_whisper import WhisperModel
model = WhisperModel("small.en", device="cpu", compute_type="int8")
segs, _ = model.transcribe(wav, language="en", word_timestamps=True, vad_filter=False, beam_size=5)
words = []
for s in segs:
    for w in s.words: words.append({"w": w.word.strip(), "s": round(w.start, 3), "e": round(w.end, 3)})
toc("whisper")
log("WHISPER", VID, len(words), "slow", T["whisper"], "s")

def sentences(ws):
    out, cur = [], []
    def flush():
        if cur: out.append(list(cur))
    for w in ws:
        cur.append(w); t = w["w"]
        if re.search(r"[.?!…]$", t) or (len(cur) >= 12 and re.search(r"[,;:]$", t)) or len(cur) >= 15:
            flush(); cur.clear()
    flush(); return out
sents = sentences(words)
def norm(w): return re.sub(r"[^a-z0-9'-]", "", w.lower().replace("’", "'"))

# --- B: MFA na klipach = zdania Whispera (dopelnienie 0,25 s)
tic("mfa_prep")
corp = f"{OUT}/corpus_{VID}"; shutil.rmtree(corp, ignore_errors=True); os.makedirs(corp)
PAD = 0.25; meta = []
for i, sw in enumerate(sents):
    toks = [norm(w["w"]) for w in sw]
    keep = [j for j, t in enumerate(toks) if t]
    if not keep: continue
    t0 = max(0.0, sw[0]["s"] - PAD); t1 = sw[-1]["e"] + PAD
    name = f"{VID}_{i:05d}"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-ss", f"{t0:.3f}", "-to", f"{t1:.3f}", "-i", wav,
                    f"{corp}/{name}.wav"], check=True)
    open(f"{corp}/{name}.lab", "w").write(" ".join(toks[j] for j in keep))
    meta.append({"name": name, "i": i, "t0": t0, "keep": keep})
toc("mfa_prep")
tic("mfa")
outd = f"{OUT}/mfa_{VID}"; shutil.rmtree(outd, ignore_errors=True)
p = subprocess.run(["conda", "run", "--no-capture-output", "-n", "aligner", "mfa", "align", "--clean", "--single_speaker", "--beam", "100", "--retry_beam", "400",
                    "--output_format", "json", "--num_jobs", "2", corp, "english_us_arpa", "english_us_arpa", outd],
                   capture_output=True, text=True)
toc("mfa")
log("MFA rc", p.returncode, T["mfa"], "s")
if p.returncode != 0:
    log("MFA STDOUT", (p.stdout or "")[-1500]); log("MFA STDERR", (p.stderr or "")[-1500])
    log("CORPUS", subprocess.run(f"ls -la {corp} | head -8; ls -ld {corp}", shell=True, capture_output=True, text=True).stdout)
    h = subprocess.run(["conda", "run", "-n", "aligner", "mfa", "align", "--help"], capture_output=True, text=True)
    log("MFA HELP", ((h.stdout or "") + (h.stderr or ""))[:3500])
if p.returncode != 0 and not glob.glob(f"{outd}/*.json"):
    rec.update({"status": "mfa_failed", "timing_s": T, "mfa_err": ((p.stdout or "") + (p.stderr or ""))[-1500:], "words_a": len(words)})
    json.dump(rec, open(f"{OUT}/ab_{VID}.json", "w"), ensure_ascii=False); sys.exit(0)

# --- zestawienie A vs B
pairs, skipped = [], 0
sent_out = []
for m in meta:
    f = f"{outd}/{m['name']}.json"
    sw = sents[m["i"]]
    if not os.path.exists(f): skipped += 1; continue
    try:
        d = json.load(open(f))
        ents = [e for e in d["tiers"]["words"]["entries"] if e[2] not in ("", "<eps>")]
    except Exception:
        skipped += 1; continue
    if len(ents) != len(m["keep"]): skipped += 1; continue
    bw = []
    for j, e in zip(m["keep"], ents):
        a = sw[j]; b = {"s": round(m["t0"] + e[0], 3), "e": round(m["t0"] + e[1], 3), "unk": e[2] == "<unk>"}
        bw.append({"w": a["w"], "as": a["s"], "ae": a["e"], "bs": b["s"], "be": b["e"], "unk": b["unk"]})
        pairs.append((a["s"], b["s"], a["e"], b["e"], b["unk"]))
    sent_out.append({"i": m["i"], "text": " ".join(w["w"] for w in sw), "words": bw})
log("PAIRED", len(pairs), "slow z", len(words), "pominiete zdania", skipped, "z", len(meta))

def stats(xs):
    if not xs: return None
    a = sorted(abs(x) for x in xs)
    return {"n": len(xs), "median_signed": round(statistics.median(xs), 3), "mean_abs": round(sum(a) / len(a), 3),
            "median_abs": round(statistics.median(a), 3), "p95_abs": round(a[int(0.95 * (len(a) - 1))], 3), "max_abs": round(a[-1], 3)}
ds = [b - a for a, b, _, _, _ in pairs]; de = [b - a for _, _, a, b, _ in pairs]
met = {"words_total": len(words), "words_paired": len(pairs), "unk_words": sum(1 for p_ in pairs if p_[4]),
       "sentences_total": len(meta), "sentences_skipped": skipped, "start_diff_s": stats(ds), "end_diff_s": stats(de)}
# czy B zmienia cieciee w odtwarzaczu YT (pelne sekundy): poczatek floor, koniec ceil, na poziomie zdan
chg = tot = 0
for s in sent_out:
    w = s["words"]; as_, ae, bs, be = w[0]["as"], w[-1]["ae"], w[0]["bs"], w[-1]["be"]
    tot += 1
    if math.floor(as_) != math.floor(bs) or math.ceil(ae) != math.ceil(be): chg += 1
met["sentence_cut_changes_in_full_second_player"] = {"changed": chg, "total": tot}
rec.update({"status": "ok", "timing_s": T, "metrics": met, "sentences": sent_out})
json.dump(rec, open(f"{OUT}/ab_{VID}.json", "w"), ensure_ascii=False)
log("METRICS", json.dumps(met), "TIMING", json.dumps(T))
