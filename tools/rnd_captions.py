import json, os, subprocess, sys, time, glob
PROXY = os.environ["PROXY"]
QUERIES = ["TED-Ed short lesson english", "movie scene dialogue english clip", "short english interview clip"]
OUT = "/tmp/caps"; os.makedirs(OUT, exist_ok=True)

def run(args, tries=4):
    for i in range(tries):
        r = subprocess.run(["yt-dlp", "--proxy", PROXY] + args, capture_output=True, text=True)
        err = (r.stderr or "").replace(PROXY, "***")
        if r.returncode == 0 and "429" not in err:
            return r.stdout, err
        print("  retry", i + 1, err[-160:].replace("\n", " "), flush=True)
        time.sleep(8 * (i + 1))
    return r.stdout, err

ids = []
for q in QUERIES:
    out, _ = run(["--flat-playlist", "--print", "%(id)s|%(duration)s|%(title)s", f"ytsearch6:{q}"])
    for line in out.splitlines():
        p = line.split("|", 2)
        if len(p) == 3 and p[1].replace(".", "").isdigit() and 20 <= float(p[1]) <= 600:
            ids.append((p[0], p[2], float(p[1])))
seen, cands = set(), []
for i in ids:
    if i[0] not in seen:
        seen.add(i[0]); cands.append(i)
print("kandydaci:", len(cands), flush=True)
result = []
for vid, title, dur in cands:
    if len(result) >= 6: break
    print("==", vid, title[:60], flush=True)
    for f in glob.glob(f"{OUT}/{vid}.*"): os.remove(f)
    run(["--skip-download", "--write-subs", "--write-auto-subs", "--sub-langs", "en.*,-live_chat",
         "--sub-format", "json3", "-o", f"{OUT}/{vid}.%(ext)s", f"https://www.youtube.com/watch?v={vid}"])
    files = sorted(glob.glob(f"{OUT}/{vid}.*.json3"))
    if not files: print("  brak napisow", flush=True); continue
    f = files[0]
    data = json.load(open(f))
    evs = [e for e in data.get("events", []) if e.get("segs")]
    result.append({"id": vid, "title": title, "duration": dur, "sub_file": os.path.basename(f), "events": evs})
    print("  OK", os.path.basename(f), len(evs), "zdarzen", flush=True)
json.dump(result, open(f"{OUT}/videos.json", "w"))
print("GOTOWE", len(result), "filmow")
