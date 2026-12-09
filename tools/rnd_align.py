import json, os, re, subprocess, glob, difflib, statistics
PROXY = os.environ["PROXY"]
OUT = "/tmp/align"; os.makedirs(OUT, exist_ok=True)
V = json.load(open("tools/rnd_data.json"))
from faster_whisper import WhisperModel
model = WhisperModel("small.en", device="cpu", compute_type="int8")
def norm(w): return re.sub(r"[^a-z0-9']", "", w.lower().replace("’", "'"))
res = []
for v in V:
    vid = v["id"]; wav = f"{OUT}/{vid}.wav"; rec = {"id": vid, "rank": v["rank"], "film": v["film"]}
    try:
        raw = f"{OUT}/{vid}.raw"
        for f in glob.glob(raw + "*"): os.remove(f)
        ok = False
        for i in range(4):
            r = subprocess.run(["yt-dlp", "--proxy", PROXY, "-f", "bestaudio", "-o", raw + ".%(ext)s", "--retries", "3", f"https://www.youtube.com/watch?v={vid}"], capture_output=True, text=True)
            if glob.glob(raw + ".*"): ok = True; break
            rec["dl_err"] = (r.stderr or "")[-200:].replace(PROXY, "***")
        if not ok: rec["status"] = "download_failed"; res.append(rec); print(vid, "download_failed", rec.get("dl_err"), flush=True); continue
        src = glob.glob(raw + ".*")[0]
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", src, "-ac", "1", "-ar", "16000", wav], check=True)
        segs, info = model.transcribe(wav, language="en", word_timestamps=True, vad_filter=False, beam_size=5)
        ww = []
        for s in segs:
            for w in s.words:
                n = norm(w.word)
                if n: ww.append({"w": n, "s": round(w.start, 3), "e": round(w.end, 3)})
        rec["whisper_words"] = ww
        cw = []
        for idx, e in enumerate(v["ev"]):
            for t in e[2].split():
                n = norm(t)
                if n: cw.append((n, idx))
        sm = difflib.SequenceMatcher(None, [x[0] for x in cw], [x["w"] for x in ww], autojunk=False)
        m = {}
        for a, b, n in sm.get_matching_blocks():
            for k in range(n): m[a + k] = b + k
        per = {}
        for ci, (n, idx) in enumerate(cw):
            per.setdefault(idx, []).append(ci)
        evs = []
        for idx, e in enumerate(v["ev"]):
            cis = per.get(idx, []); mm = [m[c] for c in cis if c in m]
            row = {"i": idx, "cap_s": e[0] / 1000, "cap_e": (e[0] + e[1]) / 1000, "text": e[2], "matched": f"{len(mm)}/{len(cis)}"}
            if cis and len(mm) / len(cis) >= 0.6:
                ws, we = ww[min(mm)]["s"], ww[max(mm)]["e"]
                row.update({"w_s": ws, "w_e": we, "d_start": round(e[0] / 1000 - ws, 2), "d_end": round((e[0] + e[1]) / 1000 - we, 2)})
            evs.append(row)
        ds = [r["d_start"] for r in evs if "d_start" in r]; de = [r["d_end"] for r in evs if "d_end" in r]
        rec.update({"status": "ok", "events": evs, "n_compared": len(ds),
                    "start_median": statistics.median(ds) if ds else None, "start_maxabs": max(map(abs, ds)) if ds else None,
                    "end_median": statistics.median(de) if de else None, "end_maxabs": max(map(abs, de)) if de else None})
        print(vid, "ok", rec["n_compared"], "/", len(evs), "start med", rec["start_median"], "max", rec["start_maxabs"], "end med", rec["end_median"], "max", rec["end_maxabs"], flush=True)
    except Exception as ex:
        rec["status"] = "error"; rec["error"] = str(ex).replace(PROXY, "***")[:300]; print(vid, "error", rec["error"], flush=True)
    res.append(rec)
json.dump(res, open(f"{OUT}/align.json", "w"), ensure_ascii=False)
