// DADI explorer: takes the link of a legacy site, walks it on its own and records a HAR + an action log.
// Generic: knows nothing about the site. Safe by default: it does not submit forms that write data.
//
// Usage: node explore.js <url> [outDir] [--max-pages=20] [--max-steps=N] [--max-seconds=N] [--task="text"] [--actions="a,b"]
// Optional login: DADI_USER and DADI_PASS as environment variables (never on the command line).
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { INIT } = require('./instrument');
const { taskObjectives, relevance, runObjectives, formSignature } = require('./explore-planning');

const args = process.argv.slice(2);
const pos = args.filter(a => !a.startsWith('--'));
const opt = (k, d) => { const a = args.find(x => x.startsWith(`--${k}=`)); return a ? a.split('=').slice(1).join('=') : d; };
const startUrl = pos[0];
const outDir = pos[1] || 'capture';
const objectives = taskObjectives(opt('task', ''), opt('actions', ''));
const limit = (key, fallback) => {
  const n = Number(opt(key, fallback));
  if (n === Infinity && fallback === Infinity) return n;
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--${key} must be a positive integer`);
  return n;
};
const maxPages = limit('max-pages', 20);
const maxSteps = limit('max-steps', objectives.length > 1 ? 4 * maxPages : Infinity);
const maxMs = 1000 * limit('max-seconds', objectives.length > 1 ? 30 * maxPages : Infinity);
const loginUrl = opt('login-url', null);
const allowWrites = args.includes('--allow-writes');
const headless = !args.includes('--headed');
if (!startUrl) { console.error('usage: node explore.js <url> [outDir] [--max-pages=20] [--max-steps=N] [--max-seconds=N] [--task="text"] [--actions="a,b"]'); process.exit(1); }

// Universal safety rules
const DANGEROUS = /logout|log-out|signout|sign-out|salir|cerrar.?sesi|delete|eliminar|borrar|anular|remove|destroy|unsubscribe|desuscrib/i;
// A POST form is submitted in safe mode only when its own name, action or button says it searches, filters or calculates
// (or it has a search box), and its button does not say it saves, sends, requests or creates anything.
const SAFE_FORM = /search|buscar|busca|query|filtr|consult|find|lookup|calcul|simula|estimat|indicador/i;
const SEARCH_FIELD = /^(q|query|search|buscar|keywords?|palabras?([_-]?clave)?|term|termino|término)$/i;
const WRITE_LABEL = /\b(guardar|grabar|save|enviar|send|submit|solicitar|request|crear|create|registrar|register|agregar|add|comprar|buy|pagar|pay|cotizar|reservar|book|suscribir|subscribe|inscribir|postular|apply|confirmar|confirm|aceptar|accept|actualizar|update|modificar|editar|edit|cambiar|change|nuevo|nueva|new|subir|upload|adjuntar|attach)\b/i;
// Liferay resource phase (p_p_lifecycle=2) only serves data by spec
const READ_ONLY_ACTION = /[?&]p_p_lifecycle=2(&|$)/;
// Language switches: the same site again in another language
const LANG_SWITCH = /(update|set|change|switch|select)[_-]?lang(uage)?\b|\/i18n\/setlang/i; // path-style switches
// a language kept in the query is a switch only when it differs from the page's own language: many portals keep ?lang=es on every link
const LANG_QUERY = /^(languageId|lang|language|locale|lng|hl|culture|idioma)$/i;
const LANG_NAME = /^(english|espa[ñn]ol|spanish|portugu[eê]s|fran[cç]ais|deutsch|italiano|en|es|pt|fr|de|it|eng|esp)$/i;
const LANG_SEG = /^(en|es|pt|fr|de|it|zh|ja|ko|ru|ar|nl)([-_][a-z]{2})?$/i;
// Where the data and the forms usually are, versus institutional pages (any site, Spanish or English)
const DATA_HINT = /buscar|busca|search|consult|query|indicador|estad[ií]stic|statistic|dato|data|serie|report|informe|tr[aá]mite|formulario|form|calcul|simula|cotiza|solicitud|request|ingres|acceso|sistema|servicio|online|en-linea|dashboard|listado|catalog|cat[aá]logo|tabla|descarga|download|registro|tarifa|precio/i;
const INSTITUTIONAL = /qui[eé]nes|about|nosotros|historia|history|gobierno-corporativo|governance|corporativ|mision|vision|valores|noticia|news|prensa|press|blog|evento|trabaja|career|empleo|jobs|contacto|contact|privacidad|privacy|t[eé]rminos|terms|cookie|sitemap|mapa-del-sitio|patrimonio|heritage|personas|people|organigrama|memoria|internacional|international|planificacion|strategic/i;
// a file, also when a CMS puts an id after the file name (/documents/1/2/report.pdf/uuid?t=...): never opened
const CAPTCHA_SELECTOR = 'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha, .cf-turnstile, #challenge-form';
const FILE_EXT = /\.(pdf|zip|rar|7z|exe|msi|dmg|docx?|xlsx?|pptx?|csv|odt|ods|rtf|mp4|mp3|jpg|jpeg|png|gif)(\/|\?|#|$)/i;
const PAUSE_MS = 1000;
async function pause(page, timeLeft) {
  if (timeLeft() <= PAUSE_MS) return false;
  await page.waitForTimeout(Math.min(timeLeft() - 1, PAUSE_MS + Math.random() * 2000));
  return Boolean(timeLeft());
}

fs.mkdirSync(outDir, { recursive: true });
const actionsFile = path.join(outDir, 'actions.jsonl');
fs.writeFileSync(actionsFile, '');
const log = a => fs.appendFileSync(actionsFile, JSON.stringify(a) + '\n');
const intent = (text, extra = {}) => log({ kind: 'intent', t: Date.now(), intent: String(text).replace(/\s+/g, ' ').trim(), ...extra });
const formsSeen = new Map();

function sameSite(u, base) {
  try { const a = new URL(u), b = new URL(base); return a.hostname.split('.').slice(-2).join('.') === b.hostname.split('.').slice(-2).join('.'); }
  catch { return false; }
}
const normUrl = u => { try { const x = new URL(u); x.hash = ''; return x.toString(); } catch { return null; } };

function dummyValue(f) {
  const k = `${f.type} ${f.name} ${f.id} ${f.label} ${f.placeholder}`.toLowerCase();
  if (/mail/.test(k)) return 'test@example.com';
  if (/rut|run\b|dni|documento/.test(k)) return '11.111.111-1';
  if (/fecha|date|desde|hasta/.test(k) || f.type === 'date') return new Date().toISOString().slice(0, 10);
  if (/tel|phone|fono|celular/.test(k)) return '+56911111111';
  if (f.type === 'number' || /cantidad|monto|qty|numero|n[uú]m/.test(k)) return '1';
  return 'test';
}

async function describeForms(page) {
  return page.$$eval('form', forms => forms.map((f, i) => {
    const fields = [...f.querySelectorAll('input,select,textarea')].map(e => {
      const lbl = e.labels?.[0];
      return { tag: e.tagName.toLowerCase(), type: (e.type || '').toLowerCase(), name: e.name || '', id: e.id || '',
               placeholder: e.placeholder || '', label: lbl ? lbl.innerText.replace(/\s+/g, ' ').trim() : '', hidden: e.type === 'hidden' };
    });
    const submits = [...f.querySelectorAll('button,input[type=submit],input[type=image],input[type=button]')].map(b => (b.innerText || b.value || b.name || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    return { index: i, method: (f.getAttribute('method') || 'GET').toUpperCase(), action: new URL(f.getAttribute('action') || '', location.href).href,
             id: f.getAttribute('id') || f.getAttribute('name') || '', fields, submits, hasPassword: fields.some(x => x.type === 'password') };
  }));
}

async function fillAndSubmit(page, form, timeLeft, blocked) {
  const timeout = ms => Math.max(1, Math.min(ms, timeLeft()));
  const loc = page.locator('form').nth(form.index);
  for (const f of form.fields) {
    if (!timeLeft() || blocked()) return false;
    if (f.hidden || !f.name || ['submit', 'button', 'image', 'reset', 'file', 'password'].includes(f.type)) continue;
    const el = loc.locator(`[name="${f.name.replace(/"/g, '\\"')}"]`).first();
    try {
      if (f.tag === 'select') {
        const vals = await el.locator('option').evaluateAll(os => os.map(o => o.value).filter(v => v !== ''));
        if (vals.length && timeLeft() && !blocked()) await el.selectOption(vals[Math.min(1, vals.length - 1)], { timeout: timeout(1500) });
      } else if (f.type === 'checkbox' || f.type === 'radio') {
        await el.check({ timeout: timeout(1500) });
      } else if (await el.isVisible()) {
        await el.fill(dummyValue(f), { timeout: timeout(1500) });
      }
    } catch { /* field not interactable: skipped */ }
  }
  const btn = loc.locator('button[type=submit],input[type=submit],button:not([type]),input[type=image]').first();
  const search = loc.locator('input[type=search],input[name=q],input[name=query],input[name=search]').first();
  const click = await btn.count();
  if (!click && !(await search.isVisible())) return false;
  if (blocked() || !(await pause(page, timeLeft)) || blocked()) return false;
  await Promise.all([
    page.waitForLoadState('networkidle', { timeout: timeout(8000) }).catch(() => {}),
    click ? btn.click({ timeout: timeout(3000) }) : search.press('Enter', { timeout: timeout(3000) }),
  ]);
  return true;
}

async function login(page, blocked) {
  const user = process.env.DADI_USER, pass = process.env.DADI_PASS;
  if (!user || !pass) return false;
  await page.goto(loginUrl || startUrl, { waitUntil: 'domcontentloaded' });
  if (await blocked()) return false;
  const pwd = page.locator('input[type=password]').first();
  if (!(await pwd.count())) { console.log('No password field found; continuing without login.'); return false; }
  intent('log in');
  const form = pwd.locator('xpath=ancestor::form[1]');
  const scope = (await form.count()) ? form : page;
  const userField = scope.locator('input[type=email],input[type=text],input:not([type])').first();
  await userField.fill(user);
  await pwd.fill(pass);
  const btn = scope.locator('button[type=submit],input[type=submit],button:not([type])').first();
  await Promise.all([page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {}),
    (await btn.count()) ? btn.click() : pwd.press('Enter')]);
  await page.waitForTimeout(1000);
  console.log('Login submitted. Current page:', page.url());
  return true;
}

(async () => {
  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ recordHar: { path: path.join(outDir, 'network.har'), content: 'embed' },
                                             ignoreHTTPSErrors: true, locale: 'es-CL' });
  await context.exposeBinding('__dadiLog', (_s, a) => log(a));
  await context.addInitScript(INIT);
  const page = await context.newPage();
  let navigation = 0;
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigation++; });
  page.on('dialog', d => d.dismiss().catch(() => {}));
  let stopReason;
  const stop = (reason, url) => {
    if (stopReason) return;
    stopReason = reason;
    log({ kind: 'blocked', t: Date.now(), page: url, reason });
  };
  page.on('response', response => {
    const request = response.request();
    const type = request.resourceType();
    if ([403, 429].includes(response.status()) && (
      (type === 'document' && request.frame() === page.mainFrame()) ||
      (['xhr', 'fetch'].includes(type) && sameSite(response.url(), startUrl))
    )) stop(`HTTP ${response.status()}`, response.url());
  });
  const blocked = async () => {
    if (stopReason) return true;
    if (await page.$(CAPTCHA_SELECTOR).catch(() => null)) stop('captcha', page.url());
    return Boolean(stopReason);
  };
  log({ kind: 'start', t: Date.now(), page: startUrl });

  await login(page, blocked);
  // Priority instead of plain breadth-first: pages with data or forms first, institutional pages last,
  // words of the person's task (--task) count, and no section is explored too deeply before the others.
  const startLang = (new URL(startUrl).pathname.split('/')[1] || '');
  const queue = [], queued = new Set(), visited = new Set(), attempted = new Set(), sections = new Map();
  let order = 0, pageCount = 0;
  const section = u => { const p = new URL(u).pathname.split('/').filter(Boolean); return new URL(u).host + '/' + p.slice(0, 2).join('/'); };
  const score = (u, text, richPage) => {
    const raw = new URL(u).pathname + ' ' + new URL(u).search;
    let hay = raw;
    try { hay = decodeURIComponent(raw); } catch { /* malformed URL escapes */ }
    hay += ' ' + text;
    let sc = 0;
    if (DATA_HINT.test(hay)) sc += 3;
    if (INSTITUTIONAL.test(hay)) sc -= 2;
    if (new URL(u).search) sc += 1;
    if (richPage) sc += 1;
    return { sc, hay };
  };
  const push = (u, text = '', richPage = false) => {
    if (!u || queued.has(u) || visited.has(u) || DANGEROUS.test(u) || FILE_EXT.test(u) || !sameSite(u, startUrl)) return;
    queued.add(u);
    queue.push({ url: u, ...score(u, text, richPage), i: order++ });
  };
  const pop = objective => {
    let best = -1, bestSc = -Infinity;
    queue.forEach((q, k) => {
      const match = relevance(q.hay, objective);
      const sc = q.sc + (objectives.length > 1 ? 3 * match : match) - Math.max(0, (sections.get(section(q.url)) || 0) - 1);
      if (sc > bestSc || (sc === bestSc && q.i < queue[best].i)) { best = k; bestSc = sc; }
    });
    return queue.splice(best, 1)[0].url;
  };
  const langOf = u => { try { for (const [k, v] of new URL(u).searchParams) if (LANG_QUERY.test(k) && v) return v.toLowerCase().slice(0, 2); } catch {} return ''; };
  const isLanguageLink = (n, text, hreflang, pageLang = '') => {
    if (hreflang || LANG_SWITCH.test(n) || LANG_NAME.test((text || '').trim())) return true;
    const ql = langOf(n), cur = pageLang || langOf(startUrl) || (LANG_SEG.test(startLang) ? startLang.toLowerCase().slice(0, 2) : '');
    if (ql && cur && ql !== cur) return true;
    const seg = new URL(n).pathname.split('/')[1] || '';
    return LANG_SEG.test(seg) && seg.toLowerCase() !== startLang.toLowerCase();
  };
  if (page.url() !== 'about:blank') push(normUrl(page.url()), '', true);
  push(normUrl(startUrl), '', true);
  const hasWork = () => {
    for (let i = queue.length - 1; i >= 0; i--) if (visited.has(queue[i].url)) queue.splice(i, 1);
    return queue.length && !stopReason;
  };
  await runObjectives({ pages: maxPages, steps: maxSteps, ms: maxMs }, objectives, hasWork, async (objective, takeStep, timeLeft) => {
    const url = pop(objective);
    const timeout = ms => Math.max(1, Math.min(ms, timeLeft()));
    if (!(await pause(page, timeLeft)) || stopReason) return;
    visited.add(url);
    pageCount++;
    sections.set(section(url), (sections.get(section(url)) || 0) + 1);
    const u0 = new URL(url);
    const qk = [...u0.searchParams.keys()];
    intent(`view ${u0.pathname}${qk.length ? '?' + qk.map(k => k + '={…}').join('&') : ''}`);
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeout(20000) });
      if (await blocked() || !sameSite(page.url(), startUrl)) return;
      await page.waitForLoadState('networkidle', { timeout: timeout(6000) }).catch(() => {});
      if (!timeLeft() || await blocked()) return;
      const title = (await page.title()).trim() || new URL(url).pathname;
      console.log(`[${pageCount}/${maxPages}] ${resp ? resp.status() : '?'} ${url}`);

      const pageUrl = normUrl(page.url());
      visited.add(pageUrl);
      const forms = await describeForms(page);
      const editable = f => f.fields.filter(x => x.name && !x.hidden && !['submit', 'button', 'image', 'reset'].includes(x.type));
      const rich = forms.some(f => editable(f).length) || (await page.$$eval('table', ts => ts.filter(t => t.rows.length > 2).length)) > 0;
      const pageLang = langOf(page.url()) || String(await page.evaluate(() => document.documentElement.lang || '').catch(() => '')).toLowerCase().slice(0, 2);
      const links = await page.$$eval('a[href]', as => as.map(a => ({ href: a.href, text: (a.innerText || a.title || '').trim().slice(0, 60),
                                                                     hreflang: a.getAttribute('hreflang') || '' })));
      for (const l of links) {
        const n = normUrl(l.href);
        if (n && /^https?:/.test(n) && !visited.has(n) && sameSite(n, startUrl) && !DANGEROUS.test(n + ' ' + l.text) && !FILE_EXT.test(n)
            && !isLanguageLink(n, l.text, l.hreflang, pageLang)) push(n, l.text, rich);
      }

      const candidates = [];
      for (const form of forms) {
        // a form with nothing a person types or picks (only hidden fields and buttons, often action="#") is not an action
        if (form.hasPassword || !editable(form).length) continue;
        const sig = formSignature(form);
        const text = `${form.id} ${form.action} ${form.submits.join(' ')} ${form.fields.map(f => f.name + ' ' + f.label + ' ' + f.placeholder).join(' ')}`;
        const label = `${form.id} ${form.submits.join(' ')}`;
        // GET is not proof of a read (surveys and votes often use GET): a GET form whose button says it sends or saves
        // something is submitted only when it also looks like a search
        const looksSearch = SAFE_FORM.test(`${label} ${form.action}`) || form.fields.some(f => !f.hidden && SEARCH_FIELD.test(f.name));
        const safe = READ_ONLY_ACTION.test(form.action) || (looksSearch && !WRITE_LABEL.test(label)) ||
          (form.method === 'GET' && !WRITE_LABEL.test(label));
        const risky = DANGEROUS.test(text);
        const record = formsSeen.get(sig) || { page: pageUrl, pages: [], page_title: title, method: form.method, action: form.action, id: form.id,
                         submits: form.submits, fields: form.fields.filter(f => !f.hidden).map(f => ({ name: f.name, type: f.type, label: f.label || f.placeholder })),
                         hidden_fields: form.fields.filter(f => f.hidden).map(f => f.name), executed: false };
        if (!record.pages.includes(pageUrl)) record.pages.push(pageUrl);
        formsSeen.set(sig, record);
        if (!risky && (safe || allowWrites) && /^https?:/.test(form.action) && sameSite(form.action, startUrl))
          candidates.push({ form, sig, record, safe, search: safe && looksSearch, text });
      }
      candidates.sort((a, b) => Number(b.safe) - Number(a.safe) || Number(b.search) - Number(a.search) ||
        relevance(b.text, objective) - relevance(a.text, objective));
      const loadedUrl = page.url();
      let loadedNavigation = navigation;
      for (const { form, sig, record, safe } of candidates) {
        if (attempted.has(sig)) continue;
        if (await blocked() || timeLeft() <= PAUSE_MS || !takeStep()) break;
        if (navigation !== loadedNavigation) {
          if (!takeStep() || !(await pause(page, timeLeft)) || stopReason) break;
          intent(`view ${u0.pathname}`);
          await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeout(20000) });
          if (await blocked() || page.url() !== loadedUrl) break;
          loadedNavigation = navigation;
        }
        const current = (await describeForms(page))[form.index];
        if (!current || formSignature(current) !== sig || current.submits.join(' ') !== form.submits.join(' ')) continue;
        attempted.add(sig);
        intent(`form "${form.submits[0] || form.id || 'unnamed'}" ${form.method} ${new URL(form.action).pathname}`, safe ? { effect: 'read' } : {});
        record.executed = await fillAndSubmit(page, form, timeLeft, () => Boolean(stopReason));
        if (!record.executed) attempted.delete(sig);
        if (await blocked()) break;
      }
    } catch (e) {
      console.log(`  error on ${url}: ${e.message.split('\n')[0]}`);
    }
  }, { minMs: PAUSE_MS });
  if (stopReason) console.log(`Stopped exploration: ${stopReason}`);
  const records = [...formsSeen.values()];
  fs.writeFileSync(path.join(outDir, 'forms.json'), JSON.stringify(records, null, 1));
  await context.close();
  await browser.close();
  require('./scrub').scrubRun(outDir);
  const unsubmitted = records.filter(f => !f.executed).length;
  console.log(`Done: ${pageCount} pages, ${records.length} forms (${unsubmitted} forms not submitted, see forms.json) -> ${outDir}`);
})();
