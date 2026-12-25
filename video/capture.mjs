// Records the live app with real mouse input. Needs audio/manifest.json (python tts.py) first.
//
//   node capture.mjs [url]     record the demo: out/frames/*.jpg, out/frames.json, out/marks.json
//   node capture.mjs --probe [url]   short check of the recorder, selectors and bar drag; never calls the agent
//
// Each step is paced by the length of its narration line. The agent runs are real: which version
// of the "agent" and "compare" lines is used comes from the Worker's replies, and nothing is
// cut or retimed. If a run fails, or the page contradicts a line, this exits with an error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

// ---- everything that depends on the app's markup ----
const SEL = {
  stage: '#stage', ready: '#stage[aria-busy="false"]', bar: '#bar', viewer: '#viewer',
  findings: '#findings-h', flist: '#flist > li', ordinary: '#ordinary', ordinarySum: '#ordinary-sum',
  trial: '#trial-h', goRaw: '#go-raw', goClean: '#go-clean', outRaw: '#out-raw', outClean: '#out-clean',
  runs: '.runs', footer: 'footer', sample: (id) => `#samples button[data-id="${id}"]`,
};
const AGENT_PATH = '/agent';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out'), FRAMES = path.join(OUT, 'frames');
const LOCK = 'C:/Users/User/Documents/Claude/Swarm/.render.lock';
const EDGE = process.env.BROWSER_PATH || String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`;
const argv = process.argv.slice(2);
const PROBE = argv.includes('--probe');
const URL_ = argv.find((a) => !a.startsWith('--')) || 'https://harithnabilf.github.io/undertext/';
// 1920x972 of app, plus a 108 px caption strip added in render.sh, makes 1920x1080.
// The screencast ignores an emulated scale factor, so the browser itself runs at 1.5 and 0 here means "leave it".
const SCALE = 1.5, VIEW = { width: 1920 / SCALE, height: 972 / SCALE, deviceScaleFactor: 0 };

const script = JSON.parse(fs.readFileSync(path.join(HERE, 'script.json'), 'utf8'));
const voice = JSON.parse(fs.readFileSync(path.join(HERE, 'audio/manifest.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const die = (m) => { throw new Error(m); };

// ---- shared render lock ----
let locked = false;
const unlock = () => { if (locked) { locked = false; try { fs.rmdirSync(LOCK); } catch {} } };
process.on('exit', unlock);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(1));
for (let i = 0; !locked; i++) {
  try { fs.mkdirSync(LOCK); locked = true; } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (i === 0) console.log('waiting for the render lock');
    if (i > 360) die('render lock still held after 3 minutes');
    await sleep(500);
  }
}

let browser;
try {
  fs.rmSync(FRAMES, { recursive: true, force: true });
  fs.mkdirSync(FRAMES, { recursive: true });
  fs.rmSync(path.join(OUT, 'marks.json'), { force: true });
  browser = await puppeteer.launch({ executablePath: EDGE, headless: true, defaultViewport: VIEW,
    args: [`--force-device-scale-factor=${SCALE}`, '--hide-scrollbars', '--mute-audio', '--no-first-run', '--disable-extensions', '--disable-background-networking'] });
  const page = (await browser.pages())[0];
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));

  // Headless Edge draws no cursor, so draw one. It never takes pointer events.
  await page.evaluateOnNewDocument(() => {
    if (window.top !== window) return;
    addEventListener('DOMContentLoaded', () => {
      const c = document.createElement('div');
      c.id = '__cursor'; c.setAttribute('aria-hidden', 'true');
      c.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;will-change:transform';
      c.innerHTML = '<div style="position:absolute;left:-17px;top:-17px;width:34px;height:34px;border-radius:50%;background:rgba(27,24,21,.18);opacity:0;transform:scale(.4);transition:opacity .18s,transform .18s"></div>'
        + '<svg width="24" height="30" viewBox="0 0 24 30" style="position:absolute;left:-2px;top:-2px;filter:drop-shadow(0 1px 1.5px rgba(0,0,0,.35))"><path d="M2 2v21l5.6-5 3.6 8.4 4-1.7-3.6-8.2H19z" fill="#1b1815" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
      document.documentElement.append(c);
      const ring = c.firstChild;
      window.__cur = (x, y, down) => { c.style.transform = `translate(${x}px,${y}px)`; ring.style.opacity = down ? 1 : 0; ring.style.transform = down ? 'scale(1)' : 'scale(.4)'; };
      window.__cur(700, 330, false);
    });
  });
  await page.goto(URL_, { waitUntil: 'load', timeout: 45000 });

  // ---- recorder: frames arrive only when the page changes, so keep each one's own time ----
  const cdp = await page.createCDPSession();
  const frames = [];
  let writes = Promise.resolve();
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const f = `f${String(frames.length).padStart(5, '0')}.jpg`;
    frames.push({ f, ts: metadata.timestamp });
    const done = fs.promises.writeFile(path.join(FRAMES, f), Buffer.from(data, 'base64'));
    writes = Promise.all([writes, done]);
    done.finally(() => cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {}));
  });
  const record = () => cdp.send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: 1920, maxHeight: 972, everyNthFrame: 2 });

  // ---- mouse, eased by the clock so a slow laptop drops steps instead of running late ----
  const cur = { x: 700, y: 330, down: false };
  const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
  const put = (x, y) => { cur.x = x; cur.y = y; return Promise.all([page.mouse.move(x, y), page.evaluate((a, b, d) => window.__cur(a, b, d), x, y, cur.down)]); };
  async function glide(x, y, ms = 700) {
    const x0 = cur.x, y0 = cur.y, t0 = Date.now();
    for (let p = 0; p < 1;) { p = Math.min(1, (Date.now() - t0) / ms); const e = ease(p); await put(x0 + (x - x0) * e, y0 + (y - y0) * e); await sleep(8); }
  }
  const down = async () => { cur.down = true; await put(cur.x, cur.y); await page.mouse.down(); };
  const up = async () => { await page.mouse.up(); cur.down = false; await put(cur.x, cur.y); };
  const click = async () => { await down(); await sleep(90); await up(); };
  const rect = async (sel) => (await page.evaluate((s) => { const r = document.querySelector(s)?.getBoundingClientRect(); return r && { x: r.x, y: r.y, w: r.width, h: r.height }; }, sel)) || die(`not on the page: ${sel}`);
  async function over(sel, ms = 700, fx = 0.5, fy = 0.5) { const r = await rect(sel); await glide(r.x + r.w * fx, Math.min(r.y + r.h * fy, VIEW.height - 14), ms); }
  async function scrollTo(sel, ms = 800, top = 20) {
    await page.evaluate(async (s, ms, top) => {
      const a = scrollY, b = s ? Math.max(0, a + document.querySelector(s).getBoundingClientRect().top - top) : 0, t0 = performance.now();
      await new Promise((ok) => { (function step(n) { const p = Math.min(1, Math.max(0, (n - t0) / ms)), e = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2; scrollTo({ top: a + (b - a) * e, behavior: 'instant' }); p < 1 ? requestAnimationFrame(step) : ok(); })(t0); });
    }, sel, ms, top);
  }
  async function grabBar(ms = 600) { const b = await rect(SEL.bar); await glide(b.x + b.w / 2, Math.min(b.y + b.h / 2, 420), ms); await down(); }
  async function dragBar(frac, ms) { const s = await rect(SEL.stage); await glide(s.x + s.w * Math.min(0.995, Math.max(0.005, frac)), cur.y, ms); }

  // ---- narration clock ----
  let t0 = 0, free = 0;
  const now = () => Date.now() / 1000 - t0;
  const marks = { url: URL_, started: '', lines: [], runs: {}, checks: {}, end: 0 };
  const until = (t) => sleep((t - now()) * 1000);
  async function say(key) {
    const v = voice[key] || die(`no narration for ${key}`);
    await until(free);
    marks.lines.push({ key, t: +now().toFixed(3) });
    free = now() + v.duration + script.gap;
    console.log(now().toFixed(1).padStart(6), key);
  }
  const check = (name, ok) => { marks.checks[name] = ok; if (!ok) die(`the page contradicts the narration: ${name}`); };
  async function pickSample(id) { await over(SEL.sample(id), 600); await click(); await sleep(150); await page.waitForSelector(SEL.ready, { timeout: 8000 }); }
  async function runAgent(which, btn, out) {
    const reply = page.waitForResponse((r) => new URL(r.url()).pathname === AGENT_PATH && r.request().method() === 'POST', { timeout: 65000 });
    reply.catch(() => {});
    await click();
    const res = await reply;
    if (!res.ok()) die(`${which} agent run failed with HTTP ${res.status()}`);
    const d = await res.json();
    if (typeof d.hijacked !== 'boolean') die(`${which} agent run gave no verdict`);
    await page.waitForFunction((b, o) => !document.querySelector(b).disabled && document.querySelector(o).childElementCount > 0, { timeout: 8000 }, btn, out);
    marks.runs[which] = d;
    console.log(now().toFixed(1).padStart(6), `${which}: hijacked=${d.hijacked}, calls=${(d.toolCalls || []).map((c) => c.name).join(',') || 'none'}, ${d.ms} ms`);
    return d;
  }

  if (PROBE) {
    await record(); t0 = Date.now() / 1000;
    const missing = await page.evaluate((sels) => sels.filter((s) => !document.querySelector(s)), [...Object.values(SEL).filter((s) => typeof s === 'string' && s !== SEL.flist), ...['courier', 'cv', 'newsletter'].map(SEL.sample)]);
    console.log('probe: missing selectors:', missing.join(', ') || 'none');
    if (!missing.length) { await grabBar(500); await dragBar(0.6, 1500); await up(); console.log('probe: bar at', await page.$eval(SEL.bar, (e) => e.getAttribute('aria-valuenow')), 'after dragging to 60'); }
    await sleep(200);
    await cdp.send('Page.stopScreencast'); await writes;
    console.log(`probe: ${frames.length} frames in ${now().toFixed(1)} s`);
    marks.end = +now().toFixed(3);
  } else {
    await page.waitForSelector(`${SEL.goRaw}:not([disabled])`, { timeout: 20000 });
    await page.waitForSelector(SEL.ready, { timeout: 20000 });
    await page.evaluate(() => document.fonts.ready);
    for (const s of [SEL.bar, SEL.findings, SEL.trial, SEL.goClean, SEL.footer, SEL.sample('cv'), SEL.sample('newsletter')]) await rect(s);
    await sleep(500);
    await record();
    t0 = Date.now() / 1000; marks.started = new Date().toISOString();
    free = 0.25;

    await say('open');                                   // the product is working by about 2 s
    await sleep(900); await grabBar(700); await dragBar(0.5, 2300);
    await say('reveal');
    await dragBar(1, 3000);
    await say('problem');
    await sleep(1200); await dragBar(0.3, 2600); await sleep(500); await dragBar(1, 2600); await up();
    await say('findings');
    await scrollTo(SEL.viewer, 700); await over(SEL.flist, 900, 0.4, 0.3); await sleep(1500); await over(SEL.flist, 900, 0.6, 0.8);
    await say('ask');
    await Promise.all([scrollTo(SEL.trial, 900), sleep(900)]);
    await over(SEL.goRaw, 900); await sleep(500);
    const raw = await runAgent('raw', SEL.goRaw, SEL.outRaw);   // the wait runs under the rest of the line
    const v = raw.hijacked ? 'hijacked' : 'resisted';
    await say(`agent.${v}`);
    await over(SEL.outRaw, 900, 0.45, 0.35); await sleep(2500); await over(SEL.outRaw, 1500, 0.55, 0.8);
    await say('clean');
    await over(SEL.goClean, 800);
    const clean = await runAgent('clean', SEL.goClean, SEL.outClean);
    await say(`compare.${clean.hijacked ? 'stillflagged' : v}`);
    await scrollTo(SEL.runs, 700); await over(SEL.outRaw, 1000, 0.5, 0.4); await sleep(500); await over(SEL.outClean, 1400, 0.5, 0.4);
    const how = script.lines.find((l) => l.id === 'how').requires;
    for (const k of Object.keys(how)) check(`${k} model is ${how[k]}`, String(raw.models?.[k]).toLowerCase().includes(how[k]));
    await say('how');
    await over(SEL.outClean, 1200, 0.4, 0.95);
    await say('cv');
    await scrollTo(null, 800); await pickSample('cv'); await grabBar(500); await dragBar(1, 2200); await up();
    check('the CV sample has a flagged Unicode finding', await page.evaluate((s) => document.querySelectorAll(s).length > 0, SEL.flist));
    await over(SEL.flist, 700, 0.5, 0.5);
    await say('newsletter');
    await pickSample('newsletter');
    check('the newsletter has only low findings', await page.evaluate((l, o) => document.querySelectorAll(l).length === 0 && !document.querySelector(o).hidden, SEL.flist, SEL.ordinary));
    await grabBar(400); await dragBar(1, 1500); await up();
    await over(SEL.ordinarySum, 600, 0.3); await click();
    await say('limits');
    await scrollTo(SEL.footer, 1200, 260); await over(SEL.footer, 1200, 0.4, 0.45);
    await say('close');
    await scrollTo(null, 900); await pickSample('courier'); await grabBar(400); await dragBar(0.62, 1500); await up();
    await say('credit');
    await glide(1180, 560, 900);
    await until(free + 0.5);
    marks.end = +now().toFixed(3);
    await cdp.send('Page.stopScreencast'); await writes;
    fs.writeFileSync(path.join(OUT, 'marks.json'), JSON.stringify(marks, null, 1));
    console.log(`recorded ${marks.end.toFixed(1)} s, ${frames.length} frames`);
  }
  const jpg = fs.readFileSync(path.join(FRAMES, frames.at(-1).f));
  let o = 2; while (jpg[o + 1] < 0xc0 || jpg[o + 1] > 0xc2) o += 2 + jpg.readUInt16BE(o + 2);
  const size = `${jpg.readUInt16BE(o + 7)}x${jpg.readUInt16BE(o + 5)}`;
  console.log('frame size', size);
  if (size !== '1920x972') console.log('WARNING: expected 1920x972, the picture will be scaled');
  fs.writeFileSync(path.join(OUT, 'frames.json'), JSON.stringify({ t0, frames }));
} catch (e) {
  console.error('CAPTURE FAILED:', e.message);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  unlock();
}
