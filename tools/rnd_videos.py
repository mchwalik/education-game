import json, os, re, glob, subprocess, statistics, difflib, time
import yt_dlp
PROXY = os.environ["PROXY"]
REF = "WPfrhJYZXEY"
OUT = "/tmp/vid"; os.makedirs(OUT, exist_ok=True)
def Y(o):
    b = {"proxy": PROXY, "quiet": True, "no_warnings": True, "retries": 3, "socket_timeout": 30}; b.update(o); return yt_dlp.YoutubeDL(b)
def retry(fn, n=4):
    last = None
    for i in range(n):
        try: return fn()
        except Exception as e: last = str(e).replace(PROXY, "***")[:200]; time.sleep(5 * (i + 1))
    raise RuntimeError(last)
ref = retry(lambda: Y({}).extract_info(f"https://www.youtube.com/watch?v={REF}", download=False))
D = ref["duration"]; print("REF", ref["title"], ref["channel"], D, "embed", ref.get("playable_in_embed"), flush=True)
chosen = [{"id": REF, "title": ref["title"], "channel": ref["channel"], "duration": D, "views": ref.get("view_count"), "embed": ref.get("playable_in_embed")}]
seen = {REF}; chans = {ref["channel"]}; cand = []
for q in ["movie quotes that hit harder than life", "best movie quotes scenes compilation", "iconic movie quotes compilation scenes"]:
    try:
        r = retry(lambda: Y({"extract_flat": True}).extract_info(f"ytsearch15:{q}", download=False))
    except Exception as e: print("search fail", q, e); continue
    for e in r.get("entries", []):
        if not e or e["id"] in seen or not e.get("duration"): continue
        seen.add(e["id"])
        if D * 0.5 <= e["duration"] <= min(D * 2, 900) and re.search(r"quote", e.get("title", ""), re.I):
            cand.append(e)
cand.sort(key=lambda e: -(e.get("view_count") or 0))
print("candidates", [(e["id"], e["title"][:50], e["duration"], e.get("view_count")) for e in cand[:10]], flush=True)
for e in cand:
    if len(chosen) >= 3: break
    if (e.get("channel") or e.get("uploader")) in chans: continue
    try: info = retry(lambda: Y({}).extract_info(f"https://www.youtube.com/watch?v={e['id']}", download=False), 2)
    except Exception as ex: print("info fail", e["id"], ex); continue
    if info.get("playable_in_embed"):
        chosen.append({"id": e["id"], "title": info["title"], "channel": info["channel"], "duration": info["duration"], "views": info.get("view_count"), "embed": True}); chans.add(info["channel"])
print("CHOSEN", [(c["id"], c["title"], c["channel"], c["duration"]) for c in chosen], flush=True)
from faster_whisper import WhisperModel
model = WhisperModel("small.en", device="cpu", compute_type="int8")
def sentences(words):
    out, cur = [], []
    def flush():
        if cur: out.append({"s": cur[0]["s"], "e": cur[-1]["e"], "text": " ".join(w["w"] for w in cur).strip()})
    for w in words:
        cur.append(w)
        t = w["w"].strip()
        if re.search(r"[.?!…]$", t) or (len(cur) >= 12 and re.search(r"[,;:]$", t)) or len(cur) >= 15:
            flush(); cur.clear()
    flush(); return out
res = []
for c in chosen:
    vid = c["id"]; rec = dict(c)
    try:
        raw = f"{OUT}/{vid}.raw"
        for f in glob.glob(raw + "*"): os.remove(f)
        for i in range(4):
            subprocess.run(["yt-dlp", "--proxy", PROXY, "-f", "bestaudio", "-o", raw + ".%(ext)s", "--retries", "3", f"https://www.youtube.com/watch?v={vid}"], capture_output=True, text=True)
            if glob.glob(raw + ".*"): break
            time.sleep(8)
        src = glob.glob(raw + ".*")
        if not src: rec["status"] = "download_failed"; res.append(rec); print(vid, "download_failed", flush=True); continue
        wav = f"{OUT}/{vid}.wav"
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", src[0], "-ac", "1", "-ar", "16000", wav], check=True)
        segs, info = model.transcribe(wav, language="en", word_timestamps=True, vad_filter=False, beam_size=5)
        words = []
        for s in segs:
            for w in s.words: words.append({"w": w.word.strip(), "s": round(w.start, 2), "e": round(w.end, 2)})
        rec["words"] = words; rec["sentences"] = sentences(words); rec["status"] = "ok"
        print(vid, "ok", len(words), "words", len(rec["sentences"]), "sentences", flush=True)
    except Exception as ex:
        rec["status"] = "error"; rec["error"] = str(ex).replace(PROXY, "***")[:300]; print(vid, "error", rec["error"], flush=True)
    res.append(rec)
json.dump(res, open(f"{OUT}/videos.json", "w"), ensure_ascii=False)
