// The final-action guard in a real page: the button around a nested text, image buttons and links, HTML confirmation modals,
// action URLs, Enter, Space, checkboxes and the default-deny for form submits; and the screenshot boxes cover iframe text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { startCapture, collectBoxes } from '../src/recorder.ts';
import { startControl } from '../src/control.ts';

const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=';
const page = `<html><body>
<form method="post" action="/emit"><label for="f">Folio</label><input id="f" name="folio"><input type="image" alt="Emitir boleta" src="${GIF}" width="40" height="20"></form>
<form method="post" action="/search"><label for="q">Buscar</label><input id="q" name="q"><button>Buscar</button></form>
<form method="post" action="/add"><button id="add">Agregar ítem</button></form>
<form method="post" action="/x"><button id="nested"><b>Emitir</b> <span>boleta</span></button></form>
<a href="/emit?via=link"><img alt="Firmar documento" src="${GIF}" width="40" height="20"></a>
<a href="/tramite?accion=anular&amp;id=5">Ver trámite</a>
<label><input type="checkbox" id="c" name="ok"> Confirmar envío</label>
<button id="send" type="button" onclick="location.href='/emit?via=button'">Enviar</button>
<button id="open" type="button" onclick="document.getElementById('m').style.display='block'">Opciones</button>
<div id="m" class="modal-content" style="display:none"><p>¿Está seguro que desea emitir la boleta?</p><button type="button" onclick="location.href='/emit?via=modal'">Sí</button></div>
<iframe srcdoc="<p>RUT 9.876.543-3</p>" width="300" height="80"></iframe>
</body></html>`;

test('final-action guard in the page: nested text, images, modals, action URLs, keys, checkboxes, default-deny submits', { timeout: 90_000 }, async () => {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/' ? page : '<p>done</p>');
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const h = await startCapture({ url: `${base}/`, headless: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dadi-guard-'));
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
  try {
    await h.page.waitForLoadState('load');
    let { view } = await send({ op: 'view' });
    const refOf = (re: RegExp) => { const m = new RegExp(`\\[(\\d+\\.\\d+)\\][^\\n]*${re.source}`).exec(view); assert.ok(m, `${re} not in view:\n${view}`); return m![1]; };
    const blocked = async (c: Record<string, unknown>, what: string) => { const { r } = await send(c); assert.equal(r.blocked, true, `${what}: ${JSON.stringify(r)}`); };

    await blocked({ op: 'click', text: 'boleta' }, 'text nested inside a final button');
    await blocked({ op: 'click', ref: refOf(/Emitir boleta/) }, 'image button');
    await blocked({ op: 'click', ref: refOf(/Firmar documento/) }, 'image link');
    await blocked({ op: 'click', text: 'Ver trámite' }, 'link to a GET action');
    await blocked({ op: 'goto', url: `${base}/tramite?accion=anular&id=5` }, 'goto a GET action');
    await blocked({ op: 'check', ref: refOf(/label="Confirmar envío"/) }, 'checkbox');
    await blocked({ op: 'click', ref: refOf(/"Agregar ítem"/) }, 'submit that is not a search, preview or next step');
    await send({ op: 'fill', ref: refOf(/label="Folio"/), value: '123' });
    await blocked({ op: 'press', key: 'Enter' }, 'Enter in a final form');
    await h.page.focus('#send');
    await blocked({ op: 'press', key: 'Space' }, 'Space on a final button');

    // A harmless button opens an HTML modal; its "Sí" confirms an emission and is blocked.
    ({ view } = await send({ op: 'click', text: 'Opciones' }));
    await blocked({ op: 'click', ref: refOf(/button "Sí"/) }, 'Sí in a confirmation modal');

    // A search goes through: Enter in a form whose button is "Buscar".
    await send({ op: 'fill', ref: refOf(/label="Buscar"/), value: 'sillas' });
    const ok = (await send({ op: 'press', key: 'Enter' })).r;
    assert.equal(ok.blocked, undefined, JSON.stringify(ok));
    await h.page.waitForURL(/\/search/);
    for (const bad of ['/emit', '/x', '/add', '/tramite']) assert.ok(!hits.some(x => x.includes(bad)), `${bad} reached: ${hits.join(', ')}`);

    await h.page.goto(`${base}/`); await h.page.waitForLoadState('load');
    const boxes = await collectBoxes(h.page);
    const rut = boxes!.texts.find(t => t.t.includes('9.876.543-3'));
    assert.ok(rut, 'iframe text collected');
    const frame = await h.page.locator('iframe').boundingBox();
    assert.ok(rut!.r[0].y >= frame!.y - 1, 'iframe boxes are in page coordinates');
  } finally {
    await send({ op: 'finish' }).catch(() => {});
    stop(); await h.stop().catch(() => {}); srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
