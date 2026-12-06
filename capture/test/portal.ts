// A tiny legacy-style portal for the end-to-end tests: login with ViewState, session cookie, fee receipt form, preview, final confirm.
import http from 'node:http';

export const SECRET_PASS = 'Clave!Muy$ecreta99';
export const NAME = 'Pedro Pascal Soto';
export const RUT = '9.876.543-3';

export function portal(): http.Server {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const html = (s: string, extra: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...extra }); res.end(s); };
      if (req.url === '/login' && req.method === 'GET') return html(`<html><body><form method="post" action="/login">
        <input type="hidden" name="__VIEWSTATE" value="/wEPDwULLTE2OTk5NzcxMjEPZBYCAgMPZBYCAgEPDxYCHgRUZXh0BQ1QZWRybyBQYXNjYWw=">
        <label for="rut">RUT</label><input id="rut" name="rut"><input type="password" name="clave"><button>Ingresar</button></form></body></html>`,
        { 'set-cookie': 'SID=s3ss10n1d4bc9f8e7d6c5b4a; Path=/; HttpOnly' });
      if (req.url === '/login' && req.method === 'POST') { res.writeHead(302, { location: '/home?ticket=TkT0a9b8c7d6e5f4g3h2', 'set-cookie': 'AUTH=4u7h70k3n9z8y7x6w5v4u3t2; Path=/' }); return res.end(); }
      if (req.url?.startsWith('/home')) return html(`<html><body><h2>Bienvenido ${NAME}</h2><p>Saldo: $2.345.678</p>
        <a href="/forgot">¿Olvidaste tu contraseña?</a><p>Publicada y disponible para ofertar</p>
        <p>Departamento de Salud, dirección comunal: compra de computadores</p>
        <form method="post" action="/preview"><label for="r">RUT receptor</label><input id="r" name="rutReceptor">
        <label for="m">Monto bruto</label><input id="m" name="montoBruto"><label for="g">Descripción</label><input id="g" name="glosa">
        <button id="prev">Vista previa</button></form>
        <form method="post" action="/emit" onsubmit="return confirm('¿Emitir la boleta?')"><button id="emit">Emitir</button></form></body></html>`);
      if (req.url === '/preview') {
        const p = new URLSearchParams(body);
        return html(`<html><body><h1>Vista previa</h1><p>Emisor: ${NAME} (${RUT})</p><p>Receptor ${p.get('rutReceptor')}</p><p>${p.get('glosa')}</p><p>Total: $${Number(p.get('montoBruto')).toLocaleString('es-CL')}</p></body></html>`);
      }
      if (req.url === '/emit') return html('<p>EMITIDA</p>');
      res.writeHead(404); res.end();
    });
  });
}

