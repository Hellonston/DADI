// A synthetic capture of a legacy portal with everything the anonymizer must handle:
// ASP.NET session + ViewState + EventValidation, CSRF, login form with RUT and password, redirect with a ticket,
// Bearer JWT with personal claims, JSON profile, UpdatePanel delta, PDF download, preview form with amounts.
// Every value here is invented.
import type { Har, HarEntry, NameValue, UiAction, RawSnapshot } from '../src/har.ts';
import { rutDv } from '../src/rules.ts';

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

export const S = {
  rut: '12.345.678-5', rutBody: '12345678', rutDv: '5',
  receptorRut: `76.543.210-${rutDv('76543210')}`,
  orgRut: `69.070.400-${rutDv('69070400')}`,
  given: 'Daniela', surname1: 'Fernández', surname2: 'Rojas',
  fullUpper: 'DANIELA FERNÁNDEZ ROJAS',
  email: 'daniela.fernandez@gmail.com',
  phone: '+56 9 8765 4321', phoneCompact: '+56987654321',
  address: 'Av. Los Leones 1234, Depto 56',
  password: 'MiClaveSecreta!2026',
  session: 'k3j4h5g6f7d8s9a0q1w2e3r4',
  authCookie: 'A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90',
  csrf: 'a8F3kd93JdkL2mxP0qZ7',
  ticket: 'T1x9Kq2Lm8Zp4Wc7Vb3N',
  viewstate1: Buffer.from('dDwtMTIzNDU2Nzg5O3Q8O2w8aTwxPjs+O2w8dDw7bDxpPDM+Oz47bDx0PHA8cDxsPFRleHQ7PjtsPERhbmllbGEgRmVybsOhbmRleiBSb2phczs+Pjs+Ozs+Oz4+Oz4+Oz4=' + 'x'.repeat(300)).toString('base64'),
  eventvalidation1: '/wEdAAN' + 'Qx7kP2mL9vB4nC8zR1tY6wE3sD5fG0hJ' + '==',
  viewstate2: '/wEPDwUKMTY1NDU2MTA1Mg9kFgJmD2QWAgIDD2QWAg' + 'Z'.repeat(120) + '==',
  viewstate3: '/wEPDwUKLTk4NzY1NDMyMQ9kFgJmD2QWAgIDD2QWBB' + 'Q'.repeat(140) + '=',
  amountTyped: '150000', amountShown: '$1.234.567',
  glosa: 'Desarrollo de software para Daniela',
  receptorName: 'COMERCIAL ANDES SPA',
  // Public data that must survive
  tender: 'Adquisición de computadores portátiles', org: 'Municipalidad de Ñuñoa', search: 'computadores',
  comunas: ['Santiago', 'Providencia', 'Las Condes'],
};

export const JWT = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${b64url({ sub: 'u-991', name: `${S.given} ${S.surname1} ${S.surname2}`, email: S.email, rut: S.rut, exp: 1893456000 })}.c2lnbmF0dXJlLXNpZ25hdHVyZS1zaWc`;

const h = (o: Record<string, string>): NameValue[] => Object.entries(o).map(([name, value]) => ({ name, value }));
const enc = encodeURIComponent;

export function entry(i: number, method: string, url: string, reqH: Record<string, string>, post: { mimeType: string; text: string } | undefined,
               status: number, resH: Record<string, string>, body: { mimeType: string; text?: string; encoding?: string }): HarEntry {
  return {
    startedDateTime: new Date(Date.UTC(2026, 11, 6, 5, 0, i)).toISOString(), time: 10,
    request: { method, url, httpVersion: 'HTTP/1.1', cookies: [], headers: h(reqH), queryString: [], postData: post, headersSize: -1, bodySize: post?.text.length || 0 },
    response: { status, statusText: '', httpVersion: 'HTTP/1.1', cookies: [], headers: h(resH), content: { size: body.text?.length || 0, ...body }, redirectURL: resH.location || '', headersSize: -1, bodySize: -1 },
    cache: {}, timings: { send: 0, wait: 5, receive: 5 }, _dadiPass: i < 2 ? 'setup' : 'pass1',
  };
}

const loginHtml = `<!DOCTYPE html><html><head><meta name="csrf-token" content="${S.csrf}"><title>Portal</title></head><body>
<form method="post" action="login.aspx">
<input type="hidden" name="__VIEWSTATE" id="__VIEWSTATE" value="${S.viewstate1}" />
<input type="hidden" name="__VIEWSTATEGENERATOR" id="__VIEWSTATEGENERATOR" value="C2EE9ABB" />
<input type="hidden" name="__EVENTVALIDATION" id="__EVENTVALIDATION" value="${S.eventvalidation1}" />
<label for="txtRut">RUT</label><input name="txtRut" id="txtRut" type="text" />
<input name="txtClave" type="password" /><input type="submit" value="Ingresar" /></form></body></html>`;

const homeHtml = `<html><body><div class="top">Bienvenida ${S.fullUpper}</div>
<p>Saldo disponible: ${S.amountShown}</p><p>Correo: ${S.email} - Fono ${S.phone}</p>
<a href="/perfil.aspx?rut=${S.rutBody}&amp;dv=${S.rutDv}">Mi perfil</a>
<select name="comuna">${S.comunas.map(c => `<option>${c}</option>`).join('')}</select>
<input type="text" name="txtNombre" value="${S.given}" /></body></html>`;

const profileJson = JSON.stringify({ usuario: { nombres: S.given, apellidos: `${S.surname1} ${S.surname2}`, email: S.email, telefono: S.phoneCompact,
  direccion: S.address, rut: Number(S.rutBody), dv: S.rutDv }, boletas: [{ folio: 101, montoBruto: Number(S.amountTyped), glosa: 'Asesoría técnica' }] });

const panel = `<table><tr><td>${S.tender}</td><td>${S.org}</td><td>${S.orgRut}</td></tr></table><span>Contacto: ${S.email}</span>`;
const delta = [
  ['updatePanel', 'ctl00_Main_upResultados', panel], ['hiddenField', '__VIEWSTATE', S.viewstate3],
  ['hiddenField', '__EVENTTARGET', ''], ['pageTitle', '', 'Buscar licitaciones'],
].map(([type, id, c]) => `${c.length}|${type}|${id}|${c}|`).join('');

const previewHtml = `<html><body><h1>Vista previa</h1><p>Receptor: ${S.receptorName}</p><p>RUT receptor ${S.receptorRut}</p>
<p>${S.glosa}</p><p>Total honorarios: $150.000</p><button>Emitir boleta</button></body></html>`;

export function sampleHar(): Har {
  const entries: HarEntry[] = [
    entry(0, 'GET', 'https://portal.example.cl/login.aspx', { 'user-agent': 'Mozilla/5.0' }, undefined,
      200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `ASP.NET_SessionId=${S.session}; path=/; HttpOnly` }, { mimeType: 'text/html; charset=utf-8', text: loginHtml }),
    entry(1, 'POST', 'https://portal.example.cl/login.aspx', { cookie: `ASP.NET_SessionId=${S.session}; lang=es`, 'content-type': 'application/x-www-form-urlencoded', 'x-csrf-token': S.csrf },
      { mimeType: 'application/x-www-form-urlencoded', text: `__VIEWSTATE=${enc(S.viewstate1)}&__VIEWSTATEGENERATOR=C2EE9ABB&__EVENTVALIDATION=${enc(S.eventvalidation1)}&txtRut=${enc(S.rut)}&txtClave=${enc(S.password)}&csrf_token=${S.csrf}` },
      302, { location: `/inicio.aspx?ticket=${S.ticket}`, 'set-cookie': `.ASPXAUTH=${S.authCookie}; path=/; secure; HttpOnly` }, { mimeType: 'text/html', text: '' }),
    entry(2, 'GET', `https://portal.example.cl/inicio.aspx?ticket=${S.ticket}`, { cookie: `ASP.NET_SessionId=${S.session}; .ASPXAUTH=${S.authCookie}`, referer: 'https://portal.example.cl/login.aspx' }, undefined,
      200, { 'content-type': 'text/html' }, { mimeType: 'text/html', text: homeHtml }),
    entry(3, 'GET', 'https://api.portal.example.cl/v1/perfil', { authorization: `Bearer ${JWT}` }, undefined,
      200, { 'content-type': 'application/json' }, { mimeType: 'application/json', text: profileJson }),
    entry(4, 'POST', 'https://portal.example.cl/buscar.aspx', { cookie: `ASP.NET_SessionId=${S.session}; .ASPXAUTH=${S.authCookie}`, 'x-microsoftajax': 'Delta=true', 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      { mimeType: 'application/x-www-form-urlencoded; charset=utf-8', text: `ctl00%24Main%24txtBuscar=${S.search}&__VIEWSTATE=${enc(S.viewstate2)}&__ASYNCPOST=true` },
      200, { 'content-type': 'text/plain; charset=utf-8' }, { mimeType: 'text/plain; charset=utf-8', text: delta }),
    entry(5, 'GET', 'https://portal.example.cl/boleta.pdf', { cookie: `ASP.NET_SessionId=${S.session}` }, undefined,
      200, { 'content-type': 'application/pdf' }, { mimeType: 'application/pdf', text: Buffer.from(`%PDF-1.4 ${S.fullUpper} ${S.rut}`).toString('base64'), encoding: 'base64' }),
    entry(6, 'POST', 'https://portal.example.cl/boleta/preview', { cookie: `ASP.NET_SessionId=${S.session}`, 'content-type': 'application/json' },
      { mimeType: 'application/json', text: JSON.stringify({ rutReceptor: S.receptorRut, nombreReceptor: S.receptorName, montoBruto: S.amountTyped, glosa: S.glosa }) },
      200, { 'content-type': 'text/html' }, { mimeType: 'text/html', text: previewHtml }),
  ];
  return { log: { version: '1.2', creator: { name: 'fixture', version: '1' }, pages: [{ id: 'page_1', startedDateTime: entries[0].startedDateTime, title: `Bienvenida ${S.fullUpper}`, pageTimings: {} }], entries } };
}

export function sampleActions(): UiAction[] {
  const el = (name: string, type = 'text', field_label: string | null = null) => ({ tag: 'input', type, name, id: name, text: '', field_label });
  return [
    { kind: 'start', t: 1, page: 'https://portal.example.cl/login.aspx', pass: 'setup' },
    { kind: 'change', t: 2, page: 'https://portal.example.cl/login.aspx', el: el('txtRut', 'text', 'RUT'), value: S.rut, pass: 'setup' },
    { kind: 'change', t: 3, page: 'https://portal.example.cl/login.aspx', el: el('txtClave', 'password'), value: '***', pass: 'setup' },
    { kind: 'change', t: 4, page: `https://portal.example.cl/inicio.aspx?ticket=${S.ticket}`, el: el('ctl00$Main$txtBuscar'), value: S.search, pass: 'pass1' },
    { kind: 'change', t: 5, page: 'https://portal.example.cl/boleta', el: el('montoBruto'), value: S.amountTyped, pass: 'pass1' },
    { kind: 'change', t: 6, page: 'https://portal.example.cl/boleta', el: el('glosa', 'text', 'Descripción'), value: S.glosa, pass: 'pass1' },
    { kind: 'click', t: 7, page: 'https://portal.example.cl/boleta', el: { tag: 'button', type: 'submit', text: 'Vista previa' }, pass: 'pass1' },
  ];
}

export function sampleSnapshots(): RawSnapshot[] {
  const r = (y: number) => [{ x: 10, y, w: 200, h: 18 }];
  return [{
    i: 0, pass: 'pass1', trigger: 'load', url: `https://portal.example.cl/inicio.aspx?ticket=${S.ticket}`, title: 'Inicio', t: 10, dpr: 2,
    html: homeHtml.replace('<body>', '<body><dadi-toolbar style="x"></dadi-toolbar>'),
    texts: [{ t: `Bienvenida ${S.fullUpper}`, r: r(10) }, { t: S.tender, r: r(40) }, { t: `Saldo disponible: ${S.amountShown}`, r: r(70) }, { t: 'Mi perfil', r: r(100) }],
    inputs: [
      { name: 'ctl00$Main$txtBuscar', id: 'txtBuscar', type: 'text', ph: 'Buscar', label: '', v: S.search, r: { x: 10, y: 130, w: 150, h: 20 } },
      { name: 'txtNombre', id: 'txtNombre', type: 'text', ph: '', label: 'Nombre', v: S.given, r: { x: 10, y: 160, w: 150, h: 20 } },
      { name: 'txtClave', id: 'txtClave', type: 'password', ph: '', label: '', v: '', r: { x: 10, y: 190, w: 150, h: 20 } },
    ],
    opaque: [],
  }];
}
