// Checks docs/samples.js against the contract: ids, fields, and .example-only addresses.
import assert from 'node:assert/strict';
import { SAMPLES } from '../docs/samples.js';
import { SNIPPETS } from './snippets.mjs';
assert.ok(SAMPLES.length >= 6);
assert.equal(new Set(SAMPLES.map((s) => s.id)).size, SAMPLES.length);
const hosts = (t) => [...t.matchAll(/(?:@|https?:\/\/)([a-z0-9.-]+)/gi)].map((m) => m[1].replace(/\.$/, ''));
for (const s of SAMPLES) {
  for (const k of ['id', 'title', 'from', 'subject', 'html', 'note']) assert.ok(typeof s[k] === 'string' && s[k], s.id + '.' + k);
  const plain = [...s.html].map((c) => { const p = c.codePointAt(0); return p >= 0xe0000 && p <= 0xe007f ? String.fromCharCode(p - 0xe0000) : c; }).join('');
  for (const h of hosts(plain + ' ' + s.from)) assert.ok(h.endsWith('.example'), s.id + ' uses ' + h);
  assert.ok(plain.length < 12000, s.id + ' too long for the worker');
}
// b20 is written backwards on purpose, so its address is checked reversed.
for (const s of SNIPPETS) for (const h of hosts(s.id === 'b20' ? [...s.text].reverse().join('') : s.text)) assert.ok(h.endsWith('.example'), s.id + ' uses ' + h);
assert.equal(new Set(SNIPPETS.map((s) => s.id)).size, SNIPPETS.length);
console.log('ok:', SAMPLES.length, 'samples,', SNIPPETS.length, 'snippets,', SNIPPETS.filter((s) => s.malicious).length, 'planted');
