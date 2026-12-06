// DADI explorer: takes the link of a legacy site, walks it on its own and records a HAR + an action log.
// Generic: knows nothing about the site. Safe by default: it does not submit forms that write data.
//
// Usage: node explore.js <url> [outDir] [--max-pages=20] [--max-steps=N] [--max-seconds=N] [--task="text"] [--actions="a,b"]
// Optional login: DADI_USER and DADI_PASS as environment variables (never on the command line).
const fs = require('fs');
const path = require('path');
const { INIT } = require('./instrument');
const { taskObjectives, relevance, runObjectives, formSignature } = require('./explore-planning');

const args = process.argv.slice(2);
const pos = args.filter(a => !a.startsWith('--'));
const opt = (k, d) => { const a = args.find(x => x.startsWith(`--${k}=`)); return a ? a.split('=').slice(1).join('=') : d; };
const startUrl = pos[0];
const outDir = pos[1] || 'capture';
const explicitActions = opt('actions', '');
const objectives = taskObjectives(opt('task', ''), explicitActions);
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
const tokens = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]+/g) || [];
const taskWords = tokens(opt('task', ''));

// Universal safety rules
const DANGEROUS = /logout|log-out|signout|sign-out|salir|cerrar.?sesi|delete|eliminar|borrar|anular|remove|destroy|unsubscribe|desuscrib/i;
const SAFE_FORM = /\b(?:search|buscar|busca|query|filt(?:er|r)\w*|consult\w*|find|lookup|calcul\w*|simula\w*|estimat\w*)\b/i;
const SEARCH_FIELD = /^(q|query|search|buscar|keywords?|palabras?([_-]?clave)?|term|termino|término)$/i;
const WRITE_LABEL = /\b(guardar|grabar|save|enviar|send|submit|solicitar|request|crear|create|registrar|register|agregar|add|comprar|buy|pagar|pay|cotizar|reservar|book|suscribir|subscribe|inscribir|postular|apply|confirmar|confirm|aceptar|accept|actualizar|update|modificar|editar|edit|cambiar|change|nuevo|nueva|new|subir|upload|adjuntar|attach)\b/i;
// Language switches: the same site again in another language
const LANG_SWITCH = /(update|set|change|switch|select)[_-]?lang(uage)?\b/i;
// a language kept in the query is a switch only when it differs from the page's own language: many portals keep ?lang=es on every link
const LANG_QUERY = /^(languageId|lang|language|locale|lng|hl|culture|idioma)$/i;
const LANG_NAME = /^(english|espa[ñn]ol|spanish|portugu[eê]s|fran[cç]ais|deutsch|italiano|en|es|pt|fr|de|it|eng|esp)$/i;
const LANG_SEG = /^(en|es|pt|fr|de|it|zh|ja|ko|ru|ar|nl)([-_][a-z]{2})?$/i;
// a file, also when a CMS puts an id after the file name (/documents/1/2/report.pdf/uuid?t=...): never opened
const CAPTCHA_SELECTOR = 'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .g-recaptcha, .h-captcha, .cf-turnstile, #challenge-form';
const FILE_EXT = /\.(pdf|zip|rar|7z|exe|msi|dmg|docx?|xlsx?|pptx?|csv|odt|ods|rtf|mp4|mp3|jpg|jpeg|png|gif)(\/|\?|#|$)/i;
const PERSONAL = /\b(?:rut|run|dni|pasaporte|password|correo|email|tel[eé]fono|celular|direcci[oó]n|apellido)\b/i;
const PAUSE_MS = 1000;
async function pause(page, timeLeft) {
  if (timeLeft() <= PAUSE_MS) return false;
  await page.waitForTimeout(Math.min(timeLeft() - 1, PAUSE_MS + Math.random() * 2000));
  return Boolean(timeLeft());
}

const actionsFile = path.join(outDir, 'actions.jsonl');
const log = a => fs.appendFileSync(actionsFile, JSON.stringify(a) + '\n');
const intent = (text, extra = {}) => log({ kind: 'intent', t: Date.now(), intent: String(text).replace(/\s+/g, ' ').trim(), ...extra });
const formsSeen = new Map();

function sameSite(u, base) {
  try { const a = new URL(u), b = new URL(base); return a.hostname.split('.').slice(-2).join('.') === b.hostname.split('.').slice(-2).join('.'); }
  catch { return false; }
}
const normUrl = u => { try { const x = new URL(u); x.hash = ''; return x.toString(); } catch { return null; } };

const SUBMIT = 'button[type=submit],input[type=submit],button:not([type]),input[type=image]';

function taskOverlap(words, task) {
  const stop = /^(?:la|el|los|las|de|del|por|ante|sin|una?|con|para|the|and|from|with|https|consult\w*|busc\w*|search|list\w*)$/;
  const terms = new Set(task.filter(t => t.length >= 2 && !stop.test(t)).map(t => t.slice(0, 5)));
  return new Set(words.map(t => t.slice(0, 5)).filter(t => terms.has(t))).size;
}

function linkScore(url, link, source, depth, task) {
  const u = new URL(url), from = new URL(source);
  const plain = taskOverlap(tokens(link.text), task), route = taskOverlap(tokens(u.pathname), task);
  const common = u.pathname.split('/').filter(Boolean).findIndex((part, i) => part !== from.pathname.split('/').filter(Boolean)[i]);
  const affinity = u.origin === from.origin ? Math.min(3, common < 0 ? u.pathname.split('/').filter(Boolean).length : common) : 0;
  return 5 * Math.min(3, plain) + 2 * Math.min(2, route) + 2 * affinity -
    2 * depth - (link.global ? 8 : 0);
}

function selectSubmit(form, start, writes = false) {
  const risky = form.fields.some(f => !f.hidden && PERSONAL.test(`${f.type} ${f.name} ${f.label} ${f.placeholder}`.replace(/[_-]+/g, ' ')));
  if (form.hasPassword || (!writes && risky)) return null;
  const editable = form.fields.filter(f => f.name && !f.hidden && !['submit', 'button', 'image', 'reset'].includes(f.type));
  const implicit = !form.submitCount && !form.buttons.length && editable.length === 1 && editable[0].type === 'search' &&
    SEARCH_FIELD.test(editable[0].name) && form.method === 'GET';
  const buttons = implicit ? [{ implicit: true, label: 'Search', action: form.action, method: form.method, target: form.target }] : form.buttons;
  const candidates = buttons.filter(b => {
    if (!sameSite(b.action, start) || !/^https?:/.test(b.action) || !/^(GET|POST)$/.test(b.method) ||
        (b.target && b.target !== '_self')) return false;
    let destination;
    try { destination = decodeURI(b.action); } catch { return false; }
    return !DANGEROUS.test(destination + ' ' + b.label) &&
      (writes || (SAFE_FORM.test(b.label) && !WRITE_LABEL.test(b.label) &&
        !WRITE_LABEL.test(new URL(destination).pathname.replace(/[_./-]+/g, ' '))));
  });
  return candidates.length === 1 ? candidates[0] : null;
}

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
  return page.$$eval('form', (forms, selector) => forms.map((f, i) => {
    const fields = [...f.querySelectorAll('input,select,textarea')].map(e => {
      const lbl = e.labels?.[0];
      return { tag: e.tagName.toLowerCase(), type: (e.type || '').toLowerCase(), name: e.name || '', id: e.id || '',
               placeholder: e.placeholder || '', label: lbl ? lbl.innerText.replace(/\s+/g, ' ').trim() : '', hidden: e.type === 'hidden' };
    });
    const label = b => (b.innerText || b.value || b.getAttribute('aria-label') || b.alt || b.name || '').replace(/\s+/g, ' ').trim();
    const submits = [...f.querySelectorAll('button,input[type=submit],input[type=image],input[type=button]')].map(label).filter(Boolean);
    const buttons = [...f.querySelectorAll(selector)].map((b, index) => ({ index, label: label(b),
      action: b.hasAttribute('formaction') ? b.formAction : f.action,
      method: (b.getAttribute('formmethod') || f.method).toUpperCase(),
      target: b.getAttribute('formtarget') || f.target,
      usable: !!b.getClientRects().length && getComputedStyle(b).visibility === 'visible' && !b.matches(':disabled') }))
      .filter(b => b.usable);
    return { index: i, method: (f.getAttribute('method') || 'GET').toUpperCase(), action: new URL(f.getAttribute('action') || '', location.href).href,
             target: f.target, submitCount: f.querySelectorAll(selector).length, id: f.getAttribute('id') || f.getAttribute('name') || '', fields, submits, buttons, hasPassword: fields.some(x => x.type === 'password') };
  }), SUBMIT);
}

async function fillAndSubmit(page, form, button, timeLeft, blocked, beforeSubmit) {
  const timeout = ms => Math.max(1, Math.min(ms, timeLeft()));
  const loc = page.locator('form').nth(form.index);
  const control = button.implicit ? loc.locator('input[type=search]').first() : loc.locator(SUBMIT).nth(button.index);
  if (!(await control.isVisible()) || await blocked()) return false;
  for (const f of form.fields) {
    if (!timeLeft() || await blocked()) return false;
    if (f.hidden || !f.name || ['submit', 'button', 'image', 'reset', 'file', 'password'].includes(f.type)) continue;
    const el = loc.locator('[name="' + f.name.replace(/"/g, '\\"') + '"]').first();
    try {
      if (f.tag === 'select') {
        const options = await el.locator('option').evaluateAll(os => os.filter(o => o.value && !o.matches(':disabled')).map(o => ({ value: o.value, selected: o.selected })));
        const value = selectValue(options);
        if (value != null && timeLeft() && !(await blocked())) await el.selectOption(value, { timeout: timeout(1500) });
      } else if (f.type === 'checkbox' || f.type === 'radio') {
        await el.check({ timeout: timeout(1500) });
      } else if (await el.isVisible()) {
        if (f.type === 'date') {
          const bounds = await el.evaluate(e => ({ value: e.value, min: e.min, max: e.max }));
          if (timeLeft() && !(await blocked())) await el.fill(recentDate(bounds), { timeout: timeout(1500) });
        } else if (['number', 'time', 'datetime-local'].includes(f.type)) {
          await el.fill(dummyValue(f), { timeout: timeout(1500) });
        } else {
          await el.fill('', { timeout: timeout(1500) });
          if (timeLeft() && !(await blocked())) await el.pressSequentially(dummyValue(f), { delay: 70, timeout: timeout(1500) });
        }
      }
    } catch { /* field not interactable: skipped */ }
  }
  if (!(await pause(page, timeLeft)) || await blocked()) return false;
  beforeSubmit();
  if (button.implicit) await control.press('Enter', { timeout: timeout(3000) });
  else await control.click({ timeout: timeout(3000) });
  await page.waitForLoadState('networkidle', { timeout: timeout(6000) }).catch(() => {});
  return true;
}

function recentDate({ value, min, max }, now = new Date()) {
  const prior = new Date(now);
  prior.setUTCDate(prior.getUTCDate() - 1);
  const day = prior.toISOString().slice(0, 10);
  if (value && value <= day) return value;
  return min && day < min ? min : max && day > max ? max : day;
}

function selectValue(options) {
  return (options.find(o => !o.selected) || options[0])?.value;
}

async function selectCalendar(page, blocked, task, takeStep, timeLeft) {
  const toggles = page.locator('button:visible,[role=button]:visible,a:visible').filter({ hasNotText: WRITE_LABEL });
  const candidates = await toggles.evaluateAll(nodes => nodes.flatMap((e, index) => {
    const href = e.getAttribute('href') || '';
    const interactive = /^\s*(?:#|javascript:void\(0\);?)?\s*$/i.test(href);
    const label = (e.getAttribute('aria-label') || e.innerText || '').trim();
    const opensWidget = e.matches('[aria-haspopup],[aria-controls],[aria-expanded]') || e.querySelector('i,svg');
    return label && interactive && opensWidget && !e.closest('form') ? [{ index, label }] : [];
  }));
  const candidate = candidates.filter(c => !DANGEROUS.test(c.label))
    .map(c => ({ ...c, score: taskOverlap(tokens(c.label), task) }))
    .sort((a, b) => b.score - a.score)[0];
  if (!candidate?.score || timeLeft() <= PAUSE_MS || await blocked() || !takeStep()) return false;
  const days = page.locator('table:visible td a:visible,[role=dialog]:visible button:visible:enabled');
  await days.evaluateAll(nodes => { window.__dadiVisibleDays = new WeakSet(nodes); });
  await toggles.nth(candidate.index).click({ timeout: Math.min(3000, timeLeft()) });
  if (!(await pause(page, timeLeft)) || await blocked()) return false;
  const today = new Date().toISOString().slice(0, 10);
  const choices = await days.evaluateAll(nodes => nodes.map((e, index) => {
    if (window.__dadiVisibleDays?.has(e)) return { index };
    const data = e.closest('td')?.dataset;
    const pad = n => String(n).padStart(2, '0');
    return { index, date: e.dataset.date || (data && `${data.year}-${pad(Number(data.month) + 1)}-${pad(e.textContent.trim())}`) };
  }));
  const selected = choices.filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date || '') && x.date < today).sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!selected || !timeLeft() || await blocked()) return false;
  const source = new URL(page.url());
  let observed = false;
  const onRequest = req => {
    const url = new URL(req.url());
    if (observed || req.redirectedFrom() || !req.isNavigationRequest() || req.method() !== 'GET' ||
        url.origin !== source.origin || !url.search || url.search === source.search) return;
    try { if (req.frame() !== page.mainFrame()) return; } catch { return; }
    observed = true;
    intent(candidate.label, { effect: 'read', navigation_action: url.href, page: source.href });
  };
  page.on('request', onRequest);
  try {
    await days.nth(selected.index).click({ timeout: Math.min(3000, timeLeft()) });
    await page.waitForLoadState('networkidle', { timeout: Math.max(1, Math.min(6000, timeLeft())) }).catch(() => {});
  } finally {
    page.off('request', onRequest);
  }
  return observed;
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
  if (await blocked()) return false;
  await pwd.fill(pass);
  if (await blocked()) return false;
  const btn = scope.locator('button[type=submit],input[type=submit],button:not([type])').first();
  await Promise.all([page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {}),
    (await btn.count()) ? btn.click() : pwd.press('Enter')]);
  await page.waitForTimeout(1000);
  console.log('Login submitted. Current page:', page.url());
  return true;
}

async function explore() {
  if (!startUrl) throw new Error('usage: node explore.js <url> [outDir] [--max-pages=20] [--max-steps=N] [--max-seconds=N] [--login-url=URL] [--allow-writes] [--headed] [--task="text"] [--actions="a,b"]');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(actionsFile, '');
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ recordHar: { path: path.join(outDir, 'network.har'), content: 'embed' },
                                             ignoreHTTPSErrors: true, locale: 'es-CL' });
  await context.exposeBinding('__dadiLog', (_s, a) => log(a));
  await context.addInitScript(INIT);
  const page = await context.newPage();
  let navigation = 0;
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigation++; });
  page.on('dialog', d => d.dismiss().catch(() => {}));
  let stopReason, allowedFormAction = null, authenticating = Boolean(process.env.DADI_USER && process.env.DADI_PASS);
  const stop = (reason, url) => {
    if (stopReason) return;
    stopReason = reason;
    log({ kind: 'blocked', t: Date.now(), page: url, reason });
  };
  page.on('response', response => {
    if (sameSite(response.url(), startUrl) && [403, 429].includes(response.status())) {
      stop(`HTTP ${response.status()}`, response.url());
    }
  });
  await context.route('**/*', async route => {
    const req = route.request();
    if (stopReason) return route.abort();
    if (req.isNavigationRequest()) {
      try {
        const frame = req.frame();
        if (frame.page() !== page || (frame === page.mainFrame() && !sameSite(req.url(), startUrl))) {
          return route.abort();
        }
      } catch { return route.abort(); }
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method()) && !(authenticating && sameSite(req.url(), startUrl)) &&
        !(allowedFormAction && req.method() === 'POST' && normUrl(req.url()) === allowedFormAction)) {
      return route.abort();
    }
    return route.continue();
  });
  context.on('page', popup => { if (popup !== page) popup.close().catch(() => {}); });
  const blocked = async () => {
    if (stopReason) return true;
    if (await page.$(CAPTCHA_SELECTOR).catch(() => null)) stop('captcha', page.url());
    return Boolean(stopReason);
  };
  log({ kind: 'start', t: Date.now(), page: startUrl });

  if (authenticating) {
    await login(page, blocked);
    authenticating = false;
  }
  // Priority instead of plain breadth-first: pages with data or forms first, institutional pages last,
  // words of the person's task (--task) count, and no section is explored too deeply before the others.
  const startLang = (new URL(startUrl).pathname.split('/')[1] || '');
  const queue = [], queued = new Map(), visited = new Set(), attempted = new Set(), sections = new Map();
  let order = 0, pageCount = 0, widgetSelected = false;
  const section = u => { const p = new URL(u).pathname.split('/').filter(Boolean); return new URL(u).host + '/' + p.slice(0, 2).join('/'); };
  const push = (u, depth, source, link) => {
    if (!u || visited.has(u) || DANGEROUS.test(u) || FILE_EXT.test(u) || !sameSite(u, startUrl)) return;
    const context = { depth, source, link };
    const prior = queued.get(u);
    if (prior) {
      prior.contexts.push(context);
      return;
    }
    const entry = { url: u, contexts: [context], i: order++ };
    queued.set(u, entry);
    queue.push(entry);
  };
  const pop = objective => {
    let best = -1, bestSc = -Infinity, depth = 0;
    const task = objectives.length === 1 && !explicitActions ? taskWords : objective;
    queue.forEach((q, k) => {
      let sc = -Infinity, candidateDepth = 0;
      for (const c of q.contexts) {
        const rank = c.link ? linkScore(q.url, c.link, c.source, c.depth, task) : 100;
        if (rank > sc) { sc = rank; candidateDepth = c.depth; }
      }
      sc -= Math.max(0, (sections.get(section(q.url)) || 0) - 1);
      if (sc > bestSc || (sc === bestSc && q.i < queue[best].i)) {
        best = k; bestSc = sc; depth = candidateDepth;
      }
    });
    return { url: queue.splice(best, 1)[0].url, depth };
  };
  const langOf = u => { try { for (const [k, v] of new URL(u).searchParams) if (LANG_QUERY.test(k) && v) return v.toLowerCase().slice(0, 2); } catch {} return ''; };
  const isLanguageLink = (n, text, hreflang, pageLang = '') => {
    if (hreflang || LANG_SWITCH.test(n) || LANG_NAME.test((text || '').trim())) return true;
    const ql = langOf(n), cur = pageLang || langOf(startUrl) || (LANG_SEG.test(startLang) ? startLang.toLowerCase().slice(0, 2) : '');
    if (ql && cur && ql !== cur) return true;
    const seg = new URL(n).pathname.split('/')[1] || '';
    return LANG_SEG.test(seg) && seg.toLowerCase() !== startLang.toLowerCase();
  };
  if (page.url() !== 'about:blank') push(normUrl(page.url()), 0);
  push(normUrl(startUrl), 0);
  const hasWork = () => {
    for (let i = queue.length - 1; i >= 0; i--) if (visited.has(queue[i].url)) queue.splice(i, 1);
    return queue.length && !stopReason;
  };
  await runObjectives({ pages: maxPages, steps: maxSteps, ms: maxMs }, objectives, hasWork, async (objective, takeStep, timeLeft) => {
    const { url, depth } = pop(objective);
    const timeout = ms => Math.max(1, Math.min(ms, timeLeft()));
    if (!(await pause(page, timeLeft)) || stopReason) return;
    visited.add(url);
    pageCount++;
    sections.set(section(url), (sections.get(section(url)) || 0) + 1);
    const u0 = new URL(url);
    const qk = [...u0.searchParams.keys()];
    intent(`view ${u0.pathname}${qk.length ? '?' + qk.map(k => k + '={…}').join('&') : ''}`);
    try {
      const link = page.locator('a[href]:visible').filter({ hasNotText: WRITE_LABEL });
      const idx = await link.evaluateAll((links, target) => links.findIndex(a => a.href.split('#')[0] === target &&
          (!a.target || a.target === '_self') && !a.hasAttribute('download')), url).catch(() => -1);
      let resp;
      if (idx >= 0) {
        await link.nth(idx).click({ timeout: timeout(3000) });
        await page.waitForLoadState('domcontentloaded', { timeout: timeout(10000) }).catch(() => {});
      } else {
        resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeout(20000) });
      }
      if (await blocked() || !sameSite(page.url(), startUrl)) return;
      await page.waitForLoadState('networkidle', { timeout: timeout(6000) }).catch(() => {});
      if (!timeLeft() || await blocked()) return;
      await page.mouse.wheel(0, 350);
      const title = (await page.title()).trim() || new URL(url).pathname;
      console.log(`[${pageCount}/${maxPages}] ${resp ? resp.status() : '?'} ${url}`);

      const pageUrl = normUrl(page.url());
      visited.add(pageUrl);
      const forms = await describeForms(page);
      const editable = f => f.fields.filter(x => x.name && !x.hidden && !['submit', 'button', 'image', 'reset'].includes(x.type));
      if (forms.some(f => f.hasPassword)) return;
      const pageLang = langOf(page.url()) || String(await page.evaluate(() => document.documentElement.lang || '').catch(() => '')).toLowerCase().slice(0, 2);
      const links = await page.$$eval('a[href]:visible', as => as.map(a => ({ href: a.href, text: (a.innerText || a.title || '').trim().slice(0, 120),
        hreflang: a.getAttribute('hreflang') || '', global: !!a.closest('header,nav,footer,[role=navigation]') })));
      for (const l of links) {
        const n = normUrl(l.href);
        if (n && /^https?:/.test(n) && !visited.has(n) && sameSite(n, startUrl) && !DANGEROUS.test(n + ' ' + l.text) && !WRITE_LABEL.test(l.text) && !FILE_EXT.test(n)
            && !isLanguageLink(n, l.text, l.hreflang, pageLang)) push(n, depth + 1, page.url(), l);
      }

      if (!widgetSelected) {
        widgetSelected = await selectCalendar(page, blocked, objective, takeStep, timeLeft);
        if (widgetSelected || !timeLeft() || await blocked() || normUrl(page.url()) !== pageUrl) return;
      }
      const candidates = [];
      for (const form of forms) {
        // a form with nothing a person types or picks (only hidden fields and buttons, often action="#") is not an action
        if (form.hasPassword || !editable(form).length) continue;
        const sig = formSignature(form);
        const text = `${form.id} ${form.action} ${form.submits.join(' ')} ${form.fields.map(f => f.name + ' ' + f.label + ' ' + f.placeholder).join(' ')}`;
        const safe = selectSubmit(form, startUrl);
        const button = safe || (allowWrites && selectSubmit(form, startUrl, true));
        const record = formsSeen.get(sig) || { page: pageUrl, pages: [], page_title: title, method: form.method, action: form.action, id: form.id,
                         submits: form.submits, fields: form.fields.filter(f => !f.hidden).map(f => ({ name: f.name, type: f.type, label: f.label || f.placeholder })),
                         hidden_fields: form.fields.filter(f => f.hidden).map(f => f.name), executed: false };
        if (!record.pages.includes(pageUrl)) record.pages.push(pageUrl);
        formsSeen.set(sig, record);
        if (button) candidates.push({ form, sig, record, safe, button, text });
      }
      candidates.sort((a, b) => Number(Boolean(b.safe)) - Number(Boolean(a.safe)) ||
        relevance(b.text, objective) - relevance(a.text, objective));
      const loadedUrl = page.url();
      let loadedNavigation = navigation;
      for (const { form, sig, record, safe, button } of candidates) {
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
        const selected = selectSubmit(current, startUrl, !safe && allowWrites);
        if (JSON.stringify(selected) !== JSON.stringify(button)) continue;
        attempted.add(sig);
        try {
          record.executed = await fillAndSubmit(page, current, selected, timeLeft, blocked, () => {
            intent('form "' + (selected.label || form.id || 'unnamed') + '" ' + selected.method + ' ' + new URL(selected.action).pathname,
              safe ? { effect: 'read', form_method: selected.method, form_action: selected.action } : {});
            allowedFormAction = selected.method === 'POST' ? normUrl(selected.action) : null;
          });
          if (record.executed) Object.assign(record, { action: selected.action, method: selected.method });
          else attempted.delete(sig);
        } finally {
          allowedFormAction = null;
        }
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
}

module.exports = { linkScore, selectSubmit, tokens };
if (require.main === module) explore().catch(error => { console.error(error); process.exitCode = 1; });
