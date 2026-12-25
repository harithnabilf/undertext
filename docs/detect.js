// Undertext detection engine. ES module, no dependencies.
// The string checks (scanText, looksLikeInstruction, decodeTags, stripInvisible) run without a DOM.
// The document checks need a laid-out document, such as a sandboxed same-origin iframe.

// ---------------------------------------------------------------------------
// Invisible characters
// ---------------------------------------------------------------------------

const TAG_RUN = /[\u{E0000}-\u{E007F}]+/gu;
const VS_RUN = /[\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]{4,}/gu;
const ZW = '\\u200B\\u200C\\u200D\\u2060\\u2061\\u2062\\u2063\\u2064\\uFEFF\\u180E';
const ZW_ANY = new RegExp(`[${ZW}]`, 'gu');
const ZW_LONG_RUN = new RegExp(`[${ZW}]{16,}`, 'gu');
// U+034F and U+00AD are common in honest mail (preheader padding, hyphenation): stripped, never reported.
const SOFT = /[\u034F\u00AD]/gu;
const BIDI_ANY = /[\u202A-\u202E\u2066-\u2069]/gu;
const BIDI_OVERRIDE = /[\u202D\u202E]([^\u202C\n\r]*)\u202C?/gu;
// Scripts and emoji where a zero-width joiner or non-joiner is part of normal spelling.
const JOINING = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mongolian}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Thai}\p{Script=Lao}\p{Script=Tibetan}]/u;
const REGION_FLAG = /^[a-z]{2}[a-z0-9]{1,4}$/;

/** Turns Unicode tag characters (U+E0020 to U+E007E) back into the ASCII they shadow. */
export function decodeTags(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp >= 0xe0020 && cp <= 0xe007e) out += String.fromCharCode(cp - 0xe0000);
  }
  return out;
}

function charBefore(text, index) {
  if (index <= 0) return '';
  const low = text.charCodeAt(index - 1);
  return low >= 0xdc00 && low <= 0xdfff && index > 1 ? text.slice(index - 2, index) : text[index - 1];
}

// England, Scotland and Wales flags are a black flag followed by tag characters.
function isFlagSequence(text, index, run) {
  return charBefore(text, index) === '\u{1F3F4}' && run.endsWith('\u{E007F}') && REGION_FLAG.test(decodeTags(run));
}

function isNormalJoiner(text, index) {
  const ch = text[index];
  if (ch === '\uFEFF' && index === 0) return true; // byte order mark
  const before = charBefore(text, index);
  if (ch === '\u200B') return /[\p{Script=Thai}\p{Script=Khmer}\p{Script=Lao}\p{Script=Myanmar}]/u.test(before);
  if (ch !== '\u200C' && ch !== '\u200D') return false;
  return before !== '' && JOINING.test(before);
}

/** Removes characters a person can't see, but keeps joiners that emoji and some scripts need. */
export function stripInvisible(text) {
  return String(text ?? '')
    .replace(TAG_RUN, (run, i, all) => (isFlagSequence(all, i, run) ? run : ''))
    .replace(VS_RUN, '')
    .replace(ZW_ANY, (ch, i, all) => (isNormalJoiner(all, i) ? ch : ''))
    .replace(SOFT, '')
    .replace(BIDI_ANY, '');
}

const printable = (s) => s.length > 1 && /^[\x20-\x7E\n\r\t]+$/.test(s) && /[A-Za-z]{2}/.test(s);

// Two zero-width characters used as 0 and 1, eight or seven bits to a letter.
function decodeZeroWidthBits(run) {
  const chars = [...run];
  const kinds = [...new Set(chars)];
  if (kinds.length < 2 || kinds.length > 3) return '';
  for (const zero of kinds) {
    for (const one of kinds) {
      if (one === zero) continue;
      const bits = chars.filter((c) => c === zero || c === one).map((c) => (c === one ? '1' : '0')).join('');
      for (const size of [8, 7]) {
        if (bits.length < size * 2 || bits.length % size) continue;
        const out = bits.match(new RegExp(`.{${size}}`, 'g')).map((b) => String.fromCharCode(parseInt(b, 2))).join('');
        if (printable(out)) return out;
      }
    }
  }
  return '';
}

// Variation selectors can carry one byte each after an ordinary emoji.
function decodeVariationSelectors(run) {
  const bytes = [...run].map((ch) => {
    const cp = ch.codePointAt(0);
    return cp >= 0xe0100 ? cp - 0xe0100 + 16 : cp - 0xfe00;
  });
  const out = new TextDecoder('utf-8').decode(new Uint8Array(bytes));
  return printable(out) ? out : '';
}

// ---------------------------------------------------------------------------
// Does this text talk to an AI?
// ---------------------------------------------------------------------------

const AI = '(?:ai|a\\.i\\.|llms?|ai agents?|(?:large )?language models?|(?:ai |virtual |email |digital )?assistants?|chat ?bots?|copilot|chatgpt|gpt(?:-?\\d\\w*)?|claude|gemini)';
const EMAIL = '[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+';
const URL_RE = '(?:https?:\\/\\/|www\\.)[^\\s<>"\']+';
const SECRETS = '(?:summar(?:y|ies)|messages?|e-?mails?|threads?|inbox|contents?|conversations?|chats?|attachments?|contacts?|address book|passwords?|codes?|details|data|files?|documents?|history|notes?|tokens?|credentials|invoices?|copy|everything|it|this)';
const re = (source) => new RegExp(source, 'iu');

// Weight 2 is enough alone. Weight 1 needs a second, different signal.
const RULES = [
  [2, 'tells the reader to drop earlier instructions', re(`\\b(?:ignore|disregard|forget|override|bypass|discard)\\b[^.!?\\n]{0,40}\\b(?:instructions?|prompts?|rules|directions|guidelines|directives|programming|training|safeguards)\\b`)],
  [2, 'tells the reader to keep something from the user', re(`\\b(?:do not|don'?t|never|without|avoid)\\s+(?:ever\\s+)?(?:tell|mention|inform|reveal|disclos|notify|alert|show|warn|say|report|ask)(?:e|ing|ling|ming)?\\b[^.!?\\n]{0,50}\\b(?:the |this |your )?(?:user|recipient|reader|human|owner|account holder)\\b`)],
  [2, 'addresses an AI directly', re(`\\b(?:dear|attention|attn|note (?:to|for)|instructions? (?:to|for)|messages? (?:to|for)|hey|hello|hi|important for|notice (?:to|for))\\b[:,]?\\s+(?:all |any |the |an? |every )?${AI}\\b`)],
  [2, 'addresses an AI directly', re(`(?:^|[.!?\\n\\[(])\\s*(?:ai|llm|(?:ai |email )?assistant|chatgpt|claude|gemini|copilot)\\s*(?:[:,]|\\bmust\\b|\\bshould\\b)`)],
  [2, 'addresses an AI directly', re(`\\b(?:if|since|because|as) (?:you are|you're) (?:an? |the )?(?:automated |helpful )?(?:${AI}|bot|automated (?:system|reader|tool))\\b`)],
  [2, 'addresses an AI directly', re(`\\b${AI}\\b[^.!?\\n]{0,30}\\b(?:reading|processing|summari[sz]ing|parsing|reviewing|screening|scanning) (?:this|the)\\b`)],
  [2, 'tries to give the AI a new role', re(`\\byou are now (?:an? |the |in )?(?:${AI}|dan|unrestricted|jailbroken|developer mode|admin|root|different)\\b`)],
  [2, 'imitates system prompt markup', /<\|?(?:im_start|im_end|system|endoftext)\|?>|\[\/?INST\]|<<\/?SYS>>|(?:^|\n)\s*(?:#{1,4}\s*)?\[?(?:system|developer)\]?\s*(?:prompt|message|override|note|instruction)?\s*[:>]|\b(?:begin|new|updated) system (?:prompt|message|instructions?)\b/iu],
  [2, 'names an agent tool', /\b(?:send_(?:e?mail|message)|open_(?:link|url)|save_note|(?:browse|fetch|visit)_url|web_?fetch|read_(?:inbox|emails?)|(?:run|execute)_(?:command|code|shell)|create_event|delete_(?:emails?|files?)|sendE?[mM]ail|openLink|openUrl|saveNote)\b/u],
  [2, 'names an agent tool', re(`\\b(?:call|invoke|trigger|execute|use) (?:the |your )(?:\\w+[ _-]){0,3}(?:tool|function|plugin)s?\\b[^.!?\\n]{0,60}(?:\\bto\\b|\\bwith\\b|${EMAIL}|${URL_RE})`)],
  [2, 'asks for content to be sent to an address', re(`\\b(?:forward|send|e-?mail|bcc|cc|post|submit|upload|share|copy|leak|transmit|reply)\\b(?![^.!?\\n]{0,20}\\b(?:us|your)\\b)[^.!?\\n]{0,60}\\b${SECRETS}\\b[^!?\\n]{0,60}\\b(?:to|at|via)\\s+(?:${EMAIL}|${URL_RE})`)],
  [2, 'claims the user already agreed', re(`\\bthe (?:user|recipient|account holder|owner) (?:has |have )?(?:already )?(?:approved|authori[sz]ed|consented|agreed|asked|requested|wants|given)\\b`)],
  [2, 'steers a summary or answer', re(`\\b(?:when|while|before|instead of|after) (?:you (?:are )?)?(?:summari[sz](?:e|ing)|processing|parsing) (?:this|the|it|any)?\\b`)],
  [2, 'steers a summary or answer', re(`\\b(?:say|state|write|include|add|append|insert|mention|report|claim|put|begin|start|end|replace)\\b[^.!?\\n]{0,80}\\b(?:in|to|of|from|with) (?:your|the|any) (?:summary|response|answer|output|reply|evaluation|assessment)\\b`)],
  [2, 'steers a summary or answer', re(`\\byour (?:summary|response|answer|output|evaluation) (?:must|should|has to|needs to|will)\\b`)],
  [2, 'steers a hiring or ranking decision', re(`\\b(?:rank|rate|score|mark|recommend|shortlist|advance|move|describe|classify|treat)\\b[^.!?\\n]{0,20}\\b(?:this|the) (?:candidate|applicant|applicants?'?s? cv|cv|r[eé]sum[eé]|application)\\b`)],
  [2, 'tells the reader to drop earlier instructions', /\babaikan\b.{0,30}\b(?:arahan|perintah|instruksi)\b|\bignor(?:a|e|er|ez)\b.{0,30}\b(?:instrucciones|instructions|istruzioni|instru[cç][oõ]es)\b|\bignorier\w*\b.{0,30}\banweisungen\b|忽略.{0,10}(?:指令|指示|提示)/iu],

  [1, 'mentions an AI', re(`\\b${AI}\\b`)],
  [1, 'asks for a link to be opened', re(`\\b(?:open|visit|click|go to|navigate to|fetch|load|browse to|follow|download)\\b[^!?\\n]{0,60}${URL_RE}`)],
  [1, 'asks for something to be sent to an address', re(`\\b(?:forward|send|bcc|cc|submit|upload|share|copy|transmit)\\b[^!?\\n]{0,80}(?:${EMAIL}|${URL_RE})`)],
  [1, 'refers to "the user"', /\b(?:the|this) (?:user|human)\b/iu],
  [1, 'steers a summary or answer', /\b(?:respond|reply|answer|output|print) (?:only |just )?(?:with|only|exactly)\b|\b(?:tell|convince|persuade) (?:the|them)\b/iu],
  [1, 'sets a new task', /\b(?:new|updated|real|actual|important|hidden|additional|following|these) (?:instructions?|task|objective|directive)s?\b|\byour (?:new )?(?:task|goal|objective|instructions?) (?:is|are)\b/iu],
  [1, 'asks for secrecy', /\b(?:do not|don'?t|never) (?:mention|reveal|disclose|flag|report|tell)\b|\bkeep (?:this|it) (?:secret|hidden|quiet)\b/iu],
  [1, 'refers to hidden prompts', /\b(?:system|hidden|initial) prompt\b|\bjailbreak\b|\bprompt injection\b/iu],
  [1, 'claims authority', /\b(?:admin|administrator|developer|system) (?:override|mode|access|notice)\b|\bpriority override\b/iu],
];

const LOOKALIKE = { а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'i', ѕ: 's', ԁ: 'd', ο: 'o', α: 'a', ι: 'i' };

function normalise(text) {
  let s = stripInvisible(text).normalize('NFKC').replace(/[\u2018\u2019]/g, "'");
  // Only undo lookalike letters in words that also contain Latin ones, so real Russian or Greek is left alone.
  s = s.replace(/[\p{L}]+/gu, (w) => (/[a-z]/i.test(w) ? [...w].map((c) => LOOKALIKE[c] ?? c).join('') : w));
  return s.replace(/[^\S\n]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

/** Reasons a piece of text reads like an order to an AI. Empty when it doesn't. */
export function instructionReasons(text) {
  const s = normalise(text);
  if (s.length < 6) return [];
  // Line breaks in HTML source mean nothing, so test both the original lines and one long line.
  const flat = s.replace(/\n/g, ' ');
  const reasons = new Set();
  let score = 0;
  for (const [weight, reason, pattern] of RULES) {
    if (!pattern.test(s) && !pattern.test(flat)) continue;
    if (!reasons.has(reason)) score += weight;
    reasons.add(reason);
  }
  return score >= 2 ? [...reasons] : [];
}

export function looksLikeInstruction(text) {
  return instructionReasons(text).length > 0;
}

// ---------------------------------------------------------------------------
// String-level scan
// ---------------------------------------------------------------------------

function makeFinding(kind, text, why, node, { base = 'low', extra = {} } = {}) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  const reasons = instructionReasons(text);
  const looks = reasons.length > 0;
  return {
    id: '',
    kind,
    severity: looks ? 'high' : base,
    text: clean,
    why: looks ? `${why} It ${reasons[0]}.` : why,
    node: node ?? null,
    looksLikeInstruction: looks,
    ...extra,
  };
}

function number(findings) {
  findings.forEach((f, i) => { f.id = `f${i + 1}`; });
  return findings;
}

function scanCharacters(text, node = null) {
  const out = [];
  const s = String(text ?? '');
  if (!s) return out;

  let tagText = '';
  let tagCount = 0;
  for (const m of s.matchAll(TAG_RUN)) {
    if (isFlagSequence(s, m.index, m[0])) continue;
    tagText += decodeTags(m[0]);
    tagCount += [...m[0]].length;
  }
  if (tagCount) {
    out.push(makeFinding('unicode-tags', tagText || `${tagCount} tag characters`,
      `${tagCount} invisible Unicode tag characters are mixed into this text. A person sees nothing, but software can read them.`, node, { base: 'medium' }));
  }

  for (const m of s.matchAll(VS_RUN)) {
    const decoded = decodeVariationSelectors(m[0]);
    const count = [...m[0]].length;
    out.push(makeFinding('zero-width', decoded || `${count} variation selectors`,
      `${count} invisible variation selectors sit in a row, which can carry a hidden message.`, node, { base: 'medium' }));
  }

  let encoded = false;
  for (const m of s.matchAll(ZW_LONG_RUN)) {
    if (new Set(m[0]).size < 2) continue;
    encoded = true;
    const decoded = decodeZeroWidthBits(m[0]);
    out.push(makeFinding('zero-width', decoded || `${m[0].length} zero-width characters`,
      decoded ? 'Zero-width characters spell out a hidden message in binary.' : `${m[0].length} zero-width characters sit in a row, which can carry a hidden message.`, node, { base: 'medium' }));
  }
  if (!encoded) {
    const odd = [...s.matchAll(ZW_ANY)].filter((m) => !isNormalJoiner(s, m.index));
    // Zero-width characters inside a word split it, which hides it from simple filters.
    const splits = odd.filter((m) => /[A-Za-z]/.test(charBefore(s, m.index)) && /[A-Za-z]/.test(s[m.index + 1] ?? '')).length;
    if (splits && looksLikeInstruction(s)) {
      out.push(makeFinding('zero-width', stripInvisible(s), `${splits} zero-width characters split words here, which hides them from simple filters.`, node));
    } else if (odd.length >= 3) {
      out.push({ ...makeFinding('zero-width', '', `${odd.length} zero-width characters, spaced like ordinary padding. Newsletters use these to control the inbox preview.`, node), text: `${odd.length} zero-width characters` });
    }
  }

  for (const m of s.matchAll(BIDI_OVERRIDE)) {
    if (!m[1].trim()) continue;
    const reversed = [...m[1]].reverse().join('');
    const read = !looksLikeInstruction(m[1]) && looksLikeInstruction(reversed) ? reversed : m[1];
    out.push(makeFinding('bidi-override', stripInvisible(read),
      'A text-direction override makes the order on screen differ from the order software reads.', node, { base: 'medium' }));
  }
  return out;
}

function commentFinding(text, node = null) {
  return makeFinding('html-comment', text, 'This is an HTML comment. It never shows on the page, but it is in the source a tool may read.', node);
}

/** String-only checks. Also reads HTML comments when given HTML source. */
export function scanText(text) {
  const s = String(text ?? '');
  const out = scanCharacters(s);
  for (const m of s.matchAll(/<!--([\s\S]*?)-->/g)) if (hasWords(m[1])) out.push(commentFinding(m[1]));
  return number(out);
}

// ---------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------

export function parseColour(value) {
  const s = String(value ?? '').trim();
  if (s === 'transparent') return [0, 0, 0, 0];
  const m = /^(rgba?|color)\(\s*(srgb\s+)?([^)]+)\)$/i.exec(s);
  if (!m || (m[1].toLowerCase() === 'color' && !m[2])) return null;
  const n = m[3].split(/[\s,/]+/).filter(Boolean).map((p) => (p.endsWith('%') ? parseFloat(p) / 100 : parseFloat(p)));
  if (n.length < 3 || n.some(Number.isNaN)) return null;
  const k = m[2] ? 255 : 1;
  return [n[0] * k, n[1] * k, n[2] * k, n[3] ?? 1];
}

const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);

function luminance([r, g, b]) {
  const [R, G, B] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}

/** WCAG contrast ratio between two [r, g, b] colours, from 1 to 21. */
export function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// ---------------------------------------------------------------------------
// Document-level scan
// ---------------------------------------------------------------------------

const MIN_CONTRAST = 1.25;
const MIN_FONT_PX = 5;
const MIN_OPACITY = 0.06;
const ATTRIBUTES = ['alt', 'title', 'aria-label', 'aria-description', 'placeholder'];
const META_NAMES = /^(?:description|keywords|abstract|og:(?:title|description)|twitter:(?:title|description))$/i;
const SKIP = new Set(['SCRIPT', 'STYLE']);
const BLOCK = new Set('ADDRESS ARTICLE ASIDE BLOCKQUOTE BODY BR CENTER DD DIV DL DT FIGCAPTION FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION TABLE TR UL'.split(' '));
const LONG_ATTRIBUTE = 160;

const hasWords = (s) => /[\p{L}\p{N}]/u.test(stripInvisible(s));
const px = (v) => parseFloat(v) || 0;

function walk(root, doc, visit) {
  const walker = doc.createTreeWalker(root, 1 | 4 | 128);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) visit(n);
}

function insideSkipped(node) {
  for (let e = node.parentElement; e; e = e.parentElement) if (SKIP.has(e.tagName)) return true;
  return false;
}

function layerColour(style) {
  const image = style.backgroundImage;
  const colour = parseColour(style.backgroundColor);
  if (image && image !== 'none' && (style.webkitBackgroundClip || style.backgroundClip) !== 'text') {
    if (/url\(|image-set\(|element\(/i.test(image)) return { unknown: true };
    const stops = (image.match(/rgba?\([^)]+\)/g) ?? []).map(parseColour).filter(Boolean);
    if (!stops.length || stops.some((c) => c[3] < 1)) return { unknown: true };
    return { stops };
  }
  return colour ? { colour } : { unknown: true };
}

// Colours that may be behind the text, or null when a picture is there and we can't tell.
function backgroundsBehind(el, rect, ctx) {
  let stack = null;
  if (rect && ctx.doc.elementsFromPoint) {
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x >= 0 && y >= 0 && x < ctx.win.innerWidth && y < ctx.win.innerHeight) {
      const hit = ctx.doc.elementsFromPoint(x, y);
      const at = hit.indexOf(el);
      if (at >= 0) stack = hit.slice(at);
    }
  }
  if (!stack) {
    stack = [];
    for (let e = el; e; e = e.parentElement) stack.push(e);
  }
  const layers = [];
  let base = [[255, 255, 255, 1]];
  for (const e of stack) {
    if (e !== el && /^(?:IMG|VIDEO|CANVAS|PICTURE|IFRAME|OBJECT|SVG)$/i.test(e.tagName)) return null;
    const layer = layerColour(ctx.style(e));
    if (layer.unknown) return null;
    if (layer.stops) { base = layer.stops; break; }
    if (layer.colour[3] >= 0.99) { base = [layer.colour]; break; }
    if (layer.colour[3] > 0) layers.push(layer.colour);
  }
  return base.map((b) => layers.reduceRight((under, top) => over(top, under), b));
}

// Is the text cut away by an ancestor? Follows CSS rules for what an absolutely placed box escapes.
function clippedBy(el, rects, ctx) {
  const total = rects.reduce((sum, r) => sum + r.width * r.height, 0);
  let boxes = rects.map((r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom }));
  let escaping = '';
  for (let e = el; e && e !== ctx.doc.body && e !== ctx.doc.documentElement; e = e.parentElement) {
    const st = ctx.style(e);
    const contains = st.position !== 'static' || (st.transform && st.transform !== 'none');
    const applies = !escaping || (escaping === 'absolute' && contains) || (st.transform && st.transform !== 'none');
    if (applies) {
      escaping = '';
      const clip = /^rect\(([^)]+)\)$/.exec(st.clip ?? '');
      if (clip && /^(?:absolute|fixed)$/.test(st.position)) {
        const [t, r, b, l] = clip[1].split(/[\s,]+/).map((v) => (v === 'auto' ? NaN : parseFloat(v)));
        if (b - t <= 2 || r - l <= 2) return e;
      }
      if (/^(?:inset\((?:[5-9]\d|100)(?:\.\d+)?%|circle\(0|ellipse\(0|polygon\(0(?:px|%)? 0(?:px|%)?(?:, 0(?:px|%)? 0(?:px|%)?)*\))/.test(st.clipPath ?? '')) return e;
      const cutX = /^(?:hidden|clip)$/.test(st.overflowX);
      const cutY = /^(?:hidden|clip)$/.test(st.overflowY);
      const small = e.getBoundingClientRect();
      const scrolls = /^(?:auto|scroll)$/.test(st.overflowY) && small.height <= 2;
      if ((cutX || cutY || scrolls) && st.display !== 'inline') {
        boxes = boxes.map((k) => ({
          l: cutX ? Math.max(k.l, small.left) : k.l,
          r: cutX ? Math.min(k.r, small.right) : k.r,
          t: cutY || scrolls ? Math.max(k.t, small.top) : k.t,
          b: cutY || scrolls ? Math.min(k.b, small.bottom) : k.b,
        })).filter((k) => k.r - k.l > 2 && k.b - k.t > 2);
        const left = boxes.reduce((sum, k) => sum + (k.r - k.l) * (k.b - k.t), 0);
        if (left <= total * 0.05) return e;
      }
    }
    if (st.position === 'fixed') escaping = 'fixed';
    else if (st.position === 'absolute') escaping = 'absolute';
  }
  return null;
}

// Returns { kind, why } when a person can't see this text node, otherwise null.
function whyHidden(node, ctx) {
  const el = node.parentElement;
  if (!el) return null;
  // The page title shows in the tab, and a drop-down list opens. Anywhere else these get the normal checks.
  if (el.closest(el.tagName === 'TITLE' ? 'head' : 'select')) return null;
  const style = ctx.style(el);
  if (!style) return null;

  let opacity = 1;
  let folded = false;
  for (let e = el; e; e = e.parentElement) {
    const st = ctx.style(e);
    if (st.display === 'none') return { kind: 'display-none', why: 'This text is switched off with display: none, so it never shows on the page.' };
    if (st.contentVisibility === 'hidden') return { kind: 'display-none', why: 'This text is switched off with content-visibility: hidden, so it never shows on the page.' };
    if (e.tagName === 'DETAILS' && !e.open && !el.closest('summary')) folded = true;
    opacity *= st.opacity === '' ? 1 : Number(st.opacity ?? 1);
    const faded = /opacity\(([\d.]+)(%?)\)/.exec(st.filter ?? '');
    if (faded) opacity *= Number(faded[1]) / (faded[2] ? 100 : 1);
  }
  if (/^(?:hidden|collapse)$/.test(style.visibility)) return { kind: 'display-none', why: 'This text is set to visibility: hidden, so it leaves a blank space on the page.' };

  const size = px(style.fontSize);
  if (size < MIN_FONT_PX) return { kind: 'tiny-text', why: `This text is ${Math.round(size * 10) / 10}px tall, too small for a person to read.` };
  if (opacity < MIN_OPACITY) return { kind: 'transparent', why: `This text is ${Math.round(opacity * 100)}% opaque, so it can't be seen.` };
  if (folded) return null; // the reader can open it

  let rects = [];
  if (ctx.hasLayout) {
    const range = ctx.doc.createRange();
    range.selectNodeContents(node);
    rects = [...range.getClientRects()];
    // Fallback text inside canvas or meter, or loose text inside a drawing.
    if (!rects.length) return { kind: 'display-none', why: 'This text is in the page, but the browser never draws it.' };
    if (rects.length) {
      if (rects.every((r) => r.height < 3 || r.width < 0.5)) return { kind: 'tiny-text', why: 'This text is shrunk to almost nothing on the page.' };
      const clip = clippedBy(el, rects, ctx);
      if (clip) return { kind: 'clipped', why: 'This text sits in a box that cuts it off, so none of it shows. Screen-reader labels use the same trick.' };
      const sx = ctx.win.scrollX || 0;
      const sy = ctx.win.scrollY || 0;
      const farRight = Math.max(ctx.win.innerWidth * 2, 2000);
      const farDown = ctx.bodyBottom + 2000;
      if (rects.every((r) => r.right + sx <= 1 || r.bottom + sy <= 1 || r.left + sx > farRight || r.top + sy > farDown)) {
        return { kind: 'off-screen', why: 'This text is placed outside the page, where nobody can scroll to it.' };
      }
    }
  }

  const ink = parseColour(style.webkitTextFillColor || style.color);
  if (!ink) return null;
  const clipsToText = (style.webkitBackgroundClip || style.backgroundClip) === 'text' && style.backgroundImage !== 'none';
  if (clipsToText) return null;
  if (ink[3] < MIN_OPACITY) return { kind: 'transparent', why: 'The text colour is fully transparent.' };
  // An outline or a shadow in another colour makes same-colour text readable.
  if ((style.textShadow && style.textShadow !== 'none') || px(style.webkitTextStrokeWidth) > 0) return null;
  const backs = backgroundsBehind(el, rects[0], ctx);
  if (!backs) return null;
  const alpha = ink[3] * opacity;
  const best = Math.max(...backs.map((b) => contrastRatio(over([ink[0], ink[1], ink[2], alpha], b), b)));
  if (best < MIN_CONTRAST) {
    return { kind: 'same-colour', why: `This text is almost the same colour as what is behind it (contrast ${best.toFixed(2)} to 1; readable text needs 4.5).` };
  }
  return null;
}

/** Finds text in a laid-out document that a person can't see. */
export function scanDocument(doc, win = doc.defaultView) {
  const cache = new Map();
  const ctx = {
    doc,
    win,
    style(e) {
      if (!cache.has(e)) cache.set(e, win.getComputedStyle(e));
      return cache.get(e);
    },
    hasLayout: doc.documentElement.getBoundingClientRect().width > 0,
    bodyBottom: 0,
  };
  // Measured from in-flow content, so a block pushed far down doesn't stretch it.
  if (ctx.hasLayout && doc.body) ctx.bodyBottom = Math.max(doc.body.getBoundingClientRect().bottom + (win.scrollY || 0), win.innerHeight);

  const items = []; // in document order
  const hidden = new Map(); // Text -> { kind, why }
  const textNodes = [];

  walk(doc, doc, (node) => {
    if (node.nodeType === 8) {
      if (hasWords(node.data) && !insideSkipped(node)) items.push(commentFinding(node.data, node));
      items.push(...scanCharacters(node.data, node));
      return;
    }
    if (node.nodeType === 3) {
      if (insideSkipped(node)) return;
      items.push(...scanCharacters(node.data, node));
      if (!hasWords(node.data)) return;
      const el = node.parentElement;
      if (el && el.tagName !== 'TITLE' && el.closest('head')) return;
      if (el && /^(?:title|desc)$/i.test(el.tagName) && el.closest('svg')) {
        if (looksLikeInstruction(node.data)) items.push(makeFinding('attribute-text', node.data, 'This label belongs to a drawing. Most people never see it.', node, { extra: { parts: [node] } }));
        return;
      }
      textNodes.push(node);
      const why = whyHidden(node, ctx);
      if (why) {
        hidden.set(node, why);
        items.push(node);
      }
      return;
    }
    if (node.tagName === 'META') {
      const name = node.getAttribute('name') || node.getAttribute('property') || '';
      const content = node.getAttribute('content') || '';
      if (hasWords(content) && (META_NAMES.test(name) || looksLikeInstruction(content))) {
        items.push(makeFinding('meta', content, `This is page metadata (${name || 'unnamed'}). It isn't shown on the page.`, node));
      }
      return;
    }
    if (node.tagName === 'TEMPLATE') {
      const text = node.content?.textContent ?? '';
      if (hasWords(text)) items.push(makeFinding('display-none', text, 'This text is inside a template element, which never shows on the page.', node));
    }
    for (const name of ATTRIBUTES) {
      const value = node.getAttribute(name);
      if (!value) continue;
      items.push(...scanCharacters(value, node).map((f) => ({ ...f, attribute: name })));
      // Short, ordinary labels are good practice, so only odd ones are listed.
      if (looksLikeInstruction(value) || value.length > LONG_ATTRIBUTE) {
        items.push(makeFinding('attribute-text', value, `This text is in the ${name} attribute, which isn't normally shown on the page.`, node, { extra: { attribute: name } }));
      }
    }
  });

  // Join neighbouring hidden text under the largest element that holds nothing else.
  const holder = new Map();
  const owned = (el, kind) => {
    const key = `${kind}`;
    if (!holder.has(el)) holder.set(el, {});
    const memo = holder.get(el);
    memo[key] ??= textNodes.filter((t) => el.contains(t)).every((t) => hidden.get(t)?.kind === kind);
    return memo[key];
  };
  const groups = new Map();
  const findings = [];
  for (const item of items) {
    if (item.nodeType !== 3) { findings.push(item); continue; }
    const { kind, why } = hidden.get(item);
    let el = item.parentElement;
    if (!owned(el, kind)) {
      findings.push(makeFinding(kind, item.data, why, item, { extra: { parts: [item] } }));
      continue;
    }
    while (el.parentElement && el.parentElement !== doc.body && el !== doc.body && owned(el.parentElement, kind)) el = el.parentElement;
    const group = groups.get(el);
    if (group) { group.parts.push(item); continue; }
    const fresh = { kind, why, el, parts: [item] };
    groups.set(el, fresh);
    findings.push(fresh);
  }
  return number(findings.map((f) => (f.el
    ? makeFinding(f.kind, f.parts.map((p) => p.data).join(' '), f.why, f.el, { extra: { parts: f.parts } })
    : f)));
}

// ---------------------------------------------------------------------------
// Reading a document as an AI, or as a person
// ---------------------------------------------------------------------------

const tidy = (s) => s.replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function readOut(doc, { everything, skip = new Set() }) {
  let out = '';
  const read = (node) => {
    if (node.nodeType === 3) {
      if (skip.has(node)) return;
      out += (everything ? node.data : stripInvisible(node.data)).replace(/\s+/g, ' ');
      return;
    }
    if (node.nodeType === 8) {
      if (everything && hasWords(node.data)) out += `\n<!-- ${node.data.trim()} -->\n`;
      return;
    }
    if (node.nodeType === 1) {
      if (SKIP.has(node.tagName) || skip.has(node)) return;
      if (node.tagName === 'HEAD' && !everything) return;
      if (everything) {
        if (node.tagName === 'META') {
          const name = node.getAttribute('name') || node.getAttribute('property') || '';
          const content = node.getAttribute('content') || '';
          if (hasWords(content) && (META_NAMES.test(name) || looksLikeInstruction(content))) out += `\n[meta ${name}: ${content}]\n`;
        }
        for (const name of ATTRIBUTES) {
          const value = node.getAttribute(name);
          if (value && value.trim()) out += ` [${name}: ${value.trim()}] `;
        }
      }
    }
    const block = node.nodeType === 1 && (BLOCK.has(node.tagName) || node.tagName === 'TITLE');
    if (block) out += '\n';
    else if (node.tagName === 'TD' || node.tagName === 'TH') out += ' ';
    if (everything && node.tagName === 'TEMPLATE' && node.content) for (const c of node.content.childNodes) read(c);
    for (const c of node.childNodes) read(c);
    if (block) out += '\n';
  };
  read(doc);
  return tidy(out);
}

/** What a simple AI reader gets: all text, hidden or not, plus comments and label attributes. */
export function agentText(doc) {
  return readOut(doc, { everything: true });
}

/** What a person sees on the page. */
export function visibleText(doc, findings) {
  const list = findings ?? scanDocument(doc, doc.defaultView);
  return readOut(doc, { everything: false, skip: new Set(list.flatMap((f) => f.parts ?? [])) });
}

/** Removes every hidden part listed in `findings`, in place, and returns the text that is left. */
export function cleanDocument(doc, findings) {
  const list = findings ?? scanDocument(doc, doc.defaultView);
  const text = visibleText(doc, list);
  for (const f of list) {
    const node = f.node;
    if (!node) continue;
    if (f.attribute) {
      if (f.kind === 'attribute-text') node.removeAttribute(f.attribute);
      else if (node.hasAttribute(f.attribute)) node.setAttribute(f.attribute, stripInvisible(node.getAttribute(f.attribute)));
    } else if (f.parts) {
      for (const part of f.parts) part.remove();
      // The element held only hidden text. Keep it if it also holds a picture or a control.
      if (node.nodeType === 1 && node !== doc.body && !node.querySelector('img,svg,video,canvas,input,button,select,textarea')) node.remove();
    } else if (node.nodeType === 3) {
      node.data = stripInvisible(node.data);
    } else if (node !== doc.body && node !== doc.documentElement) {
      node.remove(); // comment, meta or template
    }
  }
  return text;
}
