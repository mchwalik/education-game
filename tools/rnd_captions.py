import json, os, re, sys, time, glob, difflib
from concurrent.futures import ThreadPoolExecutor
import yt_dlp
PROXY = os.environ["PROXY"]
OUT = "/tmp/caps"; os.makedirs(OUT, exist_ok=True)
QUOTES = json.load(open("tools/afi_quotes.json"))

def norm(s): return re.sub(r"[^a-z0-9 ]", "", s.lower().replace("’", "'").replace("'", ""))

def ydl(opts):
    base = {"proxy": PROXY, "quiet": True, "no_warnings": True, "retries": 3, "socket_timeout": 30}
    base.update(opts); return yt_dlp.YoutubeDL(base)

def retry(fn, tries=4):
    last = None
    for i in range(tries):
        try: return fn()
        except Exception as e:
            last = str(e).replace(PROXY, "***")[:200]
            time.sleep(6 * (i + 1))
    raise RuntimeError(last)

def process(q):
    tag = f"#{q['rank']}"
    rec = {"rank": q["rank"], "quote": q["quote"], "film": q["film"], "year": q["year"], "status": "start"}
    try:
        query = f"ytsearch8:{q['film']} {q['year']} \"{q['quote']}\" movieclips scene"
        res = retry(lambda: ydl({"extract_flat": True}).extract_info(query, download=False))
        ents = [e for e in res.get("entries", []) if e and e.get("duration") and e["duration"] <= 420]
        ents.sort(key=lambda e: 0 if "movieclips" in (e.get("channel") or e.get("uploader") or "").lower() else 1)
        rec["candidates"] = [(e["id"], (e.get("channel") or e.get("uploader") or ""), e.get("title", "")[:70]) for e in ents[:4]]
        for e in ents[:3]:
            vid = e["id"]
            for f in glob.glob(f"{OUT}/{vid}.*"): os.remove(f)
            try:
                info = retry(lambda: ydl({"skip_download": True, "writesubtitles": True, "writeautomaticsubs": True,
                                          "subtitleslangs": ["en.*", "en"], "subtitlesformat": "json3",
                                          "outtmpl": f"{OUT}/{vid}.%(ext)s"}).extract_info(f"https://www.youtube.com/watch?v={vid}", download=True))
            except Exception as ex:
                rec.setdefault("errors", []).append(f"{vid}: {ex}"); continue
            files = sorted(glob.glob(f"{OUT}/{vid}.*.json3"))
            if not files: rec.setdefault("errors", []).append(f"{vid}: brak napisow"); continue
            data = json.load(open(files[0]))
            evs = []
            for ev in data.get("events", []):
                if not ev.get("segs"): continue
                txt = "".join(s.get("utf8", "") for s in ev["segs"]).replace("\n", " ").strip()
                if txt: evs.append({"t": ev["tStartMs"], "d": ev.get("dDurationMs", 0), "text": txt,
                                    "words": [{"w": s.get("utf8", "").strip(), "o": s.get("tOffsetMs", 0)} for s in ev["segs"] if s.get("utf8", "").strip()]})
            qn = norm(q["quote"]); best = (0, None)
            for i in range(len(evs)):
                for n in (1, 2, 3):
                    seg = evs[i:i + n]
                    if len(seg) < n: continue
                    r = difflib.SequenceMatcher(None, qn, norm(" ".join(x["text"] for x in seg))).ratio()
                    if r > best[0]: best = (r, (i, n))
            manual = bool((info.get("subtitles") or {}).get("en")) or any(k.startswith("en") for k in (info.get("subtitles") or {}))
            rec.update({"status": "ok", "id": vid, "title": info.get("title"), "channel": info.get("channel"), "duration": info.get("duration"),
                        "caption_kind": "manual" if manual else "auto", "match_ratio": round(best[0], 2),
                        "match_range": list(best[1]) if best[1] else None, "events": evs[:400]})
            if best[0] >= 0.6: break
        if rec["status"] != "ok": rec["status"] = "no_captions"
    except Exception as ex:
        rec["status"] = "error"; rec["error"] = str(ex)
    print(tag, rec["status"], rec.get("id"), rec.get("match_ratio"), rec.get("caption_kind"), (rec.get("errors") or rec.get("error") or ""), flush=True)
    return rec

with ThreadPoolExecutor(4) as ex:
    result = list(ex.map(process, QUOTES))
json.dump(result, open(f"{OUT}/videos.json", "w"), ensure_ascii=False)
print("GOTOWE", sum(1 for r in result if r["status"] == "ok"), "z", len(result))
