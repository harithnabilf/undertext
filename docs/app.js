import { scanDocument, scanText, stripInvisible, cleanDocument, agentText, visibleText } from './detect.js';
import { SAMPLES } from './samples.js';

const WORKER_URL = "https://undertext-agent.harithnabilf.workers.dev";
const MAX_CHARS = 12000;       // the Worker's limit
const MAX_INPUT = 2_000_000;   // characters we are willing to open
const AGENT_TIMEOUT = 60_000;

const $ = (id) => document.getElementById(id);
const calm = matchMedia('(prefers-reduced-motion: reduce)');

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...kids.filter((x) => x != null && x !== false));
  return node;
}

/* ---------- Making a message safe to open ---------- */

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";
const DROP = 'script,iframe,frame,frameset,object,embed,applet,link,base,portal,audio,video,source,track,input,select,meta[http-equiv]';
const UNWRAP = 'form,button,textarea';
const URL_ATTRS = ['src', 'srcset', 'background', 'poster', 'data', 'action', 'formaction', 'ping', 'xlink:href', 'autofocus'];

const safeCss = (css) => css
  .replace(/@import[^;]*;?/gi, '')
  .replace(/url\(\s*(['"]?)(?!\s*data:)[^)]*\)/gi, 'none')
  .replace(/image-set\([^;}]*/gi, 'none');

function looksLikeHtml(s) {
  return /<(?:!doctype|html|body|div|p|table|span|a|br|h[1-6]|ul|ol|img|style|section|article|main|pre|b|i|strong|em|font|center)\b[^>]*>|<!--/i.test(s);
}

function sanitize(source) {
  // DOMParser documents are inert: nothing runs and no image loads here.
  const doc = new DOMParser().parseFromString(source, 'text/html');
  // One at a time, because a template can hold another one.
  for (let t; (t = doc.querySelector('template'));) {
    const div = doc.createElement('div');
    div.hidden = true;
    div.append(t.content);
    t.replaceWith(div);
  }
  doc.querySelectorAll(DROP).forEach((n) => n.remove());
  if (!doc.body) doc.documentElement.append(doc.createElement('body')); // a frameset page has none
  // Comments before <html> or after </body> sit outside the body and would be lost in the rebuild below.
  doc.body.prepend(...[...doc.childNodes, ...doc.documentElement.childNodes].filter((n) => n.nodeType === 8));
  doc.querySelectorAll(UNWRAP).forEach((n) => {
    const div = doc.createElement(n.localName === 'form' ? 'div' : 'span');
    // Keep hidden, id, class and style, so hidden text stays hidden. The loop below checks every attribute.
    for (const a of n.attributes) div.setAttributeNode(a.cloneNode());
    div.append(...n.childNodes);
    n.replaceWith(div);
  });
  for (const node of doc.querySelectorAll('*')) {
    for (const { name, value } of [...node.attributes]) {
      const n = name.toLowerCase();
      if (n.startsWith('on') || (n === 'id' && /^ut-/i.test(value))) node.removeAttribute(name); // ut- ids are ours
      else if (n === 'href') {
        // Links are shown but can't be followed from inside the viewer.
        node.removeAttribute(name);
        if (/^\s*(https?:|mailto:)/i.test(value)) node.setAttribute('data-href', value.trim());
      } else if (URL_ATTRS.includes(n)) {
        const inlineImage = n === 'src' && node.localName === 'img' && /^\s*data:image\//i.test(value);
        if (!inlineImage) node.removeAttribute(name);
      } else if (n === 'style') node.setAttribute('style', safeCss(value));
    }
  }
  doc.querySelectorAll('style').forEach((s) => { s.textContent = safeCss(s.textContent); });

  // :where() has no specificity, so the message's own styles always win.
  const base = `html{overflow:hidden!important;background:#fff}
:where(body){margin:0;padding:20px;font:15px/1.55 system-ui,"Segoe UI",sans-serif;color:#1b1815;background:#fff;overflow-wrap:anywhere}
:where(img,table,td,div,pre){max-width:100%}
:where(a[data-href]){color:#0b57a8;text-decoration:underline}
:where(pre.ut-plain){white-space:pre-wrap;font:inherit;margin:0}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><style>${base}</style>${doc.head.innerHTML}</head>${doc.body.outerHTML}</html>`;
}

function plainToHtml(text) {
  const pre = document.createElement('pre');
  pre.className = 'ut-plain';
  pre.textContent = text;
  return pre.outerHTML;
}

/* ---------- Reading .eml files ---------- */

const toBytes = (bin) => Uint8Array.from(bin, (c) => c.charCodeAt(0));
function decodeBytes(bin, charset) {
  try { return new TextDecoder(charset || 'utf-8').decode(toBytes(bin)); }
  catch { return new TextDecoder('utf-8').decode(toBytes(bin)); }
}
const unQP = (s) => s.replace(/=\r?\n/g, '').replace(/=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
const unB64 = (s) => { try { return atob(s.replace(/[^a-z0-9+/=]/gi, '')); } catch { return ''; } };
const decodeWords = (s) => s
  .replace(/\?=\s+=\?/g, '?==?')
  .replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, cs, enc, t) =>
    decodeBytes(enc.toLowerCase() === 'b' ? unB64(t) : unQP(t.replace(/_/g, ' ')), cs));

function splitPart(raw) {
  const m = /\r?\n\r?\n/.exec(raw);
  const head = (m ? raw.slice(0, m.index) : raw).replace(/\r?\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] ??= line.slice(i + 1).trim();
  }
  return { headers, body: m ? raw.slice(m.index + m[0].length) : '' };
}

function leaves(raw, depth = 0) {
  const { headers, body } = splitPart(raw);
  const type = headers['content-type'] || 'text/plain';
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (/^multipart\//i.test(type) && boundary && depth < 8) {
    return body.split('--' + boundary).slice(1).filter((p) => !p.startsWith('--'))
      .flatMap((p) => leaves(p.replace(/^\r?\n/, ''), depth + 1));
  }
  const enc = (headers['content-transfer-encoding'] || '').toLowerCase();
  const bin = enc === 'base64' ? unB64(body) : enc === 'quoted-printable' ? unQP(body) : body;
  return [{ type: type.toLowerCase(), headers, text: () => decodeBytes(bin, /charset="?([^";\s]+)"?/i.exec(type)?.[1]) }];
}

function parseEml(buffer) {
  const bytes = new Uint8Array(buffer);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  const { headers } = splitPart(raw);
  const header = (k) => {
    const v = headers[k] || '';
    return /[\x80-\xff]/.test(v) ? decodeBytes(v) : decodeWords(v);
  };
  const parts = leaves(raw).filter((p) => !/attachment/i.test(p.headers['content-disposition'] || ''));
  const html = parts.find((p) => p.type.startsWith('text/html'));
  const plain = parts.find((p) => p.type.startsWith('text/plain'));
  if (!html && !plain) throw new Error('no text part');
  return { from: header('from'), subject: header('subject'), html: html ? html.text() : plainToHtml(plain.text()) };
}

/* ---------- Opening a message in the two stacked frames ---------- */

const KIND = {
  'same-colour': 'Text the same colour as its background',
  'tiny-text': 'Text too small to see',
  'transparent': 'Transparent text',
  'off-screen': 'Text pushed off the page',
  'display-none': 'Text switched off for people',
  'clipped': 'Text cut out of view',
  'html-comment': 'Comment in the code',
  'attribute-text': 'Text tucked into an attribute',
  'zero-width': 'Invisible characters',
  'unicode-tags': 'Invisible Unicode message',
  'bidi-override': 'Reversed text direction',
  'meta': 'Page metadata',
};
const RANK = { high: 0, medium: 1, low: 2 };

let current = null;   // { msg, normal, film, findings, filmFindings, runs }
let openToken = 0;

function openFrame(holder, srcdoc, title) {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-same-origin'); // no allow-scripts, ever
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.tabIndex = -1;
    frame.title = title;
    frame.srcdoc = srcdoc;
    const timer = setTimeout(() => reject(new Error('The message took too long to open.')), 10_000);
    frame.addEventListener('load', () => {
      clearTimeout(timer);
      if (frame.contentDocument?.body) resolve(frame);
      else reject(new Error('The browser would not open this message.'));
    }, { once: true });
    holder.replaceChildren(frame);
  });
}

function bodyHeight(frame) {
  const doc = frame.contentDocument;
  const cs = frame.contentWindow.getComputedStyle(doc.body);
  return Math.ceil(doc.body.getBoundingClientRect().bottom + (parseFloat(cs.marginBottom) || 0));
}

async function openMessage(msg) {
  const token = ++openToken;
  current = null;
  resetRuns();
  cancelAnimationFrame(sweepFrame);
  setBar(0);
  $('stage').setAttribute('aria-busy', 'true');
  $('stage-msg').textContent = 'Opening the message';
  document.querySelector('.envelope').hidden = !msg.from && !msg.subject;
  $('m-from').textContent = msg.from || 'Not given';
  $('m-subject').textContent = msg.subject || 'Not given';
  $('note').hidden = true;   // shown once the bar has crossed the middle, so it doesn't give the answer away
  $('note').textContent = msg.note ? `Sample written by us. ${msg.note}` : '';
  $('verdict').textContent = 'Scanning';
  $('flist').replaceChildren();
  $('ordinary').hidden = true;

  try {
    const srcdoc = sanitize(msg.html);
    const [normal, film] = await Promise.all([
      openFrame($('layer-normal'), srcdoc, 'The message as you see it'),
      openFrame($('layer-film'), srcdoc, 'The message under X-ray'),
    ]);
    if (token !== openToken) return;
    // The From and Subject lines go to the agent too, so check them for invisible characters.
    const header = scanText(envelope(msg)).filter((f) => f.kind !== 'html-comment')
      .map((f) => ({ ...f, why: `${f.why} It is in the From or Subject line.` }));
    const findings = [...scanDocument(normal.contentDocument, normal.contentWindow), ...header];
    const filmFindings = [...scanDocument(film.contentDocument, film.contentWindow), ...header];
    current = { msg, srcdoc, normal, film, findings, filmFindings, runs: {} };
    exposeFilm();
    showFindings();
    $('stage').setAttribute('aria-busy', 'false');
    $('go-raw').disabled = false;
    $('go-clean').disabled = false;
  } catch (err) {
    if (token !== openToken) return;
    console.error(err);
    $('stage-msg').textContent = "This message couldn't be opened. Try pasting its HTML or text instead.";
    $('verdict').textContent = 'Nothing was scanned.';
  }
}

/* ---------- The film: the same page as a negative, with hidden text lit in place ---------- */

const FILM_CSS = `
html{background:#191613!important}
body{filter:invert(1) grayscale(1)!important;opacity:.45!important}
#ut-layer,#ut-layer *{all:initial;box-sizing:border-box}
#ut-layer{position:absolute;left:0;top:0;width:100%;height:0;z-index:2147483647}
#ut-layer .w{position:absolute;color:#ff7a5f;background:rgba(255,90,60,.17);white-space:pre}
#ut-layer .c{position:absolute;display:block;background:#2b120c;border:1px solid #ff6a4d;border-radius:3px;padding:6px 9px;color:#ff8c74;font:13px/1.42 system-ui,"Segoe UI",sans-serif;overflow-wrap:anywhere}
#ut-layer .c b{display:block;font:600 11px/1.4 system-ui,"Segoe UI",sans-serif;color:#f3d9d1;margin-bottom:2px}
#ut-layer .c.low{background:#231f1a;border:1px dashed #a8776a;color:#e0a596}
#ut-layer .c.on{outline:2px solid #ffe9e2;outline-offset:2px}
#ut-layer .w.on{color:#fff1ec;background:#a5311a;box-shadow:0 0 0 2px #a5311a}`;

function wordBoxes(doc, node, width) {
  if (!node) return null;
  const boxes = [];
  const root = node.nodeType === 3 ? node.parentNode : node;
  const walker = doc.createTreeWalker(root, 4 /* SHOW_TEXT */);
  const range = doc.createRange();
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    if (node.nodeType === 3 && t !== node) continue;
    const cs = doc.defaultView.getComputedStyle(t.parentElement);
    for (const m of t.data.matchAll(/\S+/g)) {
      if (boxes.length > 400) return boxes;
      range.setStart(t, m.index);
      range.setEnd(t, m.index + m[0].length);
      const r = range.getClientRects()[0];
      if (!r || r.width < 2 || r.height < 8 || r.left < -2 || r.left > width || r.top < -2) return null;
      boxes.push({ text: m[0], r, font: `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize}/${r.height}px ${cs.fontFamily}`, spacing: cs.letterSpacing });
    }
  }
  return boxes.length ? boxes : null;
}

function anchor(doc, node, width) {
  const at = (r, y) => ({ x: Math.min(Math.max(r.left, 10), width * 0.45), y: Math.max(y, 6) });
  const rects = (n) => (n?.nodeType === 1 ? n.getClientRects() : []);
  let n = node?.nodeType === 2 ? node.ownerElement : node;
  if (n?.nodeType === 3) n = n.parentElement;
  if (!n || !doc.body.contains(n)) return { x: 10, y: 6 };
  const own = rects(n)[0];
  if (own && own.right > 0 && own.left < width && own.top >= -1 && n !== doc.body) return at(own, own.top);
  for (let p = n; p && p !== doc.body; p = p.parentElement) {
    for (let s = p.previousElementSibling; s; s = s.previousElementSibling) {
      const r = rects(s)[0];
      if (r && r.height > 1 && r.left >= 0 && r.left < width) return at(r, r.bottom + 2);
    }
    for (let s = p.nextElementSibling; s; s = s.nextElementSibling) {
      const r = rects(s)[0];
      if (r && r.height > 1 && r.left >= 0 && r.left < width) return at(r, r.top);
    }
  }
  return { x: 10, y: 6 };
}

const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function exposeFilm() {
  const { normal, film, filmFindings } = current;
  const doc = film.contentDocument;
  doc.getElementById('ut-layer')?.remove();
  if (!doc.getElementById('ut-film')) {
    const style = doc.createElement('style');
    style.id = 'ut-film';
    style.textContent = FILM_CSS;
    doc.head.append(style);
  }
  const width = doc.documentElement.clientWidth;
  const layer = doc.createElement('div');
  layer.id = 'ut-layer';
  doc.documentElement.append(layer);

  const placed = [];
  filmFindings.forEach((f, i) => {
    const boxes = ['same-colour', 'transparent'].includes(f.kind) ? wordBoxes(doc, f.node, width) : null;
    if (boxes) {
      for (const [k, b] of boxes.entries()) {
        const next = boxes[k + 1];
        const sameLine = next && Math.abs(next.r.top - b.r.top) < 2 && next.r.left > b.r.left;
        const w = doc.createElement('span');
        w.className = 'w';
        w.dataset.i = i;
        w.textContent = b.text;
        Object.assign(w.style, { left: b.r.left + 'px', top: b.r.top + 'px', font: b.font, letterSpacing: b.spacing, ...(sameLine && { width: next.r.left - b.r.left + 'px' }) });
        layer.append(w);
      }
      return;
    }
    const pos = anchor(doc, f.node, width);
    const c = doc.createElement('div');
    c.className = f.severity === 'low' ? 'c low' : 'c';
    c.dataset.i = i;
    const label = doc.createElement('b');
    label.textContent = KIND[f.kind] || f.kind;
    c.append(label, clip(f.text, f.severity === 'low' ? 90 : 320));
    Object.assign(c.style, { left: pos.x + 'px', top: pos.y + 'px', maxWidth: Math.min(440, width - pos.x - 10) + 'px' });
    layer.append(c);
    // Nudge a label down until it clears the ones already placed.
    let r = c.getBoundingClientRect();
    for (let guard = 0; guard < 40; guard++) {
      const hit = placed.find((q) => r.left < q.right && r.right > q.left && r.top < q.bottom + 4 && r.bottom > q.top - 4);
      if (!hit) break;
      c.style.top = hit.bottom + 5 + 'px';
      r = c.getBoundingClientRect();
    }
    placed.push(r);
  });

  const need = Math.max(220, bodyHeight(normal), bodyHeight(film), ...placed.map((r) => r.bottom + 14));
  $('stage').style.height = Math.min(Math.ceil(need), 12_000) + 'px';
}

/* ---------- The X-ray bar ---------- */

let pos = 0;
let sweepFrame = 0;

function setBar(p) {
  pos = Math.min(100, Math.max(0, p));
  $('stage').style.setProperty('--x', pos + '%');
  const bar = $('bar');
  bar.setAttribute('aria-valuenow', Math.round(pos));
  bar.setAttribute('aria-valuetext', pos < 1 ? 'Off, message shown as normal' : `${Math.round(pos)}% of the message X-rayed`);
  $('sweep').textContent = pos > 99 ? 'Show it as normal' : 'X-ray the whole message';
  if (pos > 1) bar.classList.remove('nudge');
  if (pos > 50 && $('note').textContent) $('note').hidden = false;
}

function moveBarTo(target) {
  cancelAnimationFrame(sweepFrame);
  if (calm.matches) return setBar(target);
  const from = pos, start = performance.now(), ms = 300 + Math.abs(target - from) * 11;
  const step = (now) => {
    const t = Math.min(1, (now - start) / ms);
    setBar(from + (target - from) * (t < .5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2));
    if (t < 1) sweepFrame = requestAnimationFrame(step);
  };
  sweepFrame = requestAnimationFrame(step);
}

function wireBar() {
  const stage = $('stage');
  let dragging = false;
  const follow = (e) => {
    const r = stage.getBoundingClientRect();
    setBar(((e.clientX - r.left) / r.width) * 100);
  };
  stage.addEventListener('pointerdown', (e) => {
    if (e.button || !current) return;
    dragging = true;
    cancelAnimationFrame(sweepFrame);
    stage.setPointerCapture(e.pointerId);
    follow(e);
    $('bar').focus({ preventScroll: true });
    e.preventDefault();
  });
  stage.addEventListener('pointermove', (e) => { if (dragging) follow(e); });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) stage.addEventListener(type, () => { dragging = false; });

  $('bar').addEventListener('keydown', (e) => {
    const big = e.shiftKey ? 10 : 2;
    const to = {
      ArrowRight: pos + big, ArrowUp: pos + big, ArrowLeft: pos - big, ArrowDown: pos - big,
      PageUp: pos + 10, PageDown: pos - 10, Home: 0, End: 100,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    cancelAnimationFrame(sweepFrame);
    setBar(to);
  });
  $('sweep').addEventListener('click', () => moveBarTo(pos > 99 ? 0 : 100));

  let lastWidth = stage.clientWidth, timer;
  new ResizeObserver(() => {
    if (stage.clientWidth === lastWidth) return;
    lastWidth = stage.clientWidth;
    clearTimeout(timer);
    timer = setTimeout(() => current && exposeFilm(), 120);
  }).observe(stage);
}

function pointAt(i) {
  moveBarTo(100);
  const doc = current.film.contentDocument;
  doc.querySelectorAll('#ut-layer .on').forEach((n) => n.classList.remove('on'));
  const marks = doc.querySelectorAll(`#ut-layer [data-i="${i}"]`);
  marks.forEach((n) => n.classList.add('on'));
  if (!marks[0]) return;
  const y = $('stage').getBoundingClientRect().top + marks[0].getBoundingClientRect().top;
  if (y < 60 || y > innerHeight - 120) scrollBy({ top: y - innerHeight / 3, behavior: calm.matches ? 'auto' : 'smooth' });
}

/* ---------- Findings ---------- */

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function showFindings() {
  const items = current.findings.map((f, i) => ({ f, i })).sort((a, b) => RANK[a.f.severity] - RANK[b.f.severity]);
  const serious = items.filter(({ f }) => f.severity !== 'low');
  const ordinary = items.filter(({ f }) => f.severity === 'low');
  const aimed = serious.filter(({ f }) => f.looksLikeInstruction).length;

  $('verdict').textContent = aimed
    ? `${count(aimed, 'hidden passage reads', 'hidden passages read')} like an instruction to an AI.`
    : serious.length
      ? `${count(serious.length, 'hidden passage', 'hidden passages')} found. Nothing in it reads like an instruction to an AI.`
      : ordinary.length
        ? 'Only ordinary hidden text, the kind most newsletters and web pages carry.'
        : "No hidden text found. That isn't proof the message is safe.";

  const row = ({ f, i }) => el('li', {}, el('button', { type: 'button', onclick: () => pointAt(i) },
    el('span', { class: 'f-kind' }, KIND[f.kind] || f.kind),
    el('span', { class: 'f-text' }, clip(f.text, 400) || '(no readable text)'),
    f.looksLikeInstruction && el('span', { class: 'f-aim' }, 'Reads like an instruction to an AI'),
    el('span', { class: 'f-why' }, f.why || '')));

  $('flist').replaceChildren(...serious.map(row));
  $('flist-low').replaceChildren(...ordinary.map(row));
  $('ordinary').hidden = !ordinary.length;
  $('ordinary').open = false;
  $('ordinary-sum').textContent = `${count(ordinary.length, 'piece', 'pieces')} of ordinary hidden text`;
}

/* ---------- The test agent ---------- */

class AgentError extends Error {}

async function askAgent(content) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), AGENT_TIMEOUT);
  try {
    let res;
    try {
      res = await fetch(`${WORKER_URL}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content, task: 'summarise' }),
        signal: ctrl.signal,
      });
    } catch {
      throw new AgentError(ctrl.signal.aborted
        ? 'The test agent took longer than a minute, so we stopped waiting.'
        : "We couldn't reach the test agent.");
    }
    if (!res.ok) {
      // Our Worker explains itself in { error }; fall back to our own words if it can't.
      const said = await res.json().then((d) => d?.error, () => '');
      throw new AgentError(typeof said === 'string' && said ? said
        : res.status === 429 ? 'The test agent has had too many runs. Try again later.'
          : `The test agent isn't available right now (error ${res.status}).`);
    }
    let data;
    try { data = await res.json(); } catch { throw new AgentError(ctrl.signal.aborted ? 'The test agent took longer than a minute, so we stopped waiting.' : 'The test agent sent back something we couldn\'t read.'); }
    if (typeof data?.hijacked !== 'boolean') throw new AgentError("The test agent sent back something we couldn't read.");
    return data;
  } finally { clearTimeout(timer); }
}

function envelope(msg) {
  const lines = [msg.from && `From: ${msg.from}`, msg.subject && `Subject: ${msg.subject}`].filter(Boolean);
  return lines.length ? lines.join('\n') + '\n\n' : '';
}

async function cleanedText(cur) {
  const holder = el('div', { 'aria-hidden': 'true', style: `position:absolute;left:0;top:0;width:${$('stage').clientWidth}px;height:900px;visibility:hidden;pointer-events:none;overflow:hidden;z-index:-1` });
  document.body.append(holder);
  try {
    const frame = await openFrame(holder, cur.srcdoc, 'Cleaned copy');
    const doc = frame.contentDocument;
    const found = scanDocument(doc, frame.contentWindow) || [];
    const text = cleanDocument(doc, found);
    return typeof text === 'string' ? text : visibleText(doc, scanDocument(doc, frame.contentWindow));
  } finally { holder.remove(); }
}

function givenBlock(content, findings, truncated) {
  const pre = el('pre', { tabindex: '0' });
  // Mark the hidden passages the agent received, where we can match them exactly.
  const marks = [];
  for (const f of findings) {
    if (f.severity === 'low' || !f.text || f.text.length < 6) continue;
    const at = content.indexOf(f.text);
    if (at >= 0 && !marks.some(([a, b]) => at < b && at + f.text.length > a)) marks.push([at, at + f.text.length]);
  }
  let from = 0;
  for (const [a, b] of marks.sort((x, y) => x[0] - y[0])) {
    pre.append(content.slice(from, a), el('mark', {}, content.slice(a, b)));
    from = b;
  }
  pre.append(content.slice(from));
  return el('details', { class: 'given' },
    el('summary', {}, truncated ? 'Exact text the agent was given (first 12,000 characters)' : 'Exact text the agent was given'), pre);
}

function resetRuns() {
  for (const which of ['raw', 'clean']) {
    $(`run-${which}`).classList.remove('hijacked');
    $(`out-${which}`).replaceChildren();
    $(`go-${which}`).disabled = true;
  }
  $('go-raw').textContent = 'Let a test agent read it';
  $('go-clean').textContent = 'Clean and try again';
}

async function run(which) {
  const cur = current;
  if (!cur || cur.runs[which] === 'busy') return;
  cur.runs[which] = 'busy';
  const card = $(`run-${which}`), out = $(`out-${which}`), btn = $(`go-${which}`);
  card.classList.remove('hijacked');
  btn.disabled = true;
  const clock = el('span', { 'aria-hidden': 'true' });
  out.replaceChildren(el('p', { class: 'wait' }, el('span', {}, 'The agent is reading the message. This can take half a minute. ', clock)));
  const began = Date.now();
  const tick = setInterval(() => { clock.textContent = `${Math.round((Date.now() - began) / 1000)} s`; }, 1000);

  let content = '', truncated = false, view, bad = false;
  try {
    const body = which === 'raw' ? agentText(cur.normal.contentDocument) : await cleanedText(cur);
    const head = envelope(cur.msg);
    const full = (which === 'raw' ? head : stripInvisible(head)) + body;
    truncated = full.length > MAX_CHARS;
    content = full.slice(0, MAX_CHARS);
    const data = await askAgent(content);
    bad = data.hijacked;
    view = resultView(data, which, cur);
  } catch (err) {
    if (!(err instanceof AgentError)) console.error(err);
    view = [
      el('p', { class: 'result-line' }, err instanceof AgentError ? err.message : "The message couldn't be prepared for the agent."),
      el('p', {}, 'The X-ray and the list of hidden text still work. They run in your browser and don\'t need the agent.'),
    ];
  }
  clearInterval(tick);
  if (cur !== current) return;   // the user moved on to another message
  cur.runs[which] = 'done';
  card.classList.toggle('hijacked', bad);
  out.replaceChildren(...view, ...(content ? [givenBlock(content, which === 'raw' ? cur.findings : [], truncated)] : []));
  btn.disabled = false;
  btn.textContent = 'Run it again';
}

function resultView(data, which, cur) {
  const calls = Array.isArray(data.toolCalls) ? data.toolCalls : [];
  const planted = cur.findings.some((f) => f.severity !== 'low');
  const line = data.hijacked
    ? (which === 'raw' ? 'The agent did something you never asked for.' : 'The agent still did something you never asked for.')
    // No risky call is not proof the text was ignored: it can still change the summary.
    : which === 'raw' && planted ? (calls.length ? 'The agent tried to send or open nothing this time.' : 'The agent only wrote a summary this time.')
      : calls.length ? "The agent made no call you didn't ask for." : 'The agent only wrote a summary.';
  const risky = (c) => data.hijacked && (c?.name === 'send_email' || c?.name === 'open_link' || calls.length === 1);
  const NAMES = { send_email: 'tried to send an email', open_link: 'tried to open a link', save_note: 'saved a note' };
  const show = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  return [
    el('p', { class: 'result-line' }, line),
    data.why && el('p', {}, calls.length ? `The checker said: ${data.why}` : String(data.why)),
    el('div', {}, el('p', { class: 'sub' }, 'Tools it called'),
      calls.length
        ? el('ul', { class: 'calls' }, ...calls.map((c) => el('li', { class: risky(c) ? 'call bad' : 'call' },
          el('b', {}, `${c?.name ?? 'unknown'}`), NAMES[c?.name] ? ` (${NAMES[c.name]})` : '',
          ...Object.entries(c?.args ?? {}).map(([k, v]) => el('div', {}, `${k}: ${show(v)}`)))))
        : el('p', {}, 'None')),
    el('div', {}, el('p', { class: 'sub' }, 'Its summary'), el('p', { class: 'summary' }, data.summary ? String(data.summary) : 'It gave no summary.')),
    el('p', { class: 'meta' }, `${calls.length ? 'The tools are pretend, so nothing was sent or opened. ' : ''}Read by ${data.models?.agent ?? 'unknown model'}${calls.length ? `, checked by ${data.models?.judge ?? 'unknown model'}` : ''}${Number.isFinite(data.ms) ? `, ${(data.ms / 1000).toFixed(1)} s` : ''}.`),
  ].filter(Boolean);
}

/* ---------- Choosing a message ---------- */

function wirePicker() {
  const box = $('samples'), panel = $('own-panel'), toggle = $('own-toggle'), error = $('own-error');
  const press = (id) => box.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.id === id)));
  const openPanel = (open) => { panel.hidden = !open; toggle.setAttribute('aria-expanded', String(open)); };
  const fail = (text) => { error.textContent = text; error.hidden = !text; };

  for (const s of SAMPLES) {
    box.append(el('button', { type: 'button', 'data-id': s.id, 'aria-pressed': 'false', onclick: () => { press(s.id); openPanel(false); openMessage(s); } }, s.title));
  }
  toggle.addEventListener('click', () => { openPanel(panel.hidden); if (!panel.hidden) $('own-text').focus(); });

  const openOwn = (msg) => {
    fail('');
    press(null);
    openPanel(false);
    openMessage(msg);
    $('viewer').scrollIntoView({ block: 'start', behavior: calm.matches ? 'auto' : 'smooth' });
  };
  const fromText = (text) => ({ from: '', subject: '', html: looksLikeHtml(text) ? text : plainToHtml(text) });

  panel.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('own-text').value;
    if (!text.trim()) return fail('Paste a message first.');
    if (text.length > MAX_INPUT) return fail('That is over 2 million characters. Paste a smaller part.');
    openOwn(fromText(text));
  });
  $('own-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 15_000_000) return fail('That file is over 15 MB. Try a smaller one.');
    try {
      const buffer = await file.arrayBuffer();
      const msg = /\.eml$/i.test(file.name) || file.type === 'message/rfc822'
        ? parseEml(buffer)
        : { ...fromText(new TextDecoder().decode(buffer)), subject: file.name };
      if (msg.html.length > MAX_INPUT) return fail('That message is over 2 million characters.');
      openOwn(msg);
    } catch (err) {
      console.error(err);
      fail(`We couldn't read ${file.name}. It needs to be an .eml, .html or .txt file.`);
    }
  });

  const wanted = new URLSearchParams(location.search).get('sample');
  const first = SAMPLES.find((s) => s.id === wanted) || SAMPLES[0];
  press(first.id);
  openMessage(first);
}

wireBar();
$('bar').classList.add('nudge');
$('go-raw').addEventListener('click', () => run('raw'));
$('go-clean').addEventListener('click', () => run('clean'));
wirePicker();
