"""Narration for the demo video, one MP3 per line, with word timings.

    python tts.py            make missing or changed lines
    python tts.py --force    make every line again

Reads script.json. Writes audio/<id>[.<variant>].mp3 and audio/manifest.json, where each
word has start/end seconds measured from the start of its own line. The final position of a
line is only known after capture, so timeline.mjs works that out.
"""
import asyncio, json, subprocess, sys
from pathlib import Path
import edge_tts

HERE = Path(__file__).parent
S = json.loads((HERE / "script.json").read_text(encoding="utf-8"))
OUT = HERE / "audio"
OUT.mkdir(exist_ok=True)
MAN = OUT / "manifest.json"
old = json.loads(MAN.read_text(encoding="utf-8")) if MAN.exists() else {}


def duration(f):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(f)],
                       capture_output=True, text=True, check=True)
    return float(r.stdout)


async def make(key, text, gate):
    f = OUT / f"{key}.mp3"
    stamp = f"{S['voice']}|{S['rate']}|{text}"
    if "--force" not in sys.argv and f.exists() and old.get(key, {}).get("stamp") == stamp:
        return key, old[key]
    async with gate:
        for attempt in range(4):
            words, audio = [], b""
            try:
                async for c in edge_tts.Communicate(text, S["voice"], rate=S["rate"], boundary="WordBoundary").stream():
                    if c["type"] == "audio":
                        audio += c["data"]
                    elif c["type"] == "WordBoundary":
                        s = c["offset"] / 1e7
                        words.append({"w": c["text"], "s": round(s, 3), "e": round(s + c["duration"] / 1e7, 3)})
                break
            except Exception as e:  # the free service drops a request now and then
                print(f"{key}: {type(e).__name__}, try {attempt + 1}")
                await asyncio.sleep(1 + attempt)
    if not words or not audio:
        raise SystemExit(f"{key}: no audio or no word timings came back")
    f.write_bytes(audio)
    return key, {"file": f"audio/{f.name}", "text": text, "duration": round(duration(f), 3), "words": words, "stamp": stamp}


async def main():
    gate, jobs = asyncio.Semaphore(4), []
    for l in S["lines"]:
        for v, t in (l["variants"].items() if "variants" in l else [(None, l["text"])]):
            jobs.append(make(l["id"] + (f".{v}" if v else ""), t, gate))
    man = dict(await asyncio.gather(*jobs))
    MAN.write_text(json.dumps(man, indent=1, ensure_ascii=False), encoding="utf-8")
    for v in ("hijacked", "resisted"):
        keys = [l["id"] + (f".{v}" if "variants" in l else "") for l in S["lines"]]
        spoken = sum(man[k]["duration"] for k in keys)
        print(f"{v}: {spoken:.1f}s spoken, {spoken + S['gap'] * len(keys):.1f}s with gaps, before agent waits")
    for k, m in man.items():
        print(f"  {k:22s} {m['duration']:6.2f}s  {len(m['words'])} words")

asyncio.run(main())
