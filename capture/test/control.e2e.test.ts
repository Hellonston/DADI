// The agent drives the recorded browser through cmd.json and only ever reads anonymized views.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { startCapture } from '../src/recorder.ts';
import { startControl } from '../src/control.ts';
import { portal, SECRET_PASS, NAME, RUT } from './portal.ts';

test('agent control: anonymized views, refs, fill, blocked final button, passes, finish', { timeout: 90_000 }, async () => {
  const srv = portal(); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const h = await startCapture({ url: `${base}/login`, headless: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dadi-control-'));
  const stop = startControl(dir, { ...h, terms: [], log: () => {} });
  let id = 0;
  const send = async (c: Record<string, unknown>) => {
    fs.writeFileSync(path.join(dir, 'cmd.json'), JSON.stringify({ id: ++id, ...c }));
    for (let i = 0; i < 100; i++) {
      await new Promise(r => setTimeout(r, 150));
      try { const r = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')); if (r.id === id) return { r, view: fs.readFileSync(path.join(dir, 'view.txt'), 'utf8') }; } catch { /* not yet */ }
    }
    throw new Error('no result');
  };
  // The person logs in (simulated here with Playwright directly, as the person would type).
  await h.page.fill('#rut', RUT); await h.page.fill('input[name=clave]', SECRET_PASS);
  await Promise.all([h.page.waitForURL(/\/home/), h.page.click('button')]);

  let { r, view } = await send({ op: 'view', shot: true });
  assert.equal(r.ok, true);
  assert.ok(!view.includes('Pedro') && !view.includes('Pascal') && !view.includes('2.345.678'), view);
  assert.match(view, /Bienvenido Name\d Name\d Name\d/);
  assert.ok(fs.statSync(path.join(dir, 'view.png')).size > 0);
  const ref = (label: string) => new RegExp(`\\[(\\d+\\.\\d+)\\][^\\n]*label="${label}"`).exec(view)![1];
  assert.equal((await send({ op: 'pass', kind: 'next' })).r.pass, 'pass1');
  ({ view } = await send({ op: 'view' }));
  await send({ op: 'fill', ref: ref('RUT receptor'), value: '76.543.210-3' });
  await send({ op: 'fill', ref: ref('Monto bruto'), value: '150000' });
  ({ r, view } = await send({ op: 'fill', ref: ref('Descripción'), value: 'Asesoría' }));
  assert.match(view, /label="RUT receptor"[^\n]*value="\d{2}\.\d{3}\.\d{3}-[\dK]"/);
  assert.ok(!view.includes('76.543.210-3'), 'typed RUT shown anonymized');
  const emit = /\[(\d+\.\d+)\] button:submit "Emitir"[^\n]*FINAL\?/.exec(view);
  assert.ok(emit, 'final button flagged in the view');
  ({ r } = await send({ op: 'click', ref: emit![1] }));
  assert.equal(r.blocked, true, 'final button refused without force');
  ({ r, view } = await send({ op: 'click', text: 'Vista previa' }));
  assert.equal(r.ok, true);
  assert.match(view, /Vista previa/);
  assert.ok(!view.includes(NAME.split(' ')[0]));
  ({ r } = await send({ op: 'fill', ref: '0.1', value: 'x' }));
  await send({ op: 'finish' });
  assert.equal(await h.finished, 'agent');
  stop();
  const raw = await h.stop(); srv.close();
  assert.deepEqual(raw.passes, ['setup', 'pass1']);
  assert.ok(raw.har.log.entries.some(e => e.request.url.endsWith('/preview')));
  assert.ok(!raw.har.log.entries.some(e => e.request.url.endsWith('/emit')));
  for (const f of fs.readdirSync(dir)) { const t = fs.readFileSync(path.join(dir, f)).toString('latin1'); for (const s of [SECRET_PASS, 'Pedro', RUT]) assert.ok(!t.includes(s), `${f} leaked ${s}`); }
  fs.rmSync(dir, { recursive: true, force: true });
});
