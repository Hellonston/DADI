// Writes the anonymized capture to disk. This is the only place that writes, and it only receives anonymized data.
import fs from 'node:fs';
import path from 'node:path';
import type { AnonymizeResult } from './anonymize.ts';
import { redactPngs } from './screens.ts';

export interface WriteMeta { url: string; portal: string; passes: string[]; finishedBy: string; started: string; ended: string }

export async function writeCapture(dir: string, res: AnonymizeResult, meta: WriteMeta): Promise<string[]> {
  fs.mkdirSync(path.join(dir, 'steps'), { recursive: true });
  const files: string[] = [];
  const w = (name: string, data: string | Buffer) => { fs.writeFileSync(path.join(dir, name), data); files.push(name); };

  w('network.har', JSON.stringify(res.har, null, 1));
  w('actions.jsonl', res.actions.map(a => JSON.stringify(a)).join('\n') + (res.actions.length ? '\n' : ''));
  if (res.task !== undefined) w('task.md', res.task.endsWith('\n') ? res.task : res.task + '\n');

  const withPng = res.snapshots.filter(s => s.png);
  let pngs: Buffer[] = [];
  let screenshotNote = '';
  try { pngs = await redactPngs(withPng.map(s => ({ png: s.png!, rects: s.redactRects, dpr: s.dpr }))); }
  catch (e) { screenshotNote = `screenshots not written: redaction failed (${String(e).split('\n')[0]})`; }
  const index: Record<string, unknown>[] = [];
  for (const s of res.snapshots) {
    const base = `steps/${String(s.i + 1).padStart(4, '0')}`;
    const rec: Record<string, unknown> = { step: s.i + 1, pass: s.pass, trigger: s.trigger, t: s.t, url: s.url, title: s.title, redacted_boxes: s.redactRects.length };
    if (s.html !== undefined) { w(`${base}.html`, s.html); rec.html = `${base}.html`; }
    const k = withPng.indexOf(s);
    if (k >= 0 && pngs[k]) { w(`${base}.png`, pngs[k]); rec.png = `${base}.png`; }
    index.push(rec);
  }
  w('steps/index.jsonl', index.map(r => JSON.stringify(r)).join('\n') + (index.length ? '\n' : ''));

  const report = { ...res.report, capture: { ...meta, screenshots: pngs.length, screenshotNote: screenshotNote || undefined } };
  w('redaction_report.json', JSON.stringify(report, null, 2));
  w('redaction_report.md', reportMd(res, meta, pngs.length, screenshotNote));
  return files;
}

function reportMd(res: AnonymizeResult, meta: WriteMeta, nPng: number, note: string): string {
  const r = res.report;
  const byPass = new Map<string, number>();
  for (const e of res.har.log.entries) byPass.set(e._dadiPass || '?', (byPass.get(e._dadiPass || '?') || 0) + 1);
  const L: string[] = [];
  L.push(`# Redaction report`, '');
  L.push(`Portal: ${meta.portal}. Start URL: ${meta.url}. Recorded ${meta.started} to ${meta.ended}, finished by: ${meta.finishedBy}.`, '');
  L.push(`Leak check: **${r.leakCheck.passed ? 'PASSED' : 'FINDINGS (see below)'}**. No original value of any category below is present in network.har, actions.jsonl, task.md or steps/*.html.`, '');
  L.push(`Contents: ${r.counts.entries} requests, ${r.counts.actions} UI actions, ${r.counts.snapshots} steps (${nPng} screenshots${note ? `; ${note}` : ''}).`, '');
  L.push(`Passes: ${meta.passes.map(p => `${p} (${byPass.get(p) || 0} requests)`).join(', ')}.`, '');
  L.push('## What was replaced', '', '| Category | Distinct values | Replacements | Placeholder or fake |', '|---|---|---|---|');
  for (const c of r.categories) L.push(`| ${c.category} | ${c.distinct} | ${c.occurrences} | ${c.placeholders.slice(0, 3).join(', ')}${c.placeholders.length > 3 ? ', ...' : ''} |`);
  L.push('', 'Secrets (cookies, sessions, Authorization, tokens, CSRF, ViewState, passwords) become `DADI<CATEGORY><n>`; ViewState and CSRF keep their original length.',
    'Personal data become fakes with the same shape: RUTs with a valid check digit and the same format, `user<n>@example.com`, `+56 9 0000 000n`, amounts with the same number of digits, `Name<n>`, `Address<n>`, `Typed<n>`. The same original always gets the same placeholder in every request, so the dependencies between requests survive.', '');
  L.push('## Where', '', '| Location | Category | Replacements |', '|---|---|---|');
  for (const [k, v] of Object.entries(r.locations).sort((a, b) => b[1] - a[1]).slice(0, 40)) { const i = k.lastIndexOf(' '); L.push(`| ${k.slice(0, i)} | ${k.slice(i + 1)} | ${v} |`); }
  L.push('', '## Personal data learned (placeholders only)', '',
    'Where each replaced value was learned. Check that each row is really personal data: a public word here (a menu, a route, a product) means over-redaction, and the mapping will see a placeholder instead of the real word.', '',
    '| Placeholder | Category | Learned from | Replacements |', '|---|---|---|---|');
  const learned = [...r.learned].sort((a, b) => b.replacements - a.replacements);
  for (const l of learned.slice(0, 150)) L.push(`| ${l.placeholder} | ${l.category} | ${l.source.replace(/\|/g, '/')} | ${l.replacements} |`);
  if (learned.length > 150) L.push(`| ... | | ${learned.length - 150} more in redaction_report.json | |`);
  if (!learned.length) L.push('| (none) | | | |');
  if (r.namesSkippedAsSiteVocabulary) L.push('', `${r.namesSkippedAsSiteVocabulary} word(s) found in name fields were kept because the site uses them as a route or field name.`);
  L.push('', '## Fields that held sensitive data (names only)', '');
  for (const [cat, fields] of Object.entries(r.redactedFields)) L.push(`- ${cat}: ${fields.map(f => '`' + f.replace(/`/g, '') + '`').join(', ')}`);
  L.push('', '## Bodies not kept', '');
  if (!r.droppedBodies.length) L.push('None.');
  const reasons = new Map<string, number>();
  for (const d of r.droppedBodies) reasons.set(d.reason, (reasons.get(d.reason) || 0) + 1);
  for (const [k, v] of reasons) L.push(`- ${k}: ${v}`);
  L.push('', '## Leak check findings', '');
  if (!r.leakCheck.findings.length) L.push('None.');
  for (const f of r.leakCheck.findings) L.push(`- ${f.where}: ${f.categories.join(', ')}. Action: ${f.action}.`);
  L.push('', '## Not covered', '',
    '- Personal data that appears only as free text with no telling label, and was not typed in this session nor listed in `~/.dadi/redact.txt`, can survive. Review `steps/*.png` and spot-check the HTML before sharing.',
    '- Images, PDFs and other binary bodies are not kept (only their size and type).',
    '- Text drawn inside images or canvas is not detected in screenshots.',
    '- WebSocket frames are not recorded.', '');
  return L.join('\n');
}
