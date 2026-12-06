// Navegador de respaldo de dadi-run: cuando el replay HTTP de una operación falla (un token que arma el JS,
// un anti-bot, un cambio en el sitio), la misma operación se repite en Chromium llenando los campos por nombre
// y haciendo click en el mismo botón o control que hizo postback. Genérico: el plan lo arma dadi_run.py desde replay.json.
// Entrada (stdin): {origin, login?: {pagina, user, pass, usuario, clave}, pasos: [{abrir}|{llenar, click, evento}|{fetch}]}
// Salida (stdout): {status, url, html, trace, archivo?}
const { chromium } = require('playwright');

const readStdin = () => new Promise(r => { let d = ''; process.stdin.on('data', c => d += c); process.stdin.on('end', () => r(d)); });
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

(async () => {
  const plan = JSON.parse(await readStdin());
  const browser = await chromium.launch({ headless: process.env.DADI_HEADED !== '1' });
  const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true, locale: 'es-CL' });
  const page = await context.newPage();
  page.on('dialog', d => d.accept().catch(() => {}));   // confirmaciones tipo "¿Está seguro?"
  const trace = [];
  let status = 200, archivo = null;
  page.on('response', r => {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) { status = r.status(); trace.push({ paso: `${r.request().method()} ${new URL(r.url()).pathname}`, status }); }
  });
  const settle = async () => { await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {}); };
  const act = async fn => {   // un click puede navegar, descargar un archivo o no hacer nada visible
    const dl = page.waitForEvent('download', { timeout: 1500 }).catch(() => null);
    await fn();
    const d = await dl;
    if (d) {
      const buf = await require('fs').promises.readFile(await d.path());
      archivo = { nombre: d.suggestedFilename(), bytes: buf.length, base64: buf.length <= 300000 ? buf.toString('base64') : undefined };
    }
    await settle();
  };
  const find = async name => {
    for (const sel of [`[name="${esc(name)}"]`, `[id="${esc(name)}"]`, `[id="${esc(name.replace(/[$:]/g, '_'))}"]`, `a[href*="${esc(name)}"]`]) {
      const l = page.locator(sel).first();
      if (await l.count()) return l;
    }
    return null;
  };
  try {
    if (plan.login) {
      const lg = plan.login;
      await page.goto(lg.pagina, { waitUntil: 'domcontentloaded' }); await settle();
      const pwd = lg.clave ? await find(lg.clave) : page.locator('input[type=password]').first();
      if (pwd && await pwd.count()) {
        const form = pwd.locator('xpath=ancestor::form[1]');
        const scope = (await form.count()) ? form : page;
        const user = lg.usuario ? await find(lg.usuario) : scope.locator('input[type=text],input[type=email],input:not([type])').first();
        if (user) await user.fill(String(lg.user || ''));
        await pwd.fill(String(lg.pass || ''));
        const btn = scope.locator('button[type=submit],input[type=submit],button:not([type]),input[type=image]').first();
        await act(async () => (await btn.count()) ? btn.click() : pwd.press('Enter'));
        trace.push({ paso: 'login (navegador)', status });
      }
    }
    for (const p of plan.pasos) {
      if (p.abrir) {
        await act(() => page.goto(p.abrir, { waitUntil: 'domcontentloaded' }).catch(e => { if (!/Download is starting/.test(e.message)) throw e; }));
        continue;
      }
      if (p.fetch) {
        const r = await page.evaluate(async f => {
          const res = await fetch(f.url, { method: f.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f.json) });
          return { status: res.status, text: await res.text() };
        }, p.fetch);
        trace.push({ paso: `${p.fetch.method} ${new URL(p.fetch.url).pathname} (fetch en el navegador)`, status: r.status });
        continue;
      }
      let lastField = null;
      for (const [name, value] of Object.entries(p.llenar || {})) {
        const el = await find(name);
        if (!el) { trace.push({ paso: `campo ${name}`, error: 'no está en la página' }); continue; }
        lastField = el;
        const tag = await el.evaluate(e => e.tagName.toLowerCase());
        const type = await el.evaluate(e => (e.type || '').toLowerCase());
        if (tag === 'select') {
          await act(async () => { await el.selectOption({ label: String(value) }, { timeout: 3000 }).catch(() => el.selectOption(String(value), { timeout: 3000 })); });
        } else if (type === 'checkbox' || type === 'radio') {
          if (value && value !== 'false' && value !== '0') await el.check(); else await el.uncheck().catch(() => {});
        } else {
          await el.fill(String(value));
        }
      }
      const target = p.evento ? await find(p.evento) : p.click ? await find(p.click) : null;
      const isSelect = target ? await target.evaluate(e => e.tagName.toLowerCase() === 'select') : false;
      if (target && isSelect) {
        // el combo ya hizo su postback al elegir la opción
      } else if (target) {
        await act(() => target.click({ timeout: 5000 }));
      } else if (lastField) {
        await act(() => lastField.evaluate(e => e.form && (e.form.requestSubmit ? e.form.requestSubmit() : e.form.submit())));
      }
    }
    const out = { status, url: page.url(), html: await page.content(), trace };
    if (archivo) out.archivo = archivo;
    process.stdout.write(JSON.stringify(out));
  } catch (e) {
    process.stderr.write(`browser_replay: ${e.message}\n`);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
