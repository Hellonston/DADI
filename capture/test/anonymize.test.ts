import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anonymize, parseDelta } from '../src/anonymize.ts';
import { rutDv, deaccent } from '../src/rules.ts';
import { sampleHar, sampleActions, sampleSnapshots, S, JWT, entry } from './fixture.ts';

const run = () => anonymize({ har: sampleHar(), actions: sampleActions(), snapshots: sampleSnapshots(), terms: [], task: `Log in with RUT ${S.rut} and search "${S.search}".` });
const res = run();
const all = JSON.stringify({ har: res.har, actions: res.actions, snaps: res.snapshots.map(s => ({ ...s, png: undefined })), task: res.task, report: res.report });
const E = res.har.log.entries;
const hdr = (i: number, side: 'request' | 'response', name: string) => E[i][side].headers.find(x => x.name.toLowerCase() === name)?.value || '';

test('no original sensitive value survives anywhere, in any encoding', () => {
  const originals = [
    S.rut, S.rutBody + S.rutDv, `${S.rutBody}-${S.rutDv}`, S.receptorRut, S.orgRut,
    S.email, encodeURIComponent(S.email), S.phone, S.phoneCompact, S.address,
    S.password, encodeURIComponent(S.password), S.session, S.authCookie, S.csrf, S.ticket, JWT,
    S.viewstate1, encodeURIComponent(S.viewstate1), S.eventvalidation1, S.viewstate2, encodeURIComponent(S.viewstate2), S.viewstate3,
    S.glosa, S.receptorName, S.amountShown, '1.234.567', '150.000',
  ];
  for (const o of originals) assert.ok(!all.includes(o), `leaked: ${o.slice(0, 30)}`);
  for (const name of [S.given, S.surname1, S.surname2, deaccent(S.surname1)]) {
    assert.ok(!new RegExp(`(?<![\\p{L}])${name}(?![\\p{L}])`, 'iu').test(all), `name leaked: ${name}`);
  }
  assert.ok(!/k3j4h5g6/.test(all) && !/MiClave/i.test(all));
  assert.equal(res.report.leakCheck.passed, true, JSON.stringify(res.report.leakCheck.findings));
});

test('the same session cookie gets the same placeholder in Set-Cookie and in every Cookie header', () => {
  const set = /ASP\.NET_SessionId=([^;]+)/.exec(hdr(0, 'response', 'set-cookie'))![1];
  assert.match(set, /^DADISESSION\d+$/);
  for (const i of [1, 2, 4, 5, 6]) assert.ok(hdr(i, 'request', 'cookie').includes(`ASP.NET_SessionId=${set}`), `entry ${i}`);
  const auth = /\.ASPXAUTH=([^;]+)/.exec(hdr(1, 'response', 'set-cookie'))![1];
  assert.ok(hdr(2, 'request', 'cookie').includes(`.ASPXAUTH=${auth}`));
  assert.ok(hdr(1, 'request', 'cookie').includes('lang=es'), 'trivial cookies are kept');
  assert.equal(E[2].request.cookies.find(c => c.name === 'ASP.NET_SessionId')?.value, set);
});

test('ViewState and EventValidation: stable placeholders that keep their length and link response to the next POST', () => {
  const vsOut = /name="__VIEWSTATE" id="__VIEWSTATE" value="([^"]+)"/.exec(E[0].response.content.text!)![1];
  assert.equal(vsOut.length, S.viewstate1.length);
  assert.match(vsOut, /^DADIVIEWSTATE\d+x+$/);
  const posted = new URLSearchParams(E[1].request.postData!.text!).get('__VIEWSTATE');
  assert.equal(posted, vsOut);
  const ev = /name="__EVENTVALIDATION" id="__EVENTVALIDATION" value="([^"]+)"/.exec(E[0].response.content.text!)![1];
  assert.equal(new URLSearchParams(E[1].request.postData!.text!).get('__EVENTVALIDATION'), ev);
  assert.ok(E[0].response.content.text!.includes('value="C2EE9ABB"'), 'the ViewState generator is not secret');
  assert.equal(E[1].request.postData!.params, undefined);
});

test('CSRF from the meta tag matches the header and the form field; the redirect ticket matches the next URL', () => {
  const meta = /<meta name="csrf-token" content="([^"]+)"/.exec(E[0].response.content.text!)![1];
  assert.equal(hdr(1, 'request', 'x-csrf-token'), meta);
  assert.equal(new URLSearchParams(E[1].request.postData!.text!).get('csrf_token'), meta);
  const loc = hdr(1, 'response', 'location');
  const ticket = /ticket=([^&]+)/.exec(loc)![1];
  assert.match(ticket, /^DADI(TOKEN)\d+$/);
  assert.equal(E[2].request.url, `https://portal.example.cl/inicio.aspx?ticket=${ticket}`);
  assert.equal(E[2].request.queryString[0].value, ticket);
});

test('RUTs become valid fakes in the same format, consistently across forms, links and JSON', () => {
  const form = new URLSearchParams(E[1].request.postData!.text!).get('txtRut')!;
  assert.match(form, /^\d{1,2}\.\d{3}\.\d{3}-[\dK]$/);
  const body = form.replace(/\./g, '').split('-')[0];
  assert.equal(rutDv(body), form.slice(-1));
  assert.ok(E[2].response.content.text!.includes(`rut=${body}&amp;dv=${rutDv(body)}`), 'rut + dv link pair');
  const prof = JSON.parse(E[3].response.content.text!);
  assert.equal(prof.usuario.rut, Number(body));
  assert.equal(prof.usuario.dv, rutDv(body));
  assert.equal(res.actions[1].value, form);
  assert.notEqual(form, S.rut);
});

test('names, e-mails, phones, addresses and amounts are replaced; public data survives', () => {
  const home = E[2].response.content.text!;
  assert.match(home, /Bienvenida NAME\d+ NAME\d+ NAME\d+/);
  assert.match(home, /user\d+@example\.com/);
  assert.match(home, /\+56 9 0000 \d{4}/);
  assert.match(home, /Saldo disponible: \$1\.\d{3}\.\d{3}/);
  for (const c of S.comunas) assert.ok(home.includes(`<option>${c}</option>`), c);
  const prof = JSON.parse(E[3].response.content.text!);
  assert.match(prof.usuario.nombres, /^Name\d+$/);
  assert.match(prof.usuario.direccion, /^Address\d+$/);
  assert.equal(String(prof.boletas[0].montoBruto).length, S.amountTyped.length);
  assert.equal(prof.boletas[0].glosa, 'Asesoría técnica');
  assert.equal(hdr(3, 'request', 'authorization').startsWith('Bearer DADIAUTH'), true);
  const preview = E[6].response.content.text!;
  assert.ok(preview.includes('Emitir boleta') && preview.includes('Vista previa'));
  assert.match(preview, /Total honorarios: \$1\d{2}\.\d{3}/);
});

test('search terms and public tender data are kept', () => {
  assert.ok(E[4].request.postData!.text!.includes(`txtBuscar=${S.search}`));
  assert.equal(res.actions[3].value, S.search);
  const segs = parseDelta(E[4].response.content.text!);
  assert.ok(segs, 'the UpdatePanel delta still parses (lengths recomputed)');
  const panel = segs!.find(s => s.type === 'updatePanel')!.content;
  assert.ok(panel.includes(S.tender) && panel.includes(S.org));
  assert.ok(!panel.includes(S.orgRut));
  assert.match(segs!.find(s => s.id === '__VIEWSTATE')!.content, /^DADIVIEWSTATE\d+x+$/);
});

test('typed values: password never logged, free text and amounts become placeholders', () => {
  assert.equal(res.actions[2].value, '***');
  assert.match(res.actions[5].value!, /^Typed\d+$/);
  assert.equal(res.actions[4].value!.length, S.amountTyped.length);
  assert.ok(!E[6].request.postData!.text!.includes('Desarrollo'));
  assert.match(E[6].response.content.text!, /<p>Typed\d+<\/p>/);
});

test('binary bodies are dropped; the report lists counts and placeholders, never originals', () => {
  assert.equal(E[5].response.content.text, undefined);
  assert.match(E[5].response.content.comment!, /binary body omitted/);
  assert.ok(res.report.droppedBodies.some(d => /binary/.test(d.reason)));
  const cats = Object.fromEntries(res.report.categories.map(c => [c.category, c]));
  for (const c of ['RUT', 'NAME', 'EMAIL', 'PHONE', 'SESSION', 'VIEWSTATE', 'CSRF', 'PASSWORD', 'AMOUNT', 'TOKEN', 'AUTH', 'ADDRESS', 'TYPED']) assert.ok(cats[c], `category ${c} missing`);
  assert.ok(res.report.redactedFields.PASSWORD.includes('txtClave'));
});

test('screenshots: boxes of sensitive text and personal inputs are blacked out, public text and search box are not', () => {
  const s = res.snapshots[0];
  const ys = s.redactRects.map(r => r.y);
  assert.ok(ys.includes(10), 'welcome line with the name');
  assert.ok(ys.includes(70), 'balance with an amount');
  assert.ok(ys.includes(160), 'input with a name');
  assert.ok(ys.includes(190), 'password input');
  assert.ok(!ys.includes(40), 'tender title stays visible');
  assert.ok(!ys.includes(130), 'search box stays visible');
  assert.ok(!s.html!.includes('dadi-toolbar'), 'the DADI toolbar is not part of the page');
  assert.ok(!s.html!.includes(S.given));
});

test('terms from ~/.dadi/redact.txt hide free text the portal shows without a label', () => {
  const har = sampleHar();
  har.log.entries[2].response.content.text += '<footer>Cuenta de Ignacio Valdés Soto</footer>';
  const r = anonymize({ har, actions: [], snapshots: [], terms: ['Ignacio Valdés Soto'] });
  const t = r.har.log.entries[2].response.content.text!;
  assert.ok(!/Ignacio|Vald[eé]s|Soto/.test(t));
  assert.match(t, /Cuenta de Name\d+/, 'the whole listed term becomes one placeholder');
});

test('deterministic: the same capture anonymizes to the same output', () => {
  assert.equal(JSON.stringify(run().har), JSON.stringify(res.har));
});

test('universal: route segments, parameter names and field names are never taken as names; real names still are', () => {
  // Any site: a "name-ish" field that holds a route or module id, a JSON "usuario" that holds a page name,
  // identifiers in CamelCase, and real people's names shown in free text and in name fields.
  const page = `<html><body><h2>Bienvenido Pedro Pascal</h2>
<input type="hidden" name="nombreModulo" value="BuscarLicitacion" /><input type="hidden" name="txtUsuario" value="Consulta" />
<a href="/BuscarLicitacion/Home/Buscar?IsFirstTableDesign=True&amp;modo=Consulta">Buscar</a>
<iframe src="/BuscarLicitacion?IsFirstTableDesign=True"></iframe></body></html>`;
  const json = JSON.stringify({ usuario: 'Consulta', contacto: { nombre: 'Juan Soto' }, displayName: 'userName' });
  const har = { log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [
    entry(0, 'GET', 'https://site.example.cl/BuscarLicitacion?IsFirstTableDesign=True', {}, undefined, 200, {}, { mimeType: 'text/html', text: page }),
    entry(1, 'POST', 'https://site.example.cl/BuscarLicitacion/Home/Buscar', { referer: 'https://site.example.cl/BuscarLicitacion' },
      { mimeType: 'application/json', text: '{"textoBusqueda":"computadores"}' }, 200, {}, { mimeType: 'application/json', text: json }),
    entry(2, 'GET', 'https://site.example.cl/Consulta/Home/Index', {}, undefined, 200, {}, { mimeType: 'text/html', text: '<p>ok</p>' }),
  ] } };
  const r = anonymize({ har: har as any, actions: [], snapshots: [] });
  const [e0, e1, e2] = r.har.log.entries;
  assert.equal(e0.request.url, 'https://site.example.cl/BuscarLicitacion?IsFirstTableDesign=True');
  assert.equal(e1.request.url, 'https://site.example.cl/BuscarLicitacion/Home/Buscar');
  assert.equal(e2.request.url, 'https://site.example.cl/Consulta/Home/Index');
  assert.equal(e1.request.headers.find(h => h.name === 'referer')!.value, 'https://site.example.cl/BuscarLicitacion');
  const html = e0.response.content.text!;
  assert.ok(html.includes('value="BuscarLicitacion"') && html.includes('/BuscarLicitacion/Home/Buscar?IsFirstTableDesign=True&amp;modo=Consulta'));
  assert.ok(!/Pedro|Pascal/.test(html), 'greeting name replaced');
  const out = JSON.parse(e1.response.content.text!);
  assert.equal(out.usuario, 'Consulta');
  assert.equal(out.displayName, 'userName');
  assert.match(out.contacto.nombre, /^Name\d+ Name\d+$/);
  // The report says where each name was learned, without the original.
  const names = r.report.learned.filter(l => l.category === 'NAME');
  assert.equal(names.length, 4);
  assert.ok(names.some(l => /text after "Bienvenido"/.test(l.source)));
  assert.ok(names.some(l => /field `contacto.nombre`/.test(l.source)));
  assert.ok(!/Pedro|Pascal|Juan|Soto/.test(JSON.stringify(r.report)));
  assert.equal(r.report.namesSkippedAsSiteVocabulary, 1);
  assert.equal(r.report.leakCheck.passed, true);
});

test('universal: a "nombre" in a list of catalog records is a label, not a person; in a person record it is a name', () => {
  const catalog = JSON.stringify([{ codigo: -1, nombre: 'Todos los estados' }, { codigo: 5, nombre: 'Publicada' }, { codigo: 6, nombre: 'Cerrada' }]);
  const regions = JSON.stringify({ items: [{ id: 13, nombre: 'Región Metropolitana de Santiago' }, { id: 12, nombre: 'Región de Magallanes' }] });
  const people = JSON.stringify({ trabajadores: [{ rut: 12345678, dv: '5', nombre: 'Rosa Fuentes' }], equipo: [{ id: 1, nombre: 'Marta Vidal', apellidos: 'Rojas' }] });
  const profile = JSON.stringify({ nombre: 'Luis Herrera', perfil: 'admin' });
  const page = '<p>Estado: Publicada y disponible para ofertar</p><div class="licitacion-publicada">Todos</div><script>var f={todos:"-1",region:1}</script>';
  const har = { log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [
    entry(0, 'GET', 'https://site.example.cl/filtros/estados', {}, undefined, 200, {}, { mimeType: 'application/json', text: catalog }),
    entry(1, 'GET', 'https://site.example.cl/filtros/regiones', {}, undefined, 200, {}, { mimeType: 'application/json', text: regions }),
    entry(2, 'GET', 'https://site.example.cl/api/equipo', {}, undefined, 200, {}, { mimeType: 'application/json', text: people }),
    entry(3, 'GET', 'https://site.example.cl/api/me', {}, undefined, 200, {}, { mimeType: 'application/json', text: profile }),
    entry(4, 'GET', 'https://site.example.cl/resultados', {}, undefined, 200, {}, { mimeType: 'text/html', text: page }),
  ] } };
  const r = anonymize({ har: har as any, actions: [], snapshots: [] });
  const E2 = r.har.log.entries;
  assert.equal(E2[0].response.content.text, catalog, 'status catalog untouched');
  assert.equal(E2[1].response.content.text, regions, 'region catalog untouched');
  assert.equal(E2[4].response.content.text, page, 'results page, CSS classes and JS keys untouched');
  const t = E2[2].response.content.text! + E2[3].response.content.text!;
  for (const n of ['Rosa', 'Fuentes', 'Marta', 'Vidal', 'Rojas', 'Luis', 'Herrera']) assert.ok(!t.includes(n), `person name kept: ${n}`);
  assert.equal(r.report.leakCheck.passed, true);
});

test('a $ inside a token (analytics cookies, ids) is not an amount', () => {
  const har = { log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [
    entry(0, 'GET', 'https://site.example.cl/x', {}, undefined, 200, {}, { mimeType: 'text/html', text: '<p>dt=10$123456789_42h7; Total: $ 1.234.567</p>' }),
  ] } };
  const t = anonymize({ har: har as any, actions: [], snapshots: [] }).har.log.entries[0].response.content.text!;
  assert.ok(t.includes('10$123456789_42h7'));
  assert.ok(!t.includes('1.234.567'));
});

test('phones in any format the detector matches are replaced everywhere, including older 8-digit numbers', () => {
  const js = 'var m = "Mesa de Ayuda al: 600 0061 211 \u00f3 +56 2 2904400"; var n = "+56 2 2290 4400";';
  const json = JSON.stringify({ html: '<svg><use href="#i"></use></svg>+56 2 2904400', footer: '&lt;/svg&gt;+56 4 4236 0646&lt;/li&gt;' });
  const har = { log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [
    entry(0, 'GET', 'https://x.example.cl/a.js', {}, undefined, 200, {}, { mimeType: 'application/javascript', text: js }),
    entry(1, 'GET', 'https://x.example.cl/b', {}, undefined, 200, {}, { mimeType: 'application/json', text: json }),
  ] } };
  const r = anonymize({ har: har as any, actions: [], snapshots: [] });
  const out = r.har.log.entries.map(e => e.response.content.text).join('\n');
  assert.ok(!out.includes('2904400') && !out.includes('2290 4400') && !out.includes('4236 0646'), out);
  assert.match(out, /\+56 2 \d{7}/);
  assert.equal(r.report.leakCheck.passed, true);
});

test('HTML inside JSON strings (\\u003e, \\n escapes): phones, e-mails and RUTs right after an escape are still found', () => {
  const body = String.raw`{"d":"</svg>+56 4 4236 0646</li>>juan.perez@correo.cl<\n12.345.678-5"}`;
  const har = { log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [
    entry(0, 'GET', 'https://x.example.cl/footer', {}, undefined, 200, {}, { mimeType: 'text/html', text: body }),
  ] } };
  const r = anonymize({ har: har as any, actions: [], snapshots: [] });
  const out = r.har.log.entries[0].response.content.text!;
  for (const o of ['4236 0646', 'juan.perez', '12.345.678-5']) assert.ok(!out.includes(o), `${o} survived: ${out}`);
  assert.ok(out.includes(String.raw`>+56 4 `) && out.includes(String.raw`>user`), 'escapes kept intact');
  assert.doesNotThrow(() => JSON.parse(out));
});

test('"Monto estimado" is a label, not a greeting', () => {
  const page = '<p>Monto estimado</p><span>Monto estimado Monto disponible</span><h2>Estimado Juan Rojas:</h2>';
  const har = { log: { version: '1.2', creator: { name: 't', version: '1' }, entries: [
    entry(0, 'GET', 'https://x.example.cl/l', {}, undefined, 200, {}, { mimeType: 'text/html', text: page }),
  ] } };
  const out = anonymize({ har: har as any, actions: [], snapshots: [] }).har.log.entries[0].response.content.text!;
  assert.ok(out.includes('Monto estimado Monto disponible'), out);
  assert.ok(!/Juan|Rojas/.test(out), out);
});

const one = (e: any[]) => ({ log: { version: '1.2', creator: { name: 't', version: '1' }, entries: e } }) as any;

test('review: a password field with an unrecognised name (TextBox2) is a password wherever its value travels', () => {
  const login = '<form method="post"><input name="TextBox1" id="TextBox1"><input name="TextBox2" id="TextBox2" type="password"><input type="submit"></form>';
  const har = one([
    entry(0, 'GET', 'https://x.example.cl/login.aspx', {}, undefined, 200, {}, { mimeType: 'text/html', text: login }),
    entry(1, 'POST', 'https://x.example.cl/login.aspx', { 'content-type': 'application/x-www-form-urlencoded' },
      { mimeType: 'application/x-www-form-urlencoded', text: 'TextBox1=12.345.678-5&TextBox2=MiClave2026' }, 200, {}, { mimeType: 'text/html', text: '<p>ok</p>' }),
    entry(2, 'POST', 'https://x.example.cl/api/login', { 'content-type': 'application/json' },
      { mimeType: 'application/json', text: '{"TextBox2":"MiClave2026"}' }, 200, {}, { mimeType: 'application/json', text: '{}' }),
  ]);
  const r = anonymize({ har, actions: [], snapshots: [] });
  const all = JSON.stringify(r.har);
  assert.ok(!all.includes('MiClave2026'), all);
  assert.match(r.har.log.entries[1].request.postData!.text!, /TextBox2=DADIPASSWORD\d+/);
  assert.match(r.har.log.entries[1].request.postData!.text!, /TextBox1=\d{2}\.\d{3}\.\d{3}-[\dK]/);
  // Also when only the action log knows the field is a password (no HTML in the capture).
  const r2 = anonymize({ har: one([har.log.entries[1]]), actions: [{ kind: 'change', t: 1, el: { tag: 'input', type: 'password', name: 'TextBox2' }, value: '***' }], snapshots: [] });
  assert.ok(!JSON.stringify(r2.har).includes('MiClave2026'));
});

test('review: spec-style HAR (params without text) and tool-specific extras never pass through raw', () => {
  const e = entry(0, 'POST', 'https://x.example.cl/login', {}, undefined, 200, {}, { mimeType: 'text/html', text: '<p>ok</p>' }) as any;
  e.request.postData = { mimeType: 'application/x-www-form-urlencoded', params: [{ name: 'clave', value: 'SuperSecreta123' }, { name: 'rut', value: '12.345.678-5' }] };
  e._initiator = { type: 'script', url: 'https://x.example.cl/home?ticket=T1x9Kq2Lm8Zp4Wc7Vb3N' };
  e._webSocketMessages = [{ type: 'receive', data: '{"rut":"12.345.678-5","nombre":"Daniela"}' }];
  e.request._extra = 'Daniela'; e.response._extra = '12.345.678-5';
  const r = anonymize({ har: one([e]), actions: [], snapshots: [] });
  const all = JSON.stringify(r.har);
  for (const o of ['SuperSecreta123', '12.345.678-5', 'T1x9Kq2Lm8Zp4Wc7Vb3N', 'Daniela', '_initiator', '_webSocketMessages']) assert.ok(!all.includes(o), `${o} survived`);
  const ps = r.har.log.entries[0].request.postData!.params!;
  assert.match(ps.find(p => p.name === 'clave')!.value!, /^DADIPASSWORD\d+$/);
  assert.match(ps.find(p => p.name === 'rut')!.value!, /^\d{2}\.\d{3}\.\d{3}-[\dK]$/);
});

test('review: a name is replaced in any case, in every encoding (entities, %-encoding, JSON escapes)', () => {
  const page = '<td>FERN&#193;NDEZ N&#218;&#209;EZ</td><td>fern&#xe1;ndez</td><a href="/buscar?filtro=FERN%C3%81NDEZ&x=fern%c3%a1ndez">x</a><script>var n="FERN\\u00c1NDEZ"</script>';
  const har = one([
    entry(0, 'GET', 'https://x.example.cl/api/me', {}, undefined, 200, {}, { mimeType: 'application/json', text: JSON.stringify({ usuario: { nombre: 'Fernández Núñez' } }) }),
    entry(1, 'GET', 'https://x.example.cl/p', {}, undefined, 200, {}, { mimeType: 'text/html', text: page }),
  ]);
  const out = anonymize({ har, actions: [], snapshots: [] }).har.log.entries[1].response.content.text!;
  for (const o of ['FERN&#193;NDEZ', 'N&#218;&#209;EZ', 'fern&#xe1;ndez', 'FERN%C3%81NDEZ', 'fern%c3%a1ndez', 'FERN\\u00c1NDEZ']) assert.ok(!out.includes(o), `${o} survived: ${out}`);
});

test('review: every word of a redact.txt term is hidden, stopwords and CamelCase included (but not particles)', () => {
  const har = one([entry(0, 'GET', 'https://x.example.cl/p', {}, undefined, 200, {}, { mimeType: 'text/html',
    text: '<p>Santiago Mercado</p><p>SANTIAGO</p><p>Leonardo DiCaprio</p><p>Ana de la Fuente</p><p>casa de piedra</p>' })]);
  const out = anonymize({ har, actions: [], snapshots: [], terms: ['Santiago Mercado', 'Leonardo DiCaprio', 'Ana de la Fuente'] }).har.log.entries[0].response.content.text!;
  for (const o of ['Santiago', 'SANTIAGO', 'Mercado', 'DiCaprio', 'Leonardo', 'Fuente']) assert.ok(!out.includes(o), `${o} survived: ${out}`);
  assert.ok(out.includes('casa de piedra'), 'particles are not hidden on their own');
});

// ---- second review round ----
const html = (i: number, url: string, text: string) => entry(i, 'GET', url, {}, undefined, 200, {}, { mimeType: 'text/html', text });
const jsonRes = (i: number, url: string, v: unknown, raw?: string) => entry(i, 'GET', url, {}, undefined, 200, {}, { mimeType: 'application/json', text: raw ?? JSON.stringify(v) });

test('review 2: 4-digit amounts in amount fields and dot-decimal amounts are replaced everywhere they show', () => {
  const har = one([
    entry(0, 'POST', 'https://x.example.cl/boleta', {}, { mimeType: 'application/x-www-form-urlencoded', text: 'montoBruto=5000&glosa=clases' }, 200, {},
      { mimeType: 'application/json', text: '{"montoBruto":5000,"montoLiquido":150000.5,"total":"150.000,50"}' }),
    html(1, 'https://x.example.cl/vista', '<p>Bruto 5000</p><p>Liquido 150000.5</p><p>Total 150.000,50</p><p>Año 2026</p>'),
  ]);
  const r = anonymize({ har, actions: [], snapshots: [] });
  const all = JSON.stringify(r.har);
  for (const o of ['5000', '150000.5', '150.000,50', '150000']) assert.ok(!all.includes(o), `${o} survived`);
  assert.ok(all.includes('Año 2026'), 'a year is not an amount');
  const body = JSON.parse(r.har.log.entries[0].response.content.text!);
  assert.equal(typeof body.montoBruto, 'number'); assert.equal(String(body.montoBruto).length, 4);
  assert.match(String(body.montoLiquido), /^\d{6}\.5$/);
  assert.equal(r.report.leakCheck.passed, true);
});

test('review 2: a surname from a person field stays hidden even when the site uses the same word', () => {
  const har = one([
    jsonRes(0, 'https://x.example.cl/api/campos/lista', { campos: [1, 2] }),
    jsonRes(1, 'https://x.example.cl/api/me', { usuario: { nombres: 'Daniela', apellidos: 'Campos Rojas' } }),
    html(2, 'https://x.example.cl/home', '<h2>Bienvenida Daniela Campos Rojas</h2>'),
  ]);
  const r = anonymize({ har, actions: [], snapshots: [] });
  const [e0, e1, e2] = r.har.log.entries;
  assert.equal(e0.request.url, 'https://x.example.cl/api/campos/lista', 'URLs keep the site word');
  assert.ok(!/Campos|Daniela|Rojas/.test(e1.response.content.text! + e2.response.content.text!), e1.response.content.text! + e2.response.content.text!);
  assert.equal(r.report.leakCheck.passed, true);
});

test('review 2: an out-of-range numeric entity does not break the anonymization', () => {
  const har = one([html(0, 'https://x.example.cl/p', '<p>&#x110000; &#99999999; Bienvenido Pedro Pascal</p>')]);
  const r = anonymize({ har, actions: [], snapshots: [] });
  assert.ok(!/Pedro|Pascal/.test(r.har.log.entries[0].response.content.text!));
});

test('review 2: one secret value gets one placeholder wherever it travels (cookie, header, query, body)', () => {
  const tok = 'Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lm';
  const har = one([
    entry(0, 'GET', `https://x.example.cl/a?token=${tok}`, { cookie: `sess=${tok}` }, undefined, 200, {}, { mimeType: 'application/json', text: JSON.stringify({ auth: tok }) }),
    entry(1, 'POST', 'https://x.example.cl/b', { authorization: `Bearer ${tok}` }, { mimeType: 'application/x-www-form-urlencoded', text: `csrf=${tok}` }, 200, {}, { mimeType: 'text/html', text: '<p>ok</p>' }),
  ]);
  const r = anonymize({ har, actions: [], snapshots: [] });
  const all = JSON.stringify(r.har);
  assert.ok(!all.includes(tok));
  const ph = new Set(all.match(/DADI[A-Z]+\d+/g));
  assert.equal(ph.size, 1, [...ph].join(', '));
});

test('review 2: big integer ids in JSON keep every digit when another value of the body changes', () => {
  const raw = '{"idLicitacion":12345678901234567890,"codigo":9007199254740993,"monto":1.50,"rut":"12.345.678-5","n":1e21}';
  const har = one([jsonRes(0, 'https://x.example.cl/api/ficha', null, raw)]);
  const out = anonymize({ har, actions: [], snapshots: [] }).har.log.entries[0].response.content.text!;
  assert.ok(out.includes('"idLicitacion":12345678901234567890'), out);
  assert.ok(out.includes('"codigo":9007199254740993'), out);
  assert.ok(out.includes('"n":1e21'), out);
  assert.ok(!out.includes('12.345.678-5'), out);
});

test('review 2: a RUT sent without its check digit next to a dv field is read as the whole body', () => {
  const body = '15000007', dv = rutDv(body);
  const har = one([
    entry(0, 'POST', 'https://x.example.cl/consulta', {}, { mimeType: 'application/x-www-form-urlencoded', text: `rut=${body}&dv=${dv}` }, 200, {},
      { mimeType: 'application/json', text: JSON.stringify({ rut: Number(body), dv }) }),
    html(1, 'https://x.example.cl/r', `<p>RUT ${body.slice(0, 2)}.${body.slice(2, 5)}.${body.slice(5)}-${dv}</p>`),
  ]);
  const r = anonymize({ har, actions: [], snapshots: [] });
  const e = r.har.log.entries[0];
  const p = new URLSearchParams(e.request.postData!.text);
  assert.notEqual(p.get('rut'), body);
  assert.equal(p.get('rut')!.length, 8, 'body stays 8 digits');
  assert.equal(p.get('dv'), rutDv(p.get('rut')!), 'dv follows the fake body');
  const j = JSON.parse(e.response.content.text!);
  assert.equal(String(j.rut), p.get('rut')); assert.equal(j.dv, p.get('dv'));
  assert.ok(!JSON.stringify(r.har).includes('15.000.007'));
  assert.equal(r.report.leakCheck.passed, true);
});

test('review 2: one item the anonymizer cannot handle costs that item, not the session', () => {
  const bad = entry(1, 'GET', 'https://x.example.cl/b', {}, undefined, 200, {}, { mimeType: 'text/html', text: '<p>x</p>' }) as any;
  bad.request.headers = null;   // malformed: throws inside the anonymizer
  const har = one([html(0, 'https://x.example.cl/a', '<p>Bienvenido Pedro Pascal</p>'), bad, html(2, 'https://x.example.cl/c', '<p>ok</p>')]);
  const r = anonymize({ har, actions: [], snapshots: [] });
  assert.deepEqual(r.har.log.entries.map(e => e.request.url), ['https://x.example.cl/a', 'https://x.example.cl/c']);
  assert.ok(!r.har.log.entries[0].response.content.text!.includes('Pedro'));
  assert.ok(r.report.droppedBodies.some(d => d.entry === 1 && /anonymizer error/.test(d.reason)));
});
