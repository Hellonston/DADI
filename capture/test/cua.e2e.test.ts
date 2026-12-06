// The same agent control channel, with Cua Driver as the hands: reading and acting go through the (fake) accessibility
// driver, Playwright keeps recording, and the agent still only reads anonymized views.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { startCapture } from '../src/recorder.ts';
import { startControl } from '../src/control.ts';
import { Cua } from '../src/cua.ts';
import { portal, SECRET_PASS, NAME, RUT } from './portal.ts';

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-cua-driver.mjs');

test('cua driver: anonymized AX views, typing and clicks through the driver, guards, recorded network', { timeout: 120_000 }, async () => {
  const srv = portal(); await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const port = 9400 + Math.floor(Math.random() * 400);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dadi-cua-'));
  process.env.FAKE_CUA_LOG = path.join(tmp, 'calls.jsonl'); process.env.FAKE_CUA_CDP = String(port);
  const cua = new Cua(FAKE, 'test');
  const stopDaemon = await cua.ensureDaemon();
  const h = await startCapture({ url: `${base}/login`, headless: true, args: [`--remote-debugging-port=${port}`] });
  const dir = path.join(tmp, 'control');
  const stop = startControl(dir, { ...h, terms: [], log: () => {}, cua });
  let id = 0;
  const send = async (c: Record<string, unknown>) => {
    fs.writeFileSync(path.join(dir, 'cmd.json'), JSON.stringify({ id: ++id, ...c }));
    for (let i = 0; i < 150; i++) {
      await new Promise(r => setTimeout(r, 150));
      try { const r = JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')); if (r.id === id) return { r, view: fs.readFileSync(path.join(dir, 'view.txt'), 'utf8') }; } catch { /* not yet */ }
    }
    throw new Error('no result');
  };
  const ref = (view: string, re: string) => { const m = new RegExp(`\\[(\\d+)\\] ${re}`).exec(view); assert.ok(m, `${re} not in view:\n${view}`); return m![1]; };

  // The login page: the password field is recognised and refused.
  let { r, view } = await send({ op: 'view' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(view, /driver: cua/);
  assert.ok(!view.includes('Barra de direcciones'), 'browser UI left out');
  ({ r } = await send({ op: 'fill', ref: ref(view, 'TextField password'), value: 'x' }));
  assert.match(String(r.error), /password fields are for the person only/);
  ({ r } = await send({ op: 'select', ref: ref(view, 'TextField password'), value: 'x' }));
  assert.match(String(r.error), /password fields are for the person only/, 'select cannot write a password either');
  ({ r } = await send({ op: 'click' }));
  assert.match(String(r.error), /give "ref" or a non-empty "text"/);
  // The person logs in (simulated, as the person would type).
  await h.page.fill('#rut', RUT); await h.page.fill('input[name=clave]', SECRET_PASS);
  await Promise.all([h.page.waitForURL(/\/home/), h.page.click('button')]);

  ({ r, view } = await send({ op: 'view', shot: true }));
  assert.ok(!view.includes('Pedro') && !view.includes('Pascal') && !view.includes('2.345.678'), view);
  assert.match(view, /Heading "Bienvenido Name\d Name\d Name\d"/);
  // Public page text stays as it is: a link about passwords, a status sentence, a description that mentions an address word.
  assert.match(view, /Link "¿Olvidaste tu contraseña\?"/);
  assert.match(view, /StaticText "Publicada y disponible para ofertar"\n/, 'static text is never flagged as a final action');
  assert.match(view, /StaticText "Departamento de Salud, dirección comunal: compra de computadores"/);
  assert.ok(!/DADIPASSWORD|Address\d/.test(view), view);
  assert.ok(view.endsWith('\n'));
  assert.ok(fs.statSync(path.join(dir, 'view.png')).size > 0);
  assert.equal((await send({ op: 'pass', kind: 'next' })).r.pass, 'pass1');
  ({ view } = await send({ op: 'view' }));
  await send({ op: 'fill', ref: ref(view, 'TextField "RUT receptor"'), value: '76.543.210-3' });
  ({ view } = await send({ op: 'view' }));
  await send({ op: 'fill', ref: ref(view, 'TextField "Monto bruto"'), value: '150000' });
  ({ view } = await send({ op: 'view' }));
  ({ r, view } = await send({ op: 'fill', ref: ref(view, 'TextField "Descripción"'), value: 'Asesoría' }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(view, /TextField "RUT receptor" = "\d{2}\.\d{3}\.\d{3}-[\dK]"/);
  assert.ok(!view.includes('76.543.210-3'), 'typed RUT shown anonymized');
  const emit = ref(view, 'Button "Emitir" FINAL\\?');
  ({ r } = await send({ op: 'click', ref: emit }));
  assert.equal(r.blocked, true, 'final button refused without force');
  ({ r } = await send({ op: 'fill', ref: ref(view, 'TextField "Descripción"'), value: 'Asesoría\n' }));
  assert.match(String(r.error), /line break/, 'a newline would be typed as Return');
  ({ r } = await send({ op: 'click', text: 'Emit' }));
  assert.equal(r.blocked, true, 'text search reaches the same guard');
  ({ r, view } = await send({ op: 'click', ref: ref(view, 'Button "Vista previa"') }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(view, /Heading "Vista previa"/);
  assert.ok(!view.includes('Pedro') && !view.includes('9.876.543-3'), view);
  ({ r } = await send({ op: 'click', ref: '9999' }));
  assert.match(String(r.error), /unknown ref/);
  await send({ op: 'finish' });
  assert.equal(await h.finished, 'agent');
  stop();
  const raw = await h.stop(); srv.close();
  await stopDaemon();
  assert.deepEqual(raw.passes, ['setup', 'pass1']);
  const prev = raw.har.log.entries.find(e => e.request.url.endsWith('/preview'));
  assert.ok(prev, 'preview POST recorded');
  assert.match(prev!.request.postData!.text!, /montoBruto=150000/);
  assert.ok(!raw.har.log.entries.some(e => e.request.url.endsWith('/emit')));
  const calls = fs.readFileSync(process.env.FAKE_CUA_LOG!, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(calls.some(c => c.tool === 'type_text') && calls.some(c => c.tool === 'click'));
  assert.ok(calls.every(c => c.args.session === 'test'), 'one session for every call (tokens live in the session)');
  assert.ok(!calls.some(c => c.tool === 'type_text' && c.args.text === SECRET_PASS));
  for (const f of fs.readdirSync(dir)) { const t = fs.readFileSync(path.join(dir, f)).toString('latin1'); for (const s of [SECRET_PASS, 'Pedro', RUT]) assert.ok(!t.includes(s), `${f} leaked ${s}`); }
  fs.rmSync(tmp, { recursive: true, force: true });
});
