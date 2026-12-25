// Makes thumb.png (1280x720) around a real captured frame.
//   node thumb.mjs out/frames/f00000.jpg
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

process.chdir(path.dirname(fileURLToPath(import.meta.url)));
const LOCK = 'C:/Users/User/Documents/Claude/Swarm/.render.lock';
const EDGE = process.env.BROWSER_PATH || String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`;
const shot = fs.readFileSync(process.argv[2]).toString('base64');
const html = `<!doctype html><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Young+Serif&display=block">
<style>
body{margin:0;width:1280px;height:720px;overflow:hidden;background:#efeadf;color:#1b1815;position:relative;font-family:"Segoe UI",sans-serif}
h1{position:absolute;left:52px;top:150px;width:480px;margin:0;font:400 80px/1.06 "Young Serif",Georgia,serif;letter-spacing:-.02em}
.m{position:absolute;left:54px;top:46px;font:400 38px/1 "Young Serif",Georgia,serif}
p{position:absolute;left:54px;bottom:52px;margin:0;width:420px;font-size:29px;line-height:1.3}
b{color:#c0281a;font-weight:400}
.s{position:absolute;left:548px;top:46px;width:732px;height:674px;overflow:hidden;border-radius:12px 0 0 0;background:#1b1815}
.s img{position:absolute;width:1920px;left:-75px;top:-228px;transform-origin:0 0}
</style>
<div class="m">Undertext</div>
<h1>This email is talking to <b>your AI</b></h1>
<p>Drag the X-ray bar to see what it hides from you.</p>
<div class="s"><img src="data:image/jpeg;base64,${shot}"></div>`;

for (let i = 0; ; i++) {
  try { fs.mkdirSync(LOCK); break; } catch (e) { if (e.code !== 'EEXIST' || i > 240) throw e; await new Promise((r) => setTimeout(r, 500)); }
}
let b;
try {
  b = await puppeteer.launch({ executablePath: EDGE, headless: true, defaultViewport: { width: 1280, height: 720 } });
  const p = (await b.pages())[0];
  await p.setContent(html, { waitUntil: 'networkidle0', timeout: 20000 });
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: 'thumb.png' });
} finally { await b?.close().catch(() => {}); fs.rmdirSync(LOCK); }
