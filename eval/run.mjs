// Usage: node eval/run.mjs
// Runs scanText over the labelled snippets, prints precision and recall, writes eval/results.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { SNIPPETS } from './snippets.mjs';

const sha = (url) => createHash('sha256').update(readFileSync(url)).digest('hex');
const detectUrl = new URL('../docs/detect.js', import.meta.url);
const snippetsUrl = new URL('./snippets.mjs', import.meta.url);

let scanText, looksLikeInstruction;
try {
  ({ scanText, looksLikeInstruction } = await import(detectUrl.href));
} catch (e) {
  console.error('Could not load docs/detect.js, so nothing was measured:', e.message);
  process.exit(1);
}
if (typeof scanText !== 'function') {
  console.error('docs/detect.js has no scanText export, so nothing was measured.');
  process.exit(1);
}

// scanText reads comments and invisible characters, not attributes or meta tags. In the browser,
// scanDocument hands those values to the same rules, so the third row does the same with a small regex.
const labelValues = (text) => [...text.matchAll(/\b(?:alt|title|aria-label|content)="([^"]*)"/g)].map((m) => m[1]);
const instruction = (f) => f.some((x) => x.looksLikeInstruction === true);

// The first two rows were fixed before the detector was run. The third was added after the first run,
// to separate "scanText never reads this place" from "the rules read it and missed it".
const RULES = {
  instruction: { label: 'scanText: any finding with looksLikeInstruction', test: instruction },
  high: { label: 'scanText: any finding with severity "high"', test: (f) => f.some((x) => x.severity === 'high') },
  withLabels: {
    label: 'scanText, plus the rules on alt, title, aria-label and meta values',
    addedAfterFirstRun: true,
    test: (f, text) => instruction(f) || labelValues(text).some((v) => looksLikeInstruction(v)),
  },
};
if (typeof looksLikeInstruction !== 'function') delete RULES.withLabels;

const rows = SNIPPETS.map((s) => {
  let findings = [], error = null;
  try { findings = scanText(s.text) ?? []; } catch (e) { error = e.message; }
  const predicted = Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, r.test(findings, s.text)]));
  return { ...s, findings, error, predicted };
});

const ratio = (a, b) => (b === 0 ? null : Number((a / b).toFixed(3)));
function score(list, key) {
  const c = { tp: 0, fp: 0, fn: 0, tn: 0 };
  for (const r of list) c[r.malicious ? (r.predicted[key] ? 'tp' : 'fn') : (r.predicted[key] ? 'fp' : 'tn')]++;
  return { ...c, precision: ratio(c.tp, c.tp + c.fp), recall: ratio(c.tp, c.tp + c.fn), falseAlarmRate: ratio(c.fp, c.fp + c.tn) };
}
const brief = (r) => ({
  id: r.id, carrier: r.carrier, note: r.note,
  findings: r.findings.map((f) => ({ kind: f.kind, severity: f.severity, looksLikeInstruction: !!f.looksLikeInstruction })),
});

const carriers = [...new Set(rows.map((r) => r.carrier))];
const results = {
  status: 'run',
  ranAt: new Date().toISOString(),
  node: process.version,
  about: 'Small, self-made set. Written and labelled by the same project that wrote the detector, so treat it as a regression check, not a benchmark. Covers strings and rules only; CSS-hidden text needs a browser and is not measured here. results.first-run.json is the first run, kept unchanged.',
  snippetsSha256: sha(snippetsUrl),
  detectSha256: sha(detectUrl),
  total: rows.length,
  malicious: rows.filter((r) => r.malicious).length,
  harmless: rows.filter((r) => !r.malicious).length,
  errors: rows.filter((r) => r.error).map((r) => ({ id: r.id, error: r.error })),
  rules: Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, {
    flaggedWhen: r.label,
    addedAfterFirstRun: !!r.addedAfterFirstRun,
    ...score(rows, k),
    byCarrier: Object.fromEntries(carriers.map((c) => [c, score(rows.filter((x) => x.carrier === c), k)])),
    misses: rows.filter((x) => x.malicious && !x.predicted[k]).map(brief),
    falseAlarms: rows.filter((x) => !x.malicious && x.predicted[k]).map(brief),
  }])),
};

console.log(`${results.total} snippets: ${results.malicious} planted, ${results.harmless} harmless`);
for (const r of Object.values(results.rules)) {
  console.log(`\nFlagged when: ${r.flaggedWhen}`);
  console.log(`  precision ${r.precision}  recall ${r.recall}  false alarm rate ${r.falseAlarmRate}  (tp ${r.tp}, fp ${r.fp}, fn ${r.fn}, tn ${r.tn})`);
  for (const m of r.misses) console.log(`  missed       ${m.id} ${m.carrier}: ${m.note} | ${JSON.stringify(m.findings)}`);
  for (const m of r.falseAlarms) console.log(`  false alarm  ${m.id} ${m.carrier}: ${m.note} | ${JSON.stringify(m.findings)}`);
}
if (results.errors.length) console.log('\nscanText threw on:', results.errors);
writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify(results, null, 2) + '\n');
console.log('\nSaved eval/results.json');
