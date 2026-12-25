// Turns capture marks into captions, an audio mix and a frame list for ffmpeg.
//   node timeline.mjs                        after a capture, reads out/marks.json
//   node timeline.mjs --dry hijacked|resisted   captions and voice only, lines back to back, no capture
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const script = read('script.json'), voice = read('audio/manifest.json');
const dry = process.argv.includes('--dry') ? process.argv.at(-1) : null;
fs.mkdirSync('out', { recursive: true });

let lines, end;
if (dry) {
  let t = 0.25;
  lines = script.lines.map((l) => { const key = l.variants ? `${l.id}.${dry}` : l.id; const m = { key, t }; t += voice[key].duration + script.gap; return m; });
  end = t + 0.5;
} else ({ lines, end } = read('out/marks.json'));

// Words from the voice service have no punctuation, so match them back to the script's own tokens.
function tokens(text, words) {
  const toks = [...text.matchAll(/\S+/g)].map((m) => ({ w: m[0], a: m.index, b: m.index + m[0].length }));
  const low = text.toLowerCase();
  let at = 0;
  for (const w of words) {
    const i = low.indexOf(w.w.toLowerCase(), at);
    if (i < 0) continue;
    at = i + w.w.length;
    const k = toks.find((x) => i >= x.a && i < x.b);
    if (k) { k.s ??= w.s; k.e = w.e; }
  }
  toks.forEach((k, i) => { k.s ??= toks[i - 1]?.e ?? 0; k.e ??= k.s + 0.2; });
  return toks;
}

const words = [], cues = [];
for (const { key, t } of lines) {
  let cue = [];
  const flush = () => { if (cue.length) cues.push(cue); cue = []; };
  for (const k of tokens(voice[key].text, voice[key].words)) {
    const w = { w: k.w, s: +(t + k.s).toFixed(3), e: +(t + k.e).toFixed(3), line: key };
    if (cue.map((c) => c.w).join(' ').length + w.w.length > 58) flush();
    cue.push(w); words.push(w);
    if (/[.?!:]$/.test(w.w) || (/,$/.test(w.w) && cue.map((c) => c.w).join(' ').length > 30)) flush();
  }
  flush();
}
const span = cues.map((c, i) => ({ s: Math.max(0, c[0].s - 0.05), e: Math.min(c.at(-1).e + 0.35, cues[i + 1] ? cues[i + 1][0].s - 0.05 : end) }));

const stamp = (t, sep, d) => { const u = Math.round(t * 10 ** d); const f = 10 ** d, s = Math.floor(u / f); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':') + sep + String(u % f).padStart(d, '0'); };
fs.writeFileSync('out/captions.json', JSON.stringify(words, null, 1));
fs.writeFileSync('out/captions.srt', cues.map((c, i) => `${i + 1}\n${stamp(span[i].s, ',', 3)} --> ${stamp(span[i].e, ',', 3)}\n${c.map((w) => w.w).join(' ')}\n`).join('\n'));
// Karaoke fill: grey until spoken, then ink. Red is kept for hidden text only.
const ass = cues.map((c, i) => {
  let at = span[i].s;
  const body = c.map((w) => { const cs = Math.max(0, Math.round((w.s - at) * 100)); at += cs / 100; return `{\\k${cs}}{\\k0}${w.w} `; });
  // each word turns to ink at its own start, so the wait goes on an empty syllable before it
  return `Dialogue: 0,${stamp(span[i].s, '.', 2).slice(1)},${stamp(span[i].e, '.', 2).slice(1)},Cap,,0,0,0,,${body.join('').trim()}`;
});
fs.writeFileSync('out/captions.ass', `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Segoe UI,46,&H0015181B,&H00889199,&H00DFEAEF,&H00DFEAEF,-1,0,0,0,100,100,0,0,1,0,0,2,40,40,26,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${ass.join('\n')}
`);

// audio: one input per line, placed at its mark
fs.writeFileSync('out/voice.txt', lines.map((l) => voice[l.key].file).join('\n') + '\n');
const base = 1; // input 0 is the picture
fs.writeFileSync('out/filter.txt', [
  `[0:v]fps=30,scale=1920:972:flags=lanczos,setsar=1,pad=1920:1080:0:0:color=0xefeadf,drawbox=x=0:y=972:w=1920:h=2:color=0xd8d0c0:t=fill,ass=out/captions.ass,format=yuv420p[v]`,
  ...lines.map((l, i) => `[${i + base}:a]aresample=48000,adelay=${Math.round(l.t * 1000)}:all=1[a${i}]`),
  `${lines.map((_, i) => `[a${i}]`).join('')}amix=inputs=${lines.length}:normalize=0:duration=longest,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad=whole_dur=${end.toFixed(3)}[a]`,
].join(';\n'));

if (!dry) {
  const { t0, frames } = read('out/frames.json');
  const f = frames.map((x) => ({ f: x.f, t: Math.max(0, x.ts - t0) }));
  const keep = f.filter((x, i) => i === f.length - 1 || f[i + 1].t > x.t);
  keep[0].t = 0;
  fs.writeFileSync('out/frames.txt', 'ffconcat version 1.0\n' + keep.map((x, i) => `file 'frames/${x.f}'\nduration ${Math.max(0.001, (keep[i + 1]?.t ?? end) - x.t).toFixed(4)}`).join('\n') + `\nfile 'frames/${keep.at(-1).f}'\n`);
}
// 8.2 MB in total, 72 kb/s of it for the voice
fs.writeFileSync('out/plan.env', `DUR=${end.toFixed(3)}\nVBR=${Math.min(2500, Math.floor((8.2 * 8000) / end - 72 - 12))}\n`);
const over = words.filter((w, i) => i && w.s < words[i - 1].s).length;
console.log(`${dry ? `dry run (${dry}), ` : ''}${end.toFixed(1)} s, ${cues.length} captions, ${words.length} words, ${over} out of order`);
if (end < 100 || end > 120) console.log(`WARNING: ${end.toFixed(1)} s is outside the 100 to 120 s target`);
