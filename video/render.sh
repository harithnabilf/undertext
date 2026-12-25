#!/usr/bin/env bash
# Joins the captured frames, the narration and the captions into out/undertext-demo.mp4.
# Run after: python tts.py && node capture.mjs
set -euo pipefail
cd "$(dirname "$0")"
LOCK=C:/Users/User/Documents/Claude/Swarm/.render.lock
OUT=out/undertext-demo.mp4
MAX=9000000

[ -f out/marks.json ] || { echo "no out/marks.json: run node capture.mjs first" >&2; exit 1; }
node timeline.mjs
. out/plan.env

args=()
while IFS= read -r f; do [ -n "$f" ] && args+=(-i "$f"); done < out/voice.txt

tries=0
until mkdir "$LOCK" 2>/dev/null; do
  tries=$((tries + 1)); [ $tries -gt 360 ] && { echo "render lock still held after 3 minutes" >&2; exit 1; }
  sleep 0.5
done
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

encode() { # $1 = quality (CRF); the high peak rate keeps fast scrolls sharp
  ffmpeg -y -hide_banner -loglevel error -f concat -safe 0 -i out/frames.txt "${args[@]}" \
    -/filter_complex out/filter.txt -map '[v]' -map '[a]' -t "$DUR" \
    -c:v libx264 -preset veryfast -profile:v high -crf "$1" -maxrate 8000k -bufsize 12000k -g 150 \
    -c:a aac -b:a 72k -ac 1 -movflags +faststart -threads 4 "$OUT"
}
for crf in 21 24 27 30; do
  encode "$crf"
  size=$(stat -c %s "$OUT")
  echo "crf $crf: $size bytes"
  [ "$size" -lt "$MAX" ] && break
done
ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate:format=duration -of default=nw=1 "$OUT"
echo "size: $size bytes"
[ "$size" -lt "$MAX" ] || { echo "too big: $size bytes" >&2; exit 1; }
echo "done: $OUT, captions for YouTube in out/captions.srt"
