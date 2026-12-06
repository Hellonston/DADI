// DADI explorer: takes the link of a legacy site, walks it on its own and records a HAR + an action log.
// Generic: knows nothing about the site. Safe by default: it does not submit forms that write data.
//
// Usage: node explore.js <url> [outDir] [--max-pages=20] [--login-url=URL] [--allow-writes] [--headed] [--task="text"]
// Optional login: DADI_USER and DADI_PASS as environment variables (never on the command line).
const fs = require('fs');
const path = require('path');
const { INIT } = require('./instrument');

const args = process.argv.slice(2);
const pos = args.filter(a => !a.startsWith('--'));
const opt = (k, d) => { const a = args.find(x => x.startsWith(`--${k}=`)); return a ? a.split('=').slice(1).join('=') : d; };
const startUrl = pos[0];
const outDir = pos[1] || 'capture';
const maxPages = parseInt(opt('max-pages', '20'), 10);
const loginUrl = opt('login-url', null);
const allowWrites = args.includes('--allow-writes');
const headless = !args.includes('--headed');
const tokens = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]+/g) || [];
const taskWords = tokens(opt('task', '') || '');

// Universal safety rules
const DANGEROUS = /logout|log-out|signout|sign-out|salir|cerrar.?sesi|delete|eliminar|borrar|anular|remove|destroy|unsubscribe|desuscrib/i;
const SAFE_FORM = /\b(?:search|buscar|busca|query|filt(?:er|r)\w*|consult\w*|find|lookup)\b/i;
const WRITE_LABEL = /\b(guardar|grabar|save|enviar|send|submit|solicitar|request|crear|create|registrar|register|agregar|add|comprar|buy|pagar|pay|cotizar|reservar|book|suscribir|subscribe|inscribir|postular|apply|confirmar|confirm|aceptar|accept|actualizar|update|modificar|editar|edit|cambiar|change|nuevo|nueva|new|subir|upload|adjuntar|attach)\b/i;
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
const PERSONAL = /\b(?:rut|run|dni|pasaporte|password|correo|email|tel[eé]fono|celular|direcci[oó]n|apellido)\b/i;
const pause = page => page.waitForTimeout(1000 + Math.random() * 2000);

const actionsFile = path.join(outDir, 'actions.jsonl');
const log = a => fs.appendFileSync(actionsFile, JSON.stringify(a) + '\n');
const intent = (text, extra = {}) => log({ kind: 'intent', t: Date.now(), intent: String(text).replace(/\s+/g, ' ').trim(), ...extra });
const formsSeen = [];

function sameSite(u, base) {
  try { const a = new URL(u), b = new URL(base); return a.hostname.split('.').slice(-2).join('.') === b.hostname.split('.').slice(-2).join('.'); }
  catch { return false; }
}
const normUrl = u => { try { const x = new URL(u); x.hash = ''; return x.toString(); } catch { return null; } };
const SUBMIT = 'button[type=submit],input[type=submit],button:not([type]),input[type=image]';

function linkScore(url, link, source, depth, task) {
  const u = new URL(url), from = new URL(source);
  const plain = tokens(link.text), route = tokens(u.pathname);
  const stop = /^(?:la|el|los|las|de|del|por|ante|sin|una?|con|para|the|and|from|with|https|consult\w*|busc\w*|search|list\w*)$/;
  const terms = new Set(task.filter(t => t.length >= 2 && !stop.test(t)).map(t => t.slice(0, 5)));
  const overlap = words => new Set(words.map(t => t.slice(0, 5)).filter(t => terms.has(t))).size;
  const common = u.pathname.split('/').filter(Boolean).findIndex((part, i) => part !== from.pathname.split('/').filter(Boolean)[i]);
  const affinity = u.origin === from.origin ? Math.min(3, common < 0 ? u.pathname.split('/').filter(Boolean).length : common) : 0;
  const contextualQuery = u.search && !link.global && overlap(plain) > 0 ? 7 : 0;
  return 5 * Math.min(3, overlap(plain)) + 2 * Math.min(2, overlap(route)) + 2 * affinity + contextualQuery -
    2 * depth - (link.global ? 8 : 0) +
    (DATA_HINT.test(link.text) ? 2 : 0) - (INSTITUTIONAL.test(link.text) ? 3 : 0);
}

function selectSubmit(form, start, writes = false) {
  const risky = form.fields.some(f => !f.hidden && PERSONAL.test(`${f.type} ${f.name} ${f.label} ${f.placeholder}`.replace(/[_-]+/g, ' ')));
  if (form.hasPassword || (!writes && risky)) return null;
  const candidates = form.buttons.filter(b => sameSite(b.action, start) && /^https?:/.test(b.action) && /^(GET|POST)$/.test(b.method) &&
    (!b.target || b.target === '_self') && !DANGEROUS.test(b.action + ' ' + b.label) &&
    (writes || (SAFE_FORM.test(b.label) && !WRITE_LABEL.test(b.label) && !WRITE_LABEL.test(new URL(b.action).pathname.replace(/[_-]+/g, ' ')))));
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
      const lbl = e.id && document.querySelector(`label[for="${e.id}"]`);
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
             id: f.getAttribute('id') || f.getAttribute('name') || '', fields, submits, buttons, hasPassword: fields.some(x => x.type === 'password') };
  }), SUBMIT);
}

async function fillAndSubmit(page, form, button, blocked, beforeClick) {
  const loc = page.locator('form').nth(form.index);
  const btn = loc.locator(SUBMIT).nth(button.index);
  if (!(await btn.isVisible()) || await blocked()) return false;
  for (const f of form.fields) {
    if (f.hidden || !f.name || ['submit', 'button', 'image', 'reset', 'file', 'password'].includes(f.type)) continue;
    const el = loc.locator(`[name="${f.name.replace(/"/g, '\\"')}"]`).first();
    try {
      if (await blocked()) return false;
      if (f.tag === 'select') {
        const opts = await el.locator('option').evaluateAll(os => os.filter(o => o.value && !o.matches(':disabled')).map(o => ({ value: o.value, text: o.text, selected: o.selected })));
        const value = selectValue(opts);
        if (value != null) await el.selectOption(value, { timeout: 1500 });
      } else if (f.type === 'checkbox' || f.type === 'radio') {
        await el.check({ timeout: 1500 });
      } else if (await el.isVisible()) {
        if (f.type === 'date') {
          const bounds = await el.evaluate(e => ({ value: e.value, min: e.min, max: e.max }));
          await el.fill(recentDate(bounds), { timeout: 1500 });
        } else {
          await el.fill('', { timeout: 1500 });
          await el.pressSequentially(dummyValue(f), { delay: 70, timeout: 1500 });
        }
      }
    } catch { /* field not interactable: skipped */ }
  }
  await pause(page);
  if (await blocked()) return false;
  beforeClick();
  await btn.click({ timeout: 3000 });
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  await pause(page);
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
  const dated = options.length > 1 && options.every(o => /^(?:\d{4}|\d{4}-\d{2}-\d{2})$/.test(o.text.trim()));
  if (!dated) return options[Math.min(1, options.length - 1)]?.value;
  const ordered = [...options].sort((a, b) => b.text.trim().localeCompare(a.text.trim()));
  const today = new Date().toISOString().slice(0, 10);
  const past = ordered.filter(o => o.text.trim() <= today);
  return (past.find(o => !o.selected) || past[0] || ordered.at(-1))?.value;
}

async function selectCalendar(page, blocked, task) {
  const dateWords = /\b(?:fecha|date|calendar\w*|edici[oó]n|ediciones|editions?|histor\w*)\b/i;
  if (!dateWords.test(task)) return false;
  const toggles = page.locator('button:visible,[role=button]:visible,a:visible').filter({ hasText: dateWords, hasNotText: WRITE_LABEL });
  const i = await toggles.evaluateAll((nodes, dangerous) => nodes.findIndex(e => {
    const href = e.getAttribute('href') || '';
    const interactive = /^\s*(?:#|javascript:void\(0\);?)?\s*$/i.test(href);
    const label = (e.innerText || '').trim();
    return label.length > 0 && label.length < 70 && !new RegExp(dangerous, 'i').test(label) &&
      interactive && !e.closest('form') &&
      (e.matches('[aria-haspopup=dialog],[aria-controls]') || e.querySelector('[class*="calendar"],[data-icon="calendar"]'));
  }), DANGEROUS.source);
  if (i === -1 || await blocked()) return false;
  await toggles.nth(i).click({ timeout: 3000 });
  await pause(page);
  if (await blocked()) return false;
  const days = page.locator('.ui-datepicker:visible td[data-year][data-month] a:visible,[role=dialog]:visible button[data-date]:visible:enabled');
  const today = new Date().toISOString().slice(0, 10);
  const choices = await days.evaluateAll(nodes => nodes.map((e, index) => {
    const data = e.closest('td')?.dataset;
    const pad = n => String(n).padStart(2, '0');
    return { index, date: e.dataset.date || (data && `${data.year}-${pad(Number(data.month) + 1)}-${pad(e.textContent.trim())}`) };
  }));
  const selected = choices.filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date || '') && x.date < today).sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!selected) return false;
  intent('filter by calendar date', { effect: 'read', calendar_date: selected.date, page: page.url() });
  await days.nth(selected.index).click({ timeout: 3000 });
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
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
  if (!startUrl) throw new Error('usage: node explore.js <url> [outDir] [--max-pages=20] [--login-url=URL] [--allow-writes] [--headed]');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(actionsFile, '');
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless });
  const context = await browser.newContext({ recordHar: { path: path.join(outDir, 'network.har'), content: 'embed' },
                                             acceptDownloads: false, serviceWorkers: 'block', locale: 'es-CL' });
  await context.exposeBinding('__dadiLog', (_s, a) => log(a));
  await context.addInitScript(INIT);
  const page = await context.newPage();
  let blockedReason = null, allowedFormAction = null, authenticating = !!(process.env.DADI_USER && process.env.DADI_PASS);
  const stop = (reason, url) => {
    if (blockedReason) return;
    blockedReason = reason;
    log({ kind: 'blocked', t: Date.now(), page: url, reason });
    console.log(`Blocked (${reason}): stopping the exploration.`);
  };
  page.on('response', response => {
    if (sameSite(response.url(), startUrl) && [403, 429].includes(response.status())) {
      stop(`HTTP ${response.status()}`, response.url());
    }
  });
  await context.route('**/*', async route => {
    const req = route.request();
    if (blockedReason) return route.abort();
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
  const inspectBlock = async () => {
    if (await page.$(CAPTCHA_SELECTOR).catch(() => null)) stop('captcha', page.url());
    return blockedReason;
  };
  page.on('dialog', d => d.dismiss().catch(() => {}));
  log({ kind: 'start', t: Date.now(), page: startUrl });
  if (authenticating) {
    await login(page, inspectBlock);
    authenticating = false;
  }

  // Priority instead of plain breadth-first: pages with data or forms first, institutional pages last,
  // words of the person's task (--task) count, and no section is explored too deeply before the others.
  const startLang = (new URL(startUrl).pathname.split('/')[1] || '');
  const queue = [], queued = new Set(), visited = new Set(), formsDone = new Set(), sections = new Map();
  const calendarTried = new Set();
  let order = 0;
  const section = u => { const p = new URL(u).pathname.split('/').filter(Boolean); return new URL(u).host + '/' + p.slice(0, 2).join('/'); };
  const push = (u, sc, depth) => {
    if (!u || visited.has(u)) return;
    if (queued.has(u)) {
      const prior = queue.find(q => q.url === u);
      if (prior && sc > prior.sc) Object.assign(prior, { sc, depth });
      return;
    }
    queued.add(u);
    queue.push({ url: u, sc, depth, i: order++ });
  };
  const pop = () => {
    let best = -1, bestSc = -Infinity;
    queue.forEach((q, k) => {
      const sc = q.sc - Math.max(0, (sections.get(section(q.url)) || 0) - 2);
      if (sc > bestSc || (sc === bestSc && q.i < queue[best].i)) { best = k; bestSc = sc; }
    });
    return queue.splice(best, 1)[0];
  };
  const langOf = u => { try { for (const [k, v] of new URL(u).searchParams) if (LANG_QUERY.test(k) && v) return v.toLowerCase().slice(0, 2); } catch {} return ''; };
  const isLanguageLink = (n, text, hreflang, pageLang = '') => {
    if (hreflang || LANG_SWITCH.test(n) || LANG_NAME.test((text || '').trim())) return true;
    const ql = langOf(n), cur = pageLang || langOf(startUrl) || (LANG_SEG.test(startLang) ? startLang.toLowerCase().slice(0, 2) : '');
    if (ql && cur && ql !== cur) return true;
    const seg = new URL(n).pathname.split('/')[1] || '';
    return LANG_SEG.test(seg) && seg.toLowerCase() !== startLang.toLowerCase();
  };
  if (page.url() !== 'about:blank') push(normUrl(page.url()), 100, 0);
  push(normUrl(startUrl), 100, 0);
  while (queue.length && visited.size < maxPages && !blockedReason) {
    const { url, depth } = pop();
    if (!url || visited.has(url) || DANGEROUS.test(url) || FILE_EXT.test(url) || !sameSite(url, startUrl)) continue;
    visited.add(url);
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
        const anchor = link.nth(idx);
        if (u0.search) {
          try {
            await anchor.click({ trial: true, timeout: 1500 });
          } catch (error) {
            if (error.name !== 'TimeoutError' || await inspectBlock()) throw error;
            resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
          }
        }
        if (!resp && !(await inspectBlock())) await anchor.click({ timeout: 3000 });
        await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      } else {
        resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      }
      await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
      const title = (await page.title()).trim() || new URL(url).pathname;
      console.log(`[${visited.size}/${maxPages}] ${resp ? resp.status() : '?'} ${url}`);
      // blocked or challenged: stop here, never retry or work around it
      const status = resp ? resp.status() : 0;
      if (status === 403 || status === 429) stop(`HTTP ${status}`, url);
      if (await inspectBlock()) break;
      await page.mouse.wheel(0, 350);
      await pause(page);
      if (await inspectBlock()) break;

      const forms = await describeForms(page);
      const editable = f => f.fields.filter(x => x.name && !x.hidden && !['submit', 'button', 'image', 'reset'].includes(x.type));
      if (forms.some(f => f.hasPassword) && !authenticating) continue;
      const pageLang = langOf(page.url()) || String(await page.evaluate(() => document.documentElement.lang || '').catch(() => '')).toLowerCase().slice(0, 2);
      const links = await page.$$eval('a[href]:visible', as => as.map(a => ({ href: a.href, text: (a.innerText || a.title || '').trim().slice(0, 120),
        hreflang: a.getAttribute('hreflang') || '', global: !!a.closest('header,nav,footer,[role=navigation]') })));
      for (const l of links) {
        const n = normUrl(l.href);
        if (n && /^https?:/.test(n) && !visited.has(n) && sameSite(n, startUrl) && !DANGEROUS.test(n + ' ' + l.text) && !WRITE_LABEL.test(l.text) && !FILE_EXT.test(n)
            && !isLanguageLink(n, l.text, l.hreflang, pageLang)) push(n, linkScore(n, l, page.url(), depth + 1, taskWords), depth + 1);
      }

      const calendarSurface = new URL(page.url()).pathname;
      if (!calendarTried.size) {
        calendarTried.add(calendarSurface);
        const selected = await selectCalendar(page, inspectBlock, opt('task', ''));
        if (await inspectBlock()) break;
        if (selected) {
          continue;
        }
        calendarTried.delete(calendarSurface);
      }

      for (const form of forms) {
        if (await inspectBlock()) break;
        const sig = `${form.method} ${form.action.split('?')[0]} ${form.fields.map(f => f.name).sort().join(',')}`;
        // a form with nothing a person types or picks (only hidden fields and buttons, often action="#") is not an action
        if (formsDone.has(sig) || form.hasPassword || !editable(form).length) continue;
        formsDone.add(sig);
        const safe = selectSubmit(form, startUrl);
        const button = safe || (allowWrites && selectSubmit(form, startUrl, true));
        const record = { page: url, page_title: title, method: form.method, action: form.action, id: form.id,
                         submits: form.submits, fields: form.fields.filter(f => !f.hidden).map(f => ({ name: f.name, type: f.type, label: f.label || f.placeholder })),
                         hidden_fields: form.fields.filter(f => f.hidden).map(f => f.name), executed: false };
        formsSeen.push(record);
        if (button) {
          try {
            record.executed = await fillAndSubmit(page, form, button, inspectBlock, () => {
              intent(`form "${button.label || form.id || 'unnamed'}" ${button.method} ${new URL(button.action).pathname}`,
                safe ? { effect: 'read', form_method: button.method, form_action: button.action } : {});
              allowedFormAction = button.method === 'POST' ? normUrl(button.action) : null;
            });
            if (record.executed) Object.assign(record, { action: button.action, method: button.method });
          } finally {
            allowedFormAction = null;
          }
        }
        if (await inspectBlock() || page.url() !== url) break;
      }
    } catch (e) {
      console.log(`  error on ${url}: ${e.message.split('\n')[0]}`);
    }
    await page.waitForTimeout(1000 + Math.random() * 2000);   // a person's pace between pages, never a burst
  }
  fs.writeFileSync(path.join(outDir, 'forms.json'), JSON.stringify(formsSeen, null, 1));
  await context.close();
  await browser.close();
  require('./scrub').scrubRun(outDir);
  const writes = formsSeen.filter(f => !f.executed).length;
  console.log(`Done: ${visited.size} pages, ${formsSeen.length} forms (${writes} write forms not submitted, see forms.json) -> ${outDir}`);
}

module.exports = { linkScore, recentDate, selectSubmit, selectValue, tokens };
if (require.main === module) explore().catch(error => { console.error(error); process.exitCode = 1; });
