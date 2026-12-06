// dadi capture <url> --task "..."      record a real session, write only the anonymized copy
// dadi anonymize <file.har>            anonymize a HAR exported elsewhere (DevTools, another tool)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCapture } from './recorder.ts';
import { anonymize, type AnonymizeInput, type AnonymizeResult } from './anonymize.ts';
import { writeCapture } from './output.ts';
import { startControl } from './control.ts';
import { Cua } from './cua.ts';
import { auditDir } from './audit.ts';
import type { Har } from './har.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `usage:
  dadi capture <url> [--task "..." | --task-file task.md] [--portal name] [--out dir]
                     [--redact-file file] [--channel chrome] [--no-screenshots] [--headless]
                     [--control dir | --no-control] [--driver playwright|cua]
  dadi anonymize <file.har> [--out dir] [--redact-file file] [--delete-input]
  dadi audit <capture dir>      re-check a capture: no live cookies, tokens, passwords, e-mails, phones

--driver cua: the agent's clicks and typing go through Cua Driver (github.com/trycua/cua) and the OS accessibility
layer, in the background; Playwright still records. Needs cua-driver installed (or DADI_CUA_BIN) and a visible window.

Terms to hide everywhere (your name, RUT, e-mail, phone, address), one per line:
  ~/.dadi/redact.txt (default), --redact-file, or DADI_REDACT="a;b;c"`;

function parseArgs(argv: string[]) {
  const pos: string[] = []; const o: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) { o[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const k = a.slice(2);
    if (['no-screenshots', 'headless', 'delete-input', 'help', 'no-control'].includes(k)) o[k] = true;
    else o[k] = argv[++i] ?? '';
  }
  return { pos, o };
}

function readTerms(file?: string): string[] {
  const terms: string[] = [];
  const f = file || path.join(os.homedir(), '.dadi', 'redact.txt');
  if (fs.existsSync(f)) terms.push(...fs.readFileSync(f, 'utf8').split(/\r?\n/));
  else if (file) throw new Error(`redact file not found: ${file}`);
  if (process.env.DADI_REDACT) terms.push(...process.env.DADI_REDACT.split(/[;\n]/));
  return terms.map(t => t.trim()).filter(t => t && !t.startsWith('#'));
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const slug = (s: string) => s.toLowerCase().replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

function safeAnonymize(input: AnonymizeInput): AnonymizeResult {
  try { return anonymize(input); }
  catch (e) {
    console.error(`anonymizer failed (${String(e).split('\n')[0]}); retrying without bodies`);
    const har: Har = JSON.parse(JSON.stringify(input.har));
    for (const en of har.log.entries) {
      if (en.request.postData) en.request.postData = { mimeType: en.request.postData.mimeType, text: '', comment: 'dropped: anonymizer error' };
      en.response.content = { size: en.response.content.size, mimeType: en.response.content.mimeType, comment: 'dropped: anonymizer error' };
    }
    return anonymize({ ...input, har, snapshots: input.snapshots.map(s => ({ ...s, html: undefined })) });
  }
}

function summary(dir: string, res: AnonymizeResult) {
  const r = res.report;
  console.log(`\nWrote ${dir}`);
  console.log(`  ${r.counts.entries} requests, ${r.counts.actions} actions, ${r.counts.snapshots} steps`);
  console.log(`  replaced: ${r.categories.map(c => `${c.category} ${c.distinct}`).join(', ') || 'nothing'}`);
  console.log(`  leak check: ${r.leakCheck.passed ? 'passed' : `${r.leakCheck.findings.length} findings (quarantined, see redaction_report.md)`}`);
  console.log(`  review: ${path.join(dir, 'redaction_report.md')} and the screenshots in ${path.join(dir, 'steps')}`);
}

async function capture(url: string, o: Record<string, string | boolean>) {
  const portal = (o.portal as string) || slug(new URL(url).hostname);
  const dir = path.resolve((o.out as string) || path.join(ROOT, 'out', `${slug(portal)}-${stamp()}`));
  const task = o['task-file'] ? fs.readFileSync(o['task-file'] as string, 'utf8') : (o.task as string | undefined);
  const terms = readTerms(o['redact-file'] as string | undefined);
  console.log(`DADI capture: ${url}`);
  console.log(`  Raw traffic stays in memory only; on finish, only the anonymized copy is written to ${dir}`);
  console.log(`  ${terms.length} extra terms to hide${terms.length ? '' : ' (add your name, RUT, e-mail... to ~/.dadi/redact.txt)'}`);
  console.log('  Log in yourself. Use the DADI bar (bottom left): Next pass, Error pass, Mark step, Finish. Or close the window, or Ctrl+C.');
  const started = new Date().toISOString();
  const driver = (o.driver as string) || 'playwright';
  if (!['playwright', 'cua'].includes(driver)) throw new Error(`unknown --driver ${driver} (playwright or cua)`);
  if (driver === 'cua' && o['no-control']) throw new Error('--driver cua drives through the control channel: drop --no-control');
  let cua: Cua | undefined, stopDaemon = async () => {};
  if (driver === 'cua') {
    if (o.headless) console.log('  warning: Cua Driver acts on visible windows; --headless will not work with it');
    cua = new Cua(o['cua-bin'] as string | undefined);
    stopDaemon = await cua.ensureDaemon(m => console.log(`  ${m}`));
    console.log(`  Agent driver: Cua Driver (${cua.bin}), session ${cua.session}`);
  }
  const h = await startCapture({ url, headless: !!o.headless, channel: o.channel as string | undefined, screenshots: !o['no-screenshots'], log: m => console.log(`  ${m}`) });
  const stopControl = o['no-control'] ? () => {} : startControl(path.resolve((o.control as string) || path.join(ROOT, 'out', '.control')), { ...h, terms, log: m => console.log(`  ${m}`), cua });
  let sigints = 0;
  const onSignal = (sig: string) => { if (++sigints > 1) { console.error('\nAborted: nothing written.'); process.exit(130); } console.log(`\nFinishing (${sig})...`); h.finish(sig === 'SIGINT' ? 'ctrl+c' : sig.toLowerCase()); };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGHUP', () => onSignal('SIGHUP'));
  const reason = await h.finished;
  console.log(`Finishing (${reason}): anonymizing...`);
  stopControl();
  const raw = await h.stop();
  await stopDaemon().catch(() => {});
  const res = safeAnonymize({ har: raw.har, actions: raw.actions, snapshots: raw.snapshots, terms, task });
  await writeCapture(dir, res, { url: res.actions[0]?.page || url, portal, passes: raw.passes, finishedBy: raw.finishedBy, started, ended: new Date().toISOString() });
  summary(dir, res);
  audit(dir);
}

async function anonymizeFile(file: string, o: Record<string, string | boolean>) {
  const har: Har = JSON.parse(fs.readFileSync(file, 'utf8'));
  const dir = path.resolve((o.out as string) || path.join(ROOT, 'out', `${slug(path.basename(file, '.har'))}-${stamp()}`));
  const res = safeAnonymize({ har, actions: [], snapshots: [], terms: readTerms(o['redact-file'] as string | undefined) });
  await writeCapture(dir, res, { url: har.log.entries[0]?.request.url ? res.har.log.entries[0]?.request.url : '', portal: path.basename(file), passes: ['imported'], finishedBy: 'anonymize', started: '', ended: new Date().toISOString() });
  if (o['delete-input']) { fs.rmSync(file); console.log(`deleted ${file}`); }
  summary(dir, res);
  audit(dir);
}

function audit(dir: string): boolean {
  const { findings, stats } = auditDir(path.resolve(dir));
  console.log(`audit ${dir}: ${stats.entries} requests, ${stats.cookies} cookie values (${stats.placeholders} placeholders), ${stats.files} text files`);
  for (const f of findings.slice(0, 50)) console.log(`  FINDING ${f.file} ${f.where}: ${f.kind} [${f.sample}]`);
  console.log(findings.length ? `audit: ${findings.length} findings` : 'audit: clean');
  if (findings.length) process.exitCode = 2;
  return findings.length === 0;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, o } = parseArgs(rest);
  if (o.help || !cmd) { console.log(USAGE); return; }
  if (cmd === 'capture' && pos[0]) return capture(pos[0], o);
  if (cmd === 'anonymize' && pos[0]) return anonymizeFile(pos[0], o);
  if (cmd === 'audit' && pos[0]) return audit(pos[0]);
  console.log(USAGE); process.exitCode = 1;
}

main().catch(e => { console.error(String(e?.stack || e)); process.exit(1); });
