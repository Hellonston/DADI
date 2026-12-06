// End to end: a local legacy-style portal, a real (headless) Chromium driven like a person would, and the files on disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { startCapture } from '../src/recorder.ts';
import { anonymize } from '../src/anonymize.ts';
import { writeCapture } from '../src/output.ts';

import { portal, SECRET_PASS, NAME, RUT } from './portal.ts';

test('capture a session, two passes and an error pass, and write only anonymized files', { timeout: 90_000 }, async () => {
  const srv = portal(); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const h = await startCapture({ url: `${base}/login`, headless: true });
  const p = h.page;
  assert.equal(await p.locator('dadi-toolbar').count(), 1, 'the DADI toolbar is mounted');
  await p.fill('#rut', RUT); await p.fill('input[name=clave]', SECRET_PASS);
  await Promise.all([p.waitForURL(/\/home/), p.click('button')]);
  const boleta = async (rut: string, monto: string, glosa: string) => {
    await p.goto(`${base}/home`); await p.fill('#r', rut); await p.fill('#m', monto); await p.fill('#g', glosa);
    await Promise.all([p.waitForURL(/\/preview/), p.click('#prev')]); await p.waitForTimeout(1500);
  };
  h.setPass('next-pass'); await boleta('76.543.210-3', '150000', 'Asesoría para Pedro');
  h.setPass('next-pass'); await boleta('11.222.333-9', '320000', 'Taller de datos');
  h.setPass('error-pass'); await boleta('12.345.678-9', '', 'Sin monto');
  // The final button asks for confirmation: dadi capture always dismisses it, so nothing is emitted.
  await p.goto(`${base}/home`); await p.click('#emit'); await p.waitForTimeout(800);
  h.finish('test');
  const raw = await h.stop();
  srv.close();

  assert.deepEqual(raw.passes, ['setup', 'pass1', 'pass2', 'error1']);
  assert.ok(!raw.har.log.entries.some(e => e.request.url.endsWith('/emit')), 'the confirm was dismissed: nothing emitted');
  assert.ok(raw.actions.some(a => a.kind === 'dialog' && a.dialog === 'confirm'));
  assert.ok(raw.snapshots.length >= 6, `snapshots: ${raw.snapshots.length}`);
  assert.ok(raw.snapshots.every(s => s.png || s.html));

  const res = anonymize({ har: raw.har, actions: raw.actions, snapshots: raw.snapshots, terms: [], task: 'Fill the fee receipt up to the preview.' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dadi-capture-'));
  const files = await writeCapture(dir, res, { url: base, portal: 'test', passes: raw.passes, finishedBy: raw.finishedBy, started: '', ended: '' });
  assert.ok(files.includes('network.har') && files.includes('actions.jsonl') && files.includes('task.md') && files.includes('redaction_report.md'));
  assert.ok(files.some(f => f.endsWith('.png')) && files.some(f => /steps\/\d+\.html$/.test(f)));
  assert.equal(res.report.leakCheck.passed, true, JSON.stringify(res.report.leakCheck.findings));

  const everything = files.filter(f => !f.endsWith('.png')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  for (const s of [SECRET_PASS, encodeURIComponent(SECRET_PASS), 's3ss10n1d4bc9f8e7d6c5b4a', '4u7h70k3n9z8y7x6w5v4u3t2', 'TkT0a9b8c7d6e5f4g3h2',
    RUT, '76.543.210-3', '11.222.333-9', 'Pedro', 'Pascal', 'Soto', '2.345.678', '150.000', 'Taller de datos', 'Asesoría para'])
    assert.ok(!everything.includes(s), `leaked into the files: ${s} :: ${everything.slice(Math.max(0, everything.indexOf(s) - 200), everything.indexOf(s) + 100)}`);
  const har = JSON.parse(fs.readFileSync(path.join(dir, 'network.har'), 'utf8'));
  const passes = new Set(har.log.entries.map((e: { _dadiPass: string }) => e._dadiPass));
  for (const ps of ['setup', 'pass1', 'pass2', 'error1']) assert.ok(passes.has(ps), `requests tagged ${ps}`);
  const previews = har.log.entries.filter((e: { request: { url: string } }) => e.request.url.endsWith('/preview'));
  assert.equal(previews.length, 3);
  assert.notEqual(previews[0].request.postData.text, previews[1].request.postData.text, 'two passes with different data stay different');
  const redacted = res.snapshots.filter(s => s.redactRects.length > 0);
  assert.ok(redacted.length >= 3, 'screenshots with personal data got black boxes');
  const pngs = files.filter(f => f.endsWith('.png'));
  assert.ok(pngs.every(f => fs.readFileSync(path.join(dir, f)).subarray(1, 4).toString() === 'PNG'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('finishing: closing every window, the toolbar Finish button, popups get recorded', { timeout: 60_000 }, async () => {
  const srv = portal(); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  // 1) Close every window.
  let h = await startCapture({ url: `${base}/login`, headless: true });
  const popup = await h.context.newPage(); await popup.goto(`${base}/home`);
  assert.equal(h.currentPage(), popup, 'the newest window becomes the current one');
  await popup.close(); assert.equal(h.currentPage(), h.page);
  await h.page.close();
  assert.equal(await h.finished, 'all windows closed');
  let raw = await h.stop();
  assert.ok(raw.har.log.entries.some(e => e.request.url.endsWith('/home')), 'the popup traffic is in the HAR');
  assert.equal(raw.har.log.pages.length, 2);
  // 2) The toolbar's Finish (same binding the button calls).
  h = await startCapture({ url: `${base}/login`, headless: true });
  assert.equal(await h.page.evaluate(() => (window as unknown as { __dadiControl: (c: string) => Promise<string> }).__dadiControl('next-pass')), 'pass1');
  await h.page.evaluate(() => (window as unknown as { __dadiControl: (c: string) => Promise<string> }).__dadiControl('finish'));
  assert.equal(await h.finished, 'toolbar');
  raw = await h.stop();
  assert.deepEqual(raw.passes, ['setup', 'pass1']);
  srv.close();
});
