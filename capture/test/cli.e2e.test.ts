// The real CLI, as a person runs it: start, drive (agent control), change passes, finish; and the Ctrl+C path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { portal, SECRET_PASS, RUT } from './portal.ts';
import { auditDir } from '../src/audit.ts';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.ts');

async function withPortal<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const srv = portal(); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`); } finally { srv.close(); }
}
function run(args: string[]): { child: ChildProcess; out: () => string; exit: Promise<number | null> } {
  let out = '';
  const child = spawn(process.execPath, ['--no-warnings', CLI, ...args], { env: process.env });
  child.stdout!.on('data', d => { out += d; }); child.stderr!.on('data', d => { out += d; });
  return { child, out: () => out, exit: new Promise(r => child.on('exit', code => r(code))) };
}
function control(dir: string) {
  let id = 0;
  return async (c: Record<string, unknown>) => {
    fs.writeFileSync(path.join(dir, 'cmd.json'), JSON.stringify({ id: ++id, ...c }));
    for (let i = 0; i < 200; i++) {
      await new Promise(r => setTimeout(r, 150));
      try { const r = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')); if (r.id === id) return r; } catch { /* not yet */ }
    }
    throw new Error(`no result for ${JSON.stringify(c)}`);
  };
}
async function waitFile(f: string, ms = 30000) {
  for (let t = 0; t < ms; t += 200) { if (fs.existsSync(f)) return; await new Promise(r => setTimeout(r, 200)); }
  throw new Error(`timeout waiting for ${f}`);
}

test('CLI happy path: login, two passes, error pass, finish from the agent; output passes the audit', { timeout: 120_000 }, () => withPortal(async base => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dadi-cli-')), out = path.join(tmp, 'out'), ctl = path.join(tmp, 'ctl');
  const p = run(['capture', `${base}/login`, '--headless', '--portal', 'local', '--out', out, '--control', ctl, '--task', 'Fill the fee receipt up to the preview.']);
  await waitFile(path.join(ctl, 'cmd.json'));
  const send = control(ctl);
  let r = await send({ op: 'view' });
  assert.equal(r.ok, true, p.out());
  const view = () => fs.readFileSync(path.join(ctl, 'view.txt'), 'utf8');
  const ref = (re: RegExp) => re.exec(view())![1];
  // The login is the person's: here the agent may only fill the RUT; the password field is refused.
  r = await send({ op: 'fill', ref: ref(/\[(\d+\.\d+)\] input:password/), value: SECRET_PASS });
  assert.match(String(r.error), /refused/);
  await send({ op: 'fill', ref: ref(/\[(\d+\.\d+)\][^\n]*label="RUT"/), value: RUT });
  await send({ op: 'click', text: 'Ingresar' });
  for (const [kind, rut, monto] of [['next', '76.543.210-3', '150000'], ['next', '11.222.333-9', '320000'], ['error', '12.345.678-9', '']]) {
    assert.equal((await send({ op: 'pass', kind })).ok, true);
    await send({ op: 'goto', url: `${base}/home` });
    await send({ op: 'fill', ref: ref(/\[(\d+\.\d+)\][^\n]*label="RUT receptor"/), value: rut });
    await send({ op: 'fill', ref: ref(/\[(\d+\.\d+)\][^\n]*label="Monto bruto"/), value: monto });
    r = await send({ op: 'click', text: 'Vista previa', shot: true });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  r = await send({ op: 'finish' });
  assert.equal(await p.exit, 0, p.out());
  assert.match(p.out(), /audit: clean/, p.out());
  for (const f of ['network.har', 'actions.jsonl', 'task.md', 'redaction_report.md', 'redaction_report.json', 'steps/index.jsonl']) assert.ok(fs.existsSync(path.join(out, f)), f);
  const { findings } = auditDir(out);
  assert.deepEqual(findings, []);
  const har = JSON.parse(fs.readFileSync(path.join(out, 'network.har'), 'utf8'));
  assert.deepEqual([...new Set(har.log.entries.map((e: { _dadiPass: string }) => e._dadiPass))], ['setup', 'pass1', 'pass2', 'error1']);
  const all = fs.readdirSync(out, { recursive: true }).map(String).filter(f => !f.endsWith('.png') && fs.statSync(path.join(out, f)).isFile()).map(f => fs.readFileSync(path.join(out, f), 'utf8')).join('\n');
  for (const s of [SECRET_PASS, RUT, '76.543.210-3', 's3ss10n1d4bc9f8e7d6c5b4a', '4u7h70k3n9z8y7x6w5v4u3t2', 'Pedro']) assert.ok(!all.includes(s), `leaked ${s}`);
  fs.rmSync(tmp, { recursive: true, force: true });
}));

test('CLI: Ctrl+C finishes and writes the anonymized capture; a second Ctrl+C would abort', { timeout: 90_000 }, () => withPortal(async base => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dadi-cli-')), out = path.join(tmp, 'out'), ctl = path.join(tmp, 'ctl');
  const p = run(['capture', `${base}/login`, '--headless', '--out', out, '--control', ctl]);
  await waitFile(path.join(ctl, 'cmd.json'));
  const send = control(ctl);
  await send({ op: 'view' });
  p.child.kill('SIGINT');
  assert.equal(await p.exit, 0, p.out());
  assert.ok(fs.existsSync(path.join(out, 'network.har')) && fs.existsSync(path.join(out, 'redaction_report.md')), p.out());
  assert.match(p.out(), /finished by|Finishing/);
  assert.deepEqual(auditDir(out).findings, []);
  fs.rmSync(tmp, { recursive: true, force: true });
}));

test('CLI: dadi anonymize on an exported HAR, then audit', { timeout: 60_000 }, async () => {
  const { sampleHar } = await import('./fixture.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dadi-cli-')), file = path.join(tmp, 'export.har'), out = path.join(tmp, 'out');
  fs.writeFileSync(file, JSON.stringify(sampleHar()));
  const p = run(['anonymize', file, '--out', out, '--delete-input']);
  assert.equal(await p.exit, 0, p.out());
  assert.ok(!fs.existsSync(file), 'raw input deleted');
  assert.match(p.out(), /audit: clean/, p.out());
  fs.rmSync(tmp, { recursive: true, force: true });
});
