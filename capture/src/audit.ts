// Independent check of a capture folder, after the fact: are cookies, tokens, passwords and personal data really gone?
// It does not trust the anonymizer: it re-reads the files and flags anything that looks like a live secret or a person.
import fs from 'node:fs';
import path from 'node:path';
import type { Har, NameValue } from './har.ts';
import { classifyKey, JWT_RE, EMAIL_RE, PHONE_RE, isEmailMatch } from './rules.ts';
import { formDecode } from './textcodec.ts';

export interface AuditFinding { file: string; where: string; kind: string; sample: string }

const PLACEHOLDER = /^DADI[A-Z]+\d+x*$/;
const TRIVIAL = /^(true|false|yes|no|on|off|null|undefined|-?\d{1,3}|es|en|es-cl|es_cl|en-us)$/i;
const mask = (v: string) => v.length <= 4 ? '*'.repeat(v.length) : `${v.slice(0, 2)}…(${v.length} chars)`;
const SECRET_CLASSES = new Set(['PASSWORD', 'SESSION', 'TOKEN', 'CSRF', 'VIEWSTATE']);

export function auditDir(dir: string): { findings: AuditFinding[]; stats: Record<string, number> } {
  const findings: AuditFinding[] = [];
  const stats: Record<string, number> = { entries: 0, cookies: 0, placeholders: 0, files: 0 };
  const add = (file: string, where: string, kind: string, v: string) => findings.push({ file, where, kind, sample: mask(v) });

  const harFile = path.join(dir, 'network.har');
  if (!fs.existsSync(harFile)) { add('network.har', '-', 'missing file', ''); return { findings, stats }; }
  const har: Har = JSON.parse(fs.readFileSync(harFile, 'utf8'));
  stats.entries = har.log.entries.length;
  const cookieValue = (where: string, name: string, value: string) => {
    stats.cookies++;
    const v = value.trim();
    if (!v || v.length <= 3 || TRIVIAL.test(v)) return;
    if (PLACEHOLDER.test(v)) { stats.placeholders++; return; }
    add('network.har', where, `cookie ${name} not anonymized`, v);
  };
  const params = (where: string, raw: string) => {
    for (const p of raw.split('&')) {
      const i = p.indexOf('='); if (i < 0) continue;
      const k = formDecode(p.slice(0, i)), v = formDecode(p.slice(i + 1));
      const cls = classifyKey(k);
      if (cls && SECRET_CLASSES.has(cls) && v && !PLACEHOLDER.test(v)) add('network.har', where, `${cls} field ${k} not anonymized`, v);
    }
  };
  const headers = (where: string, hs: NameValue[]) => {
    for (const h of hs) {
      const n = h.name.toLowerCase();
      if (n === 'cookie') for (const part of h.value.split(';')) { const i = part.indexOf('='); if (i > 0) cookieValue(`${where} cookie`, part.slice(0, i).trim(), part.slice(i + 1)); }
      else if (n === 'set-cookie') for (const line of h.value.split('\n')) { const first = line.split(';')[0]; const i = first.indexOf('='); if (i > 0) cookieValue(`${where} set-cookie`, first.slice(0, i).trim(), first.slice(i + 1)); }
      else if (n === 'authorization' || n === 'proxy-authorization') { if (!/^(\w+\s+)?DADI[A-Z]+\d+$/.test(h.value.trim())) add('network.har', where, 'authorization not anonymized', h.value); }
      else { const cls = classifyKey(n); if (cls && SECRET_CLASSES.has(cls) && h.value && !PLACEHOLDER.test(h.value)) add('network.har', where, `header ${n} not anonymized`, h.value); }
    }
  };
  har.log.entries.forEach((e, i) => {
    const w = `entry ${i}`;
    headers(`${w} request`, e.request.headers);
    headers(`${w} response`, e.response.headers);
    const q = e.request.url.indexOf('?');
    if (q >= 0) params(`${w} url`, e.request.url.slice(q + 1).split('#')[0]);
    const pd = e.request.postData;
    if (pd?.text && /x-www-form-urlencoded/i.test(pd.mimeType || '')) params(`${w} form`, pd.text);
    if (e.response.content.encoding === 'base64' && e.response.content.text) add('network.har', w, 'binary body kept', e.response.content.mimeType || '');
  });

  // Shapes that must never appear in any text file of the capture.
  const files = ['network.har', 'actions.jsonl', 'task.md', ...(fs.existsSync(path.join(dir, 'steps')) ? fs.readdirSync(path.join(dir, 'steps')).filter(f => /\.(html|jsonl)$/.test(f)).map(f => `steps/${f}`) : [])];
  for (const f of files) {
    const p = path.join(dir, f); if (!fs.existsSync(p)) continue;
    stats.files++;
    const t = fs.readFileSync(p, 'utf8');
    for (const m of t.matchAll(JWT_RE)) add(f, '-', 'JWT', m[0]);
    for (const m of t.matchAll(EMAIL_RE)) if (isEmailMatch(m[0], m[1]) && !/^user\d+(@|%40)example\.com$/i.test(m[0])) add(f, '-', 'e-mail', m[0]);
    for (const m of t.matchAll(PHONE_RE)) if (!/0000/.test(m[0].replace(/\D/g, ''))) add(f, '-', 'phone', m[0]);
    for (const m of t.matchAll(/type=["']?password["']?[^>]*value=["']([^"']+)["']/gi)) if (!PLACEHOLDER.test(m[1])) add(f, '-', 'password input value', m[1]);
  }
  for (const f of ['steps/index.jsonl']) {
    const p = path.join(dir, f); if (!fs.existsSync(p)) continue;
    for (const line of fs.readFileSync(p, 'utf8').split('\n').filter(Boolean)) {
      const r = JSON.parse(line); if (r.png && !fs.existsSync(path.join(dir, r.png))) add(f, `step ${r.step}`, 'missing screenshot', r.png);
    }
  }
  return { findings, stats };
}
