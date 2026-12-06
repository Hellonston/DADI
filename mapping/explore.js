// DADI explorer: takes the link of a legacy site, walks it on its own and records a HAR + an action log.
// Generic: knows nothing about the site. Safe by default: it does not submit forms that write data.
//
// Usage: node explore.js <url> [outDir] [--max-pages=20] [--max-steps=N] [--max-seconds=N] [--task="text"] [--actions="a,b"]
// Optional login: DADI_USER and DADI_PASS as environment variables (never on the command line).
const fs = require('fs');
const path = require('path');
const { INIT } = require('./instrument');
const { taskObjectives, runObjectives, formSignature } = require('./explore-planning');

const limit = (key, value, fallback) => {
  const n = Number(value ?? fallback);
  if (n === Infinity && fallback === Infinity) return n;
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--${key} must be a positive integer`);
  return n;
};
const tokens = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[a-z0-9]+/g) || [];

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
const langOf = u => { try { for (const [k, v] of new URL(u).searchParams) if (LANG_QUERY.test(k) && v) return v.toLowerCase().slice(0, 2); } catch {} return ''; };
function isLanguageLink(n, text, hreflang, pageLang, startUrl) {
  if (hreflang || LANG_SWITCH.test(n) || LANG_NAME.test((text || '').trim())) return true;
  const startLang = (new URL(startUrl).pathname.split('/')[1] || '');
  const ql = langOf(n), cur = pageLang || langOf(startUrl) || (LANG_SEG.test(startLang) ? startLang.toLowerCase().slice(0, 2) : '');
  if (ql && cur && ql !== cur) return true;
  const seg = new URL(n).pathname.split('/')[1] || '';
  return LANG_SEG.test(seg) && seg.toLowerCase() !== startLang.toLowerCase();
}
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

function sameSite(u, base) {
  try { const a = new URL(u), b = new URL(base); return a.hostname.split('.').slice(-2).join('.') === b.hostname.split('.').slice(-2).join('.'); }
  catch { return false; }
}
const normUrl = u => { try { const x = new URL(u); x.hash = ''; return x.toString(); } catch { return null; } };

const SUBMIT = 'button[type=submit],input[type=submit],button:not([type]),input[type=image]';
const POSTBACK = 'a[href^="javascript:__doPostBack(" i],a[onclick^="__doPostBack(" i],button[type=button][onclick^="__doPostBack(" i],input[type=button][onclick^="__doPostBack(" i]';
const CONTROLS = SUBMIT + ',' + POSTBACK;
const FORM_AREAS = 'form,search,[role=search]';
const FIELDS = 'input,select,textarea';
const JS_CONTROLS = 'button,input[type=button],[role=button],a[onclick]';

function taskMatches(words, task) {
  const stop = /^(?:la|el|los|las|de|del|por|ante|sin|una?|con|para|the|and|from|with|https|consult\w*|busc\w*|search|list\w*)$/;
  const terms = new Set(task.filter(t => t.length >= 2 && !stop.test(t)).map(t => t.slice(0, 5)));
  return new Set(words.map(t => t.slice(0, 5)).filter(t => terms.has(t)));
}

const taskOverlap = (words, task) => taskMatches(words, task).size;

function linkScore(url, link, source, depth, task) {
  const u = new URL(url), from = new URL(source);
  const plain = taskOverlap(tokens(link.text), task), route = taskOverlap(tokens(u.pathname), task);
  const common = u.pathname.split('/').filter(Boolean).findIndex((part, i) => part !== from.pathname.split('/').filter(Boolean)[i]);
  const affinity = u.origin === from.origin ? Math.min(3, common < 0 ? u.pathname.split('/').filter(Boolean).length : common) : 0;
  return 5 * Math.min(3, plain) + 2 * Math.min(2, route) + 2 * affinity -
    2 * depth - (link.global ? 8 : 0);
}

function selectSubmit(form, start, writes = false) {
  if (form.virtual || form.scriptedSubmit) return null;
  const risky = form.fields.some(f => !f.hidden && PERSONAL.test(`${f.type} ${f.name} ${f.label} ${f.placeholder}`.replace(/[_-]+/g, ' ')));
  if (form.hasPassword || (!writes && risky)) return null;
  const editable = form.fields.filter(f => f.name && !f.hidden && !['submit', 'button', 'image', 'reset'].includes(f.type));
  const implicit = !form.submitCount && !form.buttons.length && !form.jsButtons?.length &&
    editable.length === 1 && !editable[0].keyHandler && editable[0].type === 'search' &&
    SEARCH_FIELD.test(editable[0].name) && form.method === 'GET';
  const buttons = implicit ? [{ implicit: true, label: 'Search', action: form.action, method: form.method, target: form.target }] : form.buttons;
  const candidates = buttons.filter(b => {
    if (!sameSite(b.action, start) || !/^https?:/.test(b.action) || !/^(GET|POST)$/.test(b.method) ||
        (b.target && b.target !== '_self')) return false;
    let destination;
    try { destination = decodeURI(b.action); } catch { return false; }
    const semanticSearch = b.method === 'GET' && form.search && editable.some(f => f.type === 'search');
    return !DANGEROUS.test(destination + ' ' + b.label) &&
      (writes || ((SAFE_FORM.test(b.label) || semanticSearch) && !WRITE_LABEL.test(b.label) &&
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

function writableSignal(text) {
  const words = text.replace(/([a-z\d])([A-Z])/g,'$1 $2').replace(/[_./-]+/g,' ');
  return WRITE_LABEL.test(words) || DANGEROUS.test(words) || /\b(?:mutation|patch|put)\b/i.test(words);
}

function selectJsSearch(form, current, objective) {
  const target = new URL(form.action), base = new URL(current);
  if (target.origin !== base.origin || target.username || target.password ||
      (form.target && form.target !== '_self') || writableSignal(target.pathname) ||
      form.fields.some(f => ['password','file','textarea'].includes(f.type) ||
        (!f.hidden && PERSONAL.test(`${f.type} ${f.name} ${f.label} ${f.placeholder}`.replace(/[_-]+/g,' '))))) return null;
  const candidates = form.fields.filter(f => f.editable && ['search','text'].includes(f.type) && (f.name || f.id));
  const fieldText = f => `${f.name} ${f.id} ${f.label} ${f.placeholder}`;
  const intentText = `${form.id} ${form.submits.join(' ')} ${candidates.map(fieldText).join(' ')}`;
  if (form.jsButtons.some(b => writableSignal(b.label)) || writableSignal(intentText)) return null;
  const search = f => form.search || f.type === 'search' || SEARCH_FIELD.test(f.name) || SAFE_FORM.test(fieldText(f));
  const click = form.jsButtons.filter(b => SAFE_FORM.test(b.label) && (!b.target || b.target === '_self') && !b.external &&
    (!b.action || (new URL(b.action).origin === base.origin && jsDestination(new URL(b.action)))));
  if (click.length > 1) return null;
  const fields = candidates.filter(f => (search(f) || (click.length === 1 && taskOverlap(tokens(fieldText(f)),objective))) &&
    (click.length === 1 || f.keyHandler || form.scriptedSubmit));
  if (fields.length !== 1) return null;
  const field = fields[0];
  return { action:form.action, method:'GET', js:true, label:click[0]?.label || field.label || field.placeholder || field.name || field.id,
    field:field.index, input:field.name || field.id, ...(click.length ? {index:click[0].index} : {enter:true}) };
}

function jsDestination(url) {
  try {
    const path = decodeURIComponent(url.pathname);
    if (url.username || url.password || writableSignal(path)) return false;
    return ![...url.searchParams].some(([key,value]) =>
      /^(?:_?method|action|command|cmd|operation|op)$/i.test(key) && writableSignal(value) ||
      /^(?:query|operationName)$/i.test(key) && /^\s*mutation\b/i.test(value));
  } catch { return false; }
}

function matchingQuery(url, value) {
  const matches = [...url.searchParams].filter(([,item]) => item === value);
  return matches.length === 1 && url.searchParams.getAll(matches[0][0]).length === 1 ? matches[0][0] : null;
}

function mutationResponse(body, mime) {
  if (/json/i.test(mime)) {
    try {
      const data = JSON.parse(body);
      return data && typeof data === 'object' && Object.entries(data).some(([key,value]) =>
        /^(?:created|updated|deleted|inserted|saved|modified|mutated)$/i.test(key) && (value === true || Number.isInteger(value) && value > 0) ||
        /^(?:status|effect|operation)$/i.test(key) && typeof value === 'string' &&
          /^(?:created|updated|deleted|inserted|saved|modified|mutation|write)$/i.test(value));
    } catch { return false; }
  }
  return /html/i.test(mime) &&
    /<(?:title|h1)[^>]*>[^<]{0,100}\b(?:successfully (?:created|updated|deleted|saved)|(?:created|updated|deleted|saved) successfully)\b/i.test(body);
}

function challengeResponse(html) {
  return /<(?:title|h1)[^>]*>[^<]{0,120}\b(?:captcha|just a moment|verify (?:that )?you are human|access denied|too many requests)\b/i.test(html) ||
    /<(?:form|div|iframe)\b[^>]*\b(?:g-recaptcha|h-captcha|cf-turnstile|challenge-form|recaptcha|hcaptcha)\b/i.test(html);
}

async function describeForms(page) {
  return page.$$eval(FORM_AREAS, (forms, selector) => forms.flatMap((f, i) => {
    const virtual = f.tagName !== 'FORM';
    if ((virtual && (f.closest('form') || f.querySelector('form')))) return [];
    const visible = b => !!b.getClientRects().length && getComputedStyle(b).visibility === 'visible' &&
      !b.matches(':disabled,[aria-disabled=true]');
    const referenced = (node, attr) => (node.getAttribute(attr) || '').split(/\s+/)
      .filter(Boolean).map(id => document.getElementById(id)).filter(e => e && visible(e));
    const visibleText = nodes => nodes.map(e => e.innerText?.trim()).filter(Boolean).join(' ');
    const inputs = [...f.querySelectorAll(selector.fields)];
    const textFields = inputs.filter(e => ['text','search','number'].includes(e.type) && visible(e) && !e.readOnly);
    const exampleCue = /\b(?:e\.\s*g\.|for example|examples?|p\.\s*ej\.|por ejemplo|ejemplos?)\s*[:,]?\s*/i;
    const exampleTail = text => {
      const tail = text.split(exampleCue)[1]?.trim().replace(/\)$/, '').trim();
      return tail && !/\b(?:or|and|to get|such as|u|para)\b/i.test(tail) ? tail : '';
    };
    const examplesIn = node => {
      if (!node || !visible(node) || !exampleCue.test(node.innerText) && !/^\s*try\b/i.test(node.innerText)) return [];
      const cue = node.innerText.match(exampleCue) || node.innerText.match(/^\s*try\b/i);
      const beforeCueEnd = cue.index + cue[0].length;
      const marked = [...node.querySelectorAll('code,samp,kbd,strong,b,em')].filter(visible)
        .map(element => element.innerText.trim())
        .filter(text => text && node.innerText.indexOf(text) >= beforeCueEnd);
      if (marked.length) return marked;
      return [exampleTail(node.innerText)];
    };
    const adjacentHelp = [];
    const heading = f.previousElementSibling;
    if (textFields.length === 1) {
      for (let node = f.nextElementSibling; node?.matches('p,small,aside') && !node.querySelector(selector.fields);
        node = node.nextElementSibling) {
        if (visible(node) && node.innerText.trim()) {
          adjacentHelp.push(node);
          break;
        }
      }
    }
    const fields = inputs.map((e,index) => {
      const labels = [...(e.labels || [])].filter(visible);
      const descriptions = referenced(e,'aria-describedby');
      const examples = [exampleTail(e.placeholder || ''), ...labels.flatMap(examplesIn), ...descriptions.flatMap(examplesIn),
        ...(textFields[0] === e ? adjacentHelp.flatMap(examplesIn) : [])]
        .filter(Boolean).map(value => value.replace(/\s+/g,' '));
      return { index, tag: e.tagName.toLowerCase(), type: (e.type || '').toLowerCase(), name: e.name || '', id: e.id || '',
               placeholder: e.placeholder || '', label: e.labels?.[0]?.innerText.replace(/\s+/g, ' ').trim() ?? e.getAttribute('aria-label') ?? '',
               associatedLabel: visibleText([...labels,...referenced(e,'aria-labelledby')]),
               hidden: e.type === 'hidden',
               help: visibleText(descriptions),
               value: e.value, min: e.min, max: e.max,
               options: e.tagName === 'SELECT' ? [...e.options].filter(o => o.value && !o.matches(':disabled')).map(o => ({ value:o.value, selected:o.selected })) : [],
               suggestions: [...(e.list?.options || [])].filter(o => !o.disabled).map(o => o.value),
               examples: [...new Set(examples)],
               keyHandler: !!(e.onkeydown || e.onkeypress || e.onkeyup),
               editable: !e.matches('[readonly]') && visible(e) };
    });
    const label = b => [b.innerText, b.value, b.getAttribute('aria-label'), b.alt, b.title, b.name].map(s => s?.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
    const protocol = ['__VIEWSTATE','__EVENTTARGET','__EVENTARGUMENT'].every(name => f.elements?.namedItem(name)?.type === 'hidden');
    const controls = [...f.querySelectorAll(selector.all)];
    const buttons = controls.map((b, index) => ({ index, label: label(b),
      action: b.hasAttribute('formaction') ? b.formAction : f.action,
      method: (b.getAttribute('formmethod') || f.method).toUpperCase(),
      target: b.getAttribute('formtarget') || f.target,
      postback: !b.matches(selector.native),
      customClick: b.matches(selector.native) && !!b.onclick,
      usable: !!b.getClientRects().length && getComputedStyle(b).visibility === 'visible' && !b.matches(':disabled') }))
      .filter(b => b.usable && !b.customClick && (!b.postback || (protocol && b.method === 'POST')));
    const scriptedSubmit = !!f.onsubmit && /^\s*(?:#|$)/.test(f.getAttribute('action') || '');
    const jsButtons = [...f.querySelectorAll(selector.js)].map((b,index) => ({
      index,label:label(b),target:b.getAttribute('formtarget') || b.target || '',
      action:b.hasAttribute('formaction') ? b.formAction : '',
      external:b.tagName === 'A' && !/^\s*(?:#|javascript:|$)/i.test(b.getAttribute('href') || ''),
      visible:visible(b), native:b.matches(selector.native),
      handler:!!b.onclick, postback:b.matches(selector.postback),
    })).filter(b => b.visible && !b.postback && (b.handler || !b.native || scriptedSubmit));
    return { index: i, virtual, scriptedSubmit, jsButtons,
             method: (f.getAttribute('method') || 'GET').toUpperCase(), action: new URL(f.getAttribute('action') || '', location.href).href,
             target: f.target, submitCount: controls.length, id: f.getAttribute('id') || f.getAttribute('name') || '',
             search: f.matches('[role=search]') || !!f.closest('search,[role=search]'),
             context: [f.getAttribute('aria-label'), visibleText(referenced(f,'aria-labelledby')),
               visibleText(referenced(f,'aria-describedby')),visibleText(adjacentHelp),
               heading?.matches('h1,h2,h3,h4,h5,h6,[role=heading]') && visible(heading) ? heading.innerText.trim() : '']
               .filter(Boolean).join(' '),
             fields, submits: [...new Set([...f.querySelectorAll(selector.all + ',button,input[type=button]')].map(label).filter(Boolean))],
             buttons, hasPassword: fields.some(x => x.type === 'password') };
  }), {all:CONTROLS,native:SUBMIT,fields:FIELDS,js:JS_CONTROLS,postback:POSTBACK});
}

const searchValue = value => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u.test(value);

function* linkedValues(button, field, links) {
  const target = new URL(button.action);
  for (const {href} of links) {
    let url;
    try { url = new URL(href); } catch { continue; }
    if (url.origin !== target.origin || url.pathname !== target.pathname) continue;
    const values = url.searchParams.getAll(field.name);
    if (values.length === 1 && searchValue(values[0])) yield values[0];
  }
}

function searchFields(form) {
  return form.fields.filter(f => f.editable && f.name && form.fields.filter(other => other.name === f.name).length === 1 &&
    ['select-one','date','search','text','number'].includes(f.type));
}

function selectSearchForms(candidates, objective) {
  const ranked = candidates.map(candidate => {
    const {form,button} = candidate;
    const fields = form.fields.filter(f => f.editable && ['search','text','number','date','select-one'].includes(f.type));
    const text = [button.label, form.context, ...fields.flatMap(f => [f.name,f.label,f.associatedLabel,f.placeholder,f.help])]
      .filter(Boolean).join(' ').replace(/([a-z\d])([A-Z])/g,'$1 $2');
    const topics = taskMatches(tokens(text), objective);
    const simple = fields.length === 1 && ['search','text'].includes(fields[0].type);
    const semantic = SAFE_FORM.test(button.label) || form.search || fields.some(f => f.type === 'search');
    return {candidate:{...candidate,taskRelevant:topics.size > 0}, topics, score:[topics.size, Number(simple), Number(semantic),
      Number(fields.some(f => f.help || f.examples?.some(searchValue)) || Boolean(form.context))]};
  });
  const compare = (a,b) => {
    for (let i = 0; i < a.score.length; i++) if (a.score[i] !== b.score[i]) return b.score[i] - a.score[i];
    return 0;
  };
  const topics = new Set(ranked.flatMap(r => [...r.topics]));
  const winners = new Set();
  for (const topic of topics.size ? topics : [null]) {
    const group = ranked.filter(r => topic === null || r.topics.has(topic)).sort(compare);
    if (group.length && (group.length === 1 || compare(group[0],group[1]))) winners.add(group[0]);
  }
  return [...winners].sort(compare).map(r => r.candidate);
}

function initialSearch(form, button, links) {
  return Object.fromEntries(searchFields(form).flatMap(f => {
    const linked = linkedValues(button,f,links).next().value;
    const value = f.type === 'select-one' ? selectValue(f.options) : f.type === 'date' ? recentDate(f) :
      (searchValue(f.value) ? f.value : linked ?? f.suggestions.find(searchValue) ?? f.examples?.find(searchValue));
    return value === undefined ? [] : [[f.name,value]];
  }));
}

function adjacentDate(value, { min, max }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const day = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(+day)) return;
  const ceiling = new Date().toISOString().slice(0,10);
  for (const offset of [-1,1]) {
    const other = new Date(+day + offset * 86400000).toISOString().slice(0,10);
    if ((!min || other >= min) && (!max || other <= max) && other < ceiling) return other;
  }
}

function otherSearchValue(form, button, first, {links = [], cells = []} = {}, {onlyLinks = false} = {}) {
  const fields = searchFields(form).filter(f => Object.hasOwn(first,f.name));
  const distinct = (f,value) => searchValue(value) && value !== first[f.name];
  const find = valueFor => {
    for (const f of fields) {
      const other = valueFor(f);
      if (distinct(f,other)) return {...first,[f.name]:other};
    }
  };
  const shape = value => value.replace(/\d/g,'9').replace(/[A-Z]/g,'A').replace(/[a-z]/g,'a');
  const resultValue = f => {
    if (!['text','search','number'].includes(f.type)) return;
    const like = value => distinct(f,value) && shape(value) === shape(first[f.name]);
    for (const v of linkedValues(button,f,links)) if (like(v)) return v;
    if (onlyLinks || !/^(?=.*\d)[A-Za-z\d_.-]+$/.test(first[f.name])) return;
    const terms = tokens(f.name + ' ' + f.label).filter(word => word.length >= 3 && !SAFE_FORM.test(word));
    return cells.find(({heading,value}) => like(value) && terms.some(word => tokens(heading).includes(word)))?.value;
  };
  return (!onlyLinks && find(f => f.options.find(o => distinct(f,o.value))?.value)) ||
    find(resultValue) || (!onlyLinks && (find(f => f.suggestions.find(v => distinct(f,v))) ||
      find(f => f.examples?.find(v => distinct(f,v))) ||
      find(f => f.type === 'date' ? adjacentDate(first[f.name],f) : undefined))) || undefined;
}

async function resultEvidence(frame) {
  return frame.evaluate(() => {
    const links = [...document.querySelectorAll('a[href]')].filter(a => a.getClientRects().length)
      .slice(0,2000).map(a => ({href:a.href}));
    const cells = [];
    for (const table of document.querySelectorAll('table')) {
      const headers = [...(table.tHead?.rows[0]?.cells ?? table.rows[0]?.cells ?? [])];
      if (!headers.length || !headers.every(cell => cell.tagName === 'TH' && cell.colSpan === 1)) continue;
      for (const row of [...table.rows].slice(1,100)) {
        if (row.cells.length !== headers.length || [...row.cells].some(cell => cell.colSpan !== 1)) continue;
        for (let i = 0; i < row.cells.length; i++) {
          const cell = row.cells[i];
          if (cell.getClientRects().length) cells.push({heading:headers[i].innerText.trim(),value:cell.innerText.trim()});
        }
      }
    }
    return {links,cells};
  });
}

function observedValues(response, values) {
  if (!response.ok()) return false;
  const request = response.request();
  const wire = request.method() === 'GET' ? new URL(request.url()).searchParams :
    request.headers()['content-type']?.startsWith('application/x-www-form-urlencoded') ?
      new URLSearchParams(request.postData() ?? '') : null;
  return wire && Object.entries(values).every(([name,value]) =>
    wire.getAll(name).length === 1 && wire.get(name) === value);
}

async function fillAndSubmit(page, frame, form, button, timeLeft, blocked, beforeSubmit, values) {
  const timeout = ms => Math.max(1, Math.min(ms, timeLeft()));
  const loc = frame.locator(FORM_AREAS).nth(form.index);
  const control = button.implicit ? loc.locator('input[type=search]').first() : loc.locator(CONTROLS).nth(button.index);
  if (!(await control.isVisible()) || await blocked()) return false;
  for (const f of form.fields) {
    if (!timeLeft() || await blocked()) return false;
    if (f.hidden || !f.name || ['submit', 'button', 'image', 'reset', 'file', 'password'].includes(f.type) ||
        (values && !Object.hasOwn(values,f.name))) continue;
    const el = loc.locator('[name="' + f.name.replace(/"/g, '\\"') + '"]').first();
    try {
      if (values) {
        const value = values[f.name];
        if (!f.editable || !await el.isVisible()) return false;
        if (f.tag === 'select') await el.selectOption(value,{timeout:timeout(1500)});
        else if (f.value !== value) await el.fill(value,{timeout:timeout(1500)});
        if (await el.inputValue() !== value) return false;
      } else if (f.tag === 'select') {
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
          if (timeLeft() && !(await blocked())) await el.pressSequentially(dummyValue(f), { delay: 70, timeout: timeout(4000) });
        }
      }
    } catch { if (values) return false; }
  }
  if (values && await loc.evaluate(f => f.matches(':invalid'))) return false;
  if (!(await pause(page, timeLeft)) || await blocked()) return false;
  const target = new URL(button.action);
  const response = page.waitForResponse(res => {
    const request = res.request();
    const url = new URL(request.url());
    return request.frame() === frame && request.method() === button.method &&
      (button.method === 'POST' ? normUrl(url.href) === normUrl(target.href) :
        url.origin === target.origin && url.pathname === target.pathname);
  }, {timeout:timeout(4500)}).catch(() => null);
  beforeSubmit();
  if (button.implicit) await control.press('Enter', { timeout: timeout(3000) });
  else await control.click({ timeout: timeout(3000) });
  const observed = await response;
  if (!observed) return false;
  await frame.waitForLoadState('networkidle', { timeout: timeout(6000) }).catch(() => {});
  return observed;
}

async function triggerJsSearch(page, frame, form, button, timeLeft, blocked, active) {
  const timeout = ms => Math.max(1,Math.min(ms,timeLeft()));
  const loc = frame.locator(FORM_AREAS).nth(form.index);
  const field = loc.locator(FIELDS).nth(button.field);
  const control = button.enter ? field : loc.locator(JS_CONTROLS).nth(button.index);
  if (!await control.isVisible() || !await field.isVisible() || await blocked()) return null;
  if (await field.inputValue() !== active.value)
    await field.fill(active.value,{timeout:timeout(1500)});
  if (await field.inputValue() !== active.value || await field.evaluate(e => e.matches(':invalid')) ||
      !(await pause(page,timeLeft)) || await blocked()) return null;
  const response = page.waitForResponse(res => active.request === res.request(),
    {timeout:timeout(5000)}).catch(() => null);
  active.armed = true;
  if (button.enter) await control.press('Enter',{timeout:timeout(3000)});
  else await control.click({timeout:timeout(3000)});
  const observed = await response;
  if (!observed?.ok() || await blocked()) return null;
  await frame.waitForLoadState('networkidle',{timeout:timeout(2000)}).catch(() => {});
  return await blocked() ? null : observed;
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

async function selectCalendar(page, blocked, task, takeStep, timeLeft, intent) {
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
    return { index, date: e.querySelector('time[datetime]')?.dateTime || e.dataset.date };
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

async function login(page, blocked, startUrl, loginUrl, intent, say) {
  const user = process.env.DADI_USER, pass = process.env.DADI_PASS;
  if (!user || !pass) return false;
  await page.goto(loginUrl || startUrl, { waitUntil: 'domcontentloaded' });
  if (await blocked()) return false;
  const pwd = page.locator('input[type=password]').first();
  if (!(await pwd.count())) { say('No password field found; continuing without login.'); return false; }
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
  say('Login submitted. Current page: ' + page.url());
  return true;
}

async function explore({url:startUrl, outDir = 'capture', task = '', actions:explicitActions = '',
  loginUrl, allowWrites = false, headed = false, log:say = console.log, ...options}, playwright) {
  if (!startUrl) throw new Error('usage: node explore.js <url> [outDir] [--max-pages=20] [--max-steps=N] [--max-seconds=N] [--login-url=URL] [--allow-writes] [--headed] [--task="text"] [--actions="a,b"]');
  const objectives = taskObjectives(task, explicitActions);
  const taskWords = tokens(task);
  const maxPages = limit('max-pages',options.maxPages,20);
  const maxSteps = limit('max-steps',options.maxSteps,objectives.length > 1 ? 4 * maxPages : Infinity);
  const maxMs = 1000 * limit('max-seconds',options.maxSeconds,objectives.length > 1 ? 30 * maxPages : Infinity);
  const actionsFile = path.join(outDir, 'actions.jsonl');
  const log = a => fs.appendFileSync(actionsFile, JSON.stringify(a) + '\n');
  const intent = (text, extra = {}) => log({ kind: 'intent', t: Date.now(), intent: String(text).replace(/\s+/g, ' ').trim(), ...extra });
  const formsSeen = new Map();
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(actionsFile, '');
  const { chromium } = playwright ?? require('playwright');
  const browser = await chromium.launch({ headless: !headed });
  try {
  const context = await browser.newContext({ recordHar: { path: path.join(outDir, 'network.har'), content: 'embed' },
                                             ignoreHTTPSErrors: true, locale: 'es-CL', serviceWorkers:'block' });
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.exposeBinding('__dadiLog', (_s, a) => log(a));
  await context.addInitScript(INIT);
  const page = await context.newPage();
  const navigations = new WeakMap();
  const scriptedFrames = new WeakSet();
  const origin = (url) => { try { return new URL(url).origin; } catch { return null; } };
  const sameOriginFrame = frame => !!frame && (frame === page.mainFrame() ||
    (origin(frame.url()) === origin(page.url()) && sameOriginFrame(frame.parentFrame())));
  page.on('framenavigated', frame => navigations.set(frame, (navigations.get(frame) || 0) + 1));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  let stopReason, allowedFormAction = null, jsSearch = null, authenticating = Boolean(process.env.DADI_USER && process.env.DADI_PASS);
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
    if (!jsSearch && !jsDestination(new URL(req.url()))) {
      let frame;
      try { frame = req.frame(); } catch {}
      if (scriptedFrames.has(frame)) {
        const url = new URL(req.url());
        stop('blocked potential write after JavaScript search',url.origin + url.pathname);
        return route.abort();
      }
    }
    if (jsSearch) {
      const active = jsSearch;
      const url = new URL(req.url());
      const stopJS = reason => {
        stop(reason,url.origin + url.pathname);
        return route.abort();
      };
      if (!['GET','HEAD','OPTIONS'].includes(req.method()) || !jsDestination(url) ||
          ['x-http-method-override','x-method-override','x-http-method'].some(name =>
            req.headers()[name] && !['GET','HEAD','OPTIONS'].includes(req.headers()[name].trim().toUpperCase())))
        return stopJS('blocked potential write during JavaScript search');
      if (['document','xhr','fetch','eventsource','websocket','ping','other'].includes(req.resourceType())) {
        let frame;
        try { frame = req.frame(); } catch { return route.abort(); }
        if (!active.armed || frame !== active.frame || req.method() !== 'GET' || url.origin !== active.origin ||
            !matchingQuery(url,active.value) || active.request) return route.abort();
        active.request = req;
        intent('form "' + active.label + '" GET ' + url.pathname,
          {effect:'read',form_method:'GET',form_action:url.origin + url.pathname});
        try {
          const result = await route.fetch({maxRedirects:0,timeout:active.timeout()});
          const mime = result.headers()['content-type'] || '';
          if ([401,403,429].includes(result.status())) return stopJS('HTTP ' + result.status());
          if (result.status() >= 300 && result.status() < 400) return route.abort();
          const body = /json|html/i.test(mime) ? await result.text() : '';
          if (result.headers()['cf-mitigated'] === 'challenge' || (/html/i.test(mime) && challengeResponse(body)))
            return stopJS('challenge during JavaScript search');
          if (result.status() === 201 || (body && mutationResponse(body,mime)))
            return stopJS('mutation-like response during JavaScript search');
          if (stopReason) return route.abort();
          return route.fulfill({response:result});
        } catch { return route.abort(); }
      }
      return route.abort();
    }
    if (req.isNavigationRequest()) {
      try {
        const frame = req.frame();
        if (frame.page() !== page || (frame === page.mainFrame() && !sameSite(req.url(), startUrl))) {
          return route.abort();
        }
      } catch { return route.abort(); }
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method()) && !(authenticating && sameSite(req.url(), startUrl))) {
      try {
        if (!allowedFormAction || req.method() !== 'POST' || normUrl(req.url()) !== allowedFormAction.url) return route.abort();
        // The destination may be a cross-document navigation; the initiating frame is fixed at selection.
        if (req.frame() !== allowedFormAction.frame) return route.abort();
      } catch { return route.abort(); }
      allowedFormAction = null;
    }
    return route.continue();
  });
  context.on('page', popup => { if (popup !== page) popup.close().catch(() => {}); });
  const blocked = async () => {
    if (stopReason) return true;
    for (const frame of page.frames().filter(sameOriginFrame)) {
      if (await frame.$(CAPTCHA_SELECTOR).catch(() => null)) stop('captcha', frame.url());
    }
    return Boolean(stopReason);
  };
  log({ kind: 'start', t: Date.now(), page: startUrl });

  let loggedIn = false;
  if (authenticating) {
    loggedIn = await login(page, blocked, startUrl, loginUrl, intent, say) ?? false;
    authenticating = false;
  }
  // Priority instead of plain breadth-first: pages with data or forms first, institutional pages last,
  // words of the person's task (--task) count, and no section is explored too deeply before the others.
  const queue = [], queued = new Map(), visited = new Set(), attempted = new Set(), sections = new Map();
  const pendingSearches = new Map();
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
      say(`[${pageCount}/${maxPages}] ${resp ? resp.status() : '?'} ${url}`);

      const pageUrl = normUrl(page.url());
      visited.add(pageUrl);
      const surfaces = [];
      for (const frame of page.frames().filter(sameOriginFrame)) {
        if (frame !== page.mainFrame() && !await frame.frameElement().then(el => el.isVisible()).catch(() => false)) continue;
        const forms = await describeForms(frame).catch(() => []);
        if (forms.some(f => f.hasPassword)) {
          if (frame === page.mainFrame()) return;
          continue;
        }
        surfaces.push({frame,forms});
      }
      const editable = f => f.fields.filter(x => x.name && !x.hidden && !['submit', 'button', 'image', 'reset'].includes(x.type));
      const pageLang = langOf(page.url()) || String(await page.evaluate(() => document.documentElement.lang || '').catch(() => '')).toLowerCase().slice(0, 2);
      const links = (await Promise.all(surfaces.map(({frame}) => frame.$$eval('a[href]:visible', as => as.map(a => ({
        href: a.href, text: (a.innerText || a.title || '').trim().slice(0, 120),
        hreflang: a.getAttribute('hreflang') || '', global: !!a.closest('header,nav,footer,[role=navigation]')
      }))).catch(() => [])))).flat();
      for (const l of links) {
        const n = normUrl(l.href);
        if (n && /^https?:/.test(n) && !visited.has(n) && sameSite(n, startUrl) && !DANGEROUS.test(n + ' ' + l.text) && !WRITE_LABEL.test(l.text) && !FILE_EXT.test(n)
            && !isLanguageLink(n, l.text, l.hreflang, pageLang, startUrl)) push(n, depth + 1, page.url(), l);
      }

      if (!widgetSelected) {
        widgetSelected = await selectCalendar(page, blocked, objective, takeStep, timeLeft, intent);
        if (widgetSelected || !timeLeft() || await blocked() || normUrl(page.url()) !== pageUrl) return;
      }
      const candidates = [];
      for (const {frame,forms} of surfaces) for (const form of forms) {
        const js = selectJsSearch(form,frame.url(),objective);
        if (form.hasPassword || (!js && (form.virtual || !editable(form).length))) continue;
        const sig = formSignature(form);
        const text = `${form.id} ${form.action} ${form.submits.join(' ')} ${form.fields.map(f => f.name + ' ' + f.label + ' ' + f.placeholder).join(' ')}`;
        const safe = selectSubmit(form, startUrl) || js;
        const button = safe || (allowWrites && selectSubmit(form, startUrl, true));
        const record = formsSeen.get(sig) || { page: pageUrl, pages: [], page_title: title, method: form.method, action: form.action, id: form.id,
                         submits: form.submits, fields: form.fields.filter(f => !f.hidden).map(f => ({ name: f.name, type: f.type, label: f.label || f.placeholder })),
                         hidden_fields: form.fields.filter(f => f.hidden).map(f => f.name), executed: false };
        if (!record.pages.includes(pageUrl)) record.pages.push(pageUrl);
        formsSeen.set(sig, record);
        if (button && (frame === page.mainFrame() || origin(button.action) === origin(page.url())))
          candidates.push({ frame, form, sig, record, safe, button, text, loadedUrl: frame.url(), loadedNavigation: navigations.get(frame) });
      }
      const ready = candidates.flatMap(candidate => {
        const {form,button,safe,loadedUrl} = candidate;
        const field = button.js && form.fields.find(f => f.index === button.field);
        const searchForm = field ? {...form,fields:[{...field,name:button.input}]} : form;
        const first = safe ? initialSearch(searchForm,button,[{href:loadedUrl},...links]) : null;
        const grounded = field ? Boolean(first[button.input]) : !safe || !searchFields(searchForm).length || Object.keys(first).length;
        return grounded || attempted.has(candidate.sig) ? [{...candidate,first,field}] : [];
      });
      const selectedForms = selectSearchForms(ready.filter(c => c.safe), objective);
      const submit = async ({frame, form, sig, record, safe, button, loadedUrl}, values, reload) => {
        if (frame.isDetached() || !sameOriginFrame(frame) || await blocked() || timeLeft() <= PAUSE_MS ||
            !takeStep(reload ? 2 : 1)) return null;
        if (reload) {
          if (!(await pause(page,timeLeft)) || stopReason) return null;
          intent(`view ${new URL(loadedUrl).pathname}`);
          await frame.goto(loadedUrl,{waitUntil:'domcontentloaded',timeout:timeout(20000)});
          if (await blocked() || frame.url() !== loadedUrl || !sameOriginFrame(frame)) return null;
        }
        const current = (await describeForms(frame).catch(() => [])).find(area => area.index === form.index);
        if (!current || formSignature(current) !== sig || current.submits.join(' ') !== form.submits.join(' ')) return null;
        const selected = button.js ? selectJsSearch(current,frame.url(),objective) : selectSubmit(current,startUrl,!safe && allowWrites);
        if (JSON.stringify(selected) !== JSON.stringify(button)) return null;
        try {
          if (selected.js) {
            scriptedFrames.add(frame);
            jsSearch = {frame,origin:origin(frame.url()),label:selected.label,value:values[selected.input],
              timeout:() => timeout(4000)};
            const response = await triggerJsSearch(page,frame,current,selected,timeLeft,blocked,jsSearch);
            attempted.add(sig);
            if (response && !stopReason) {
              const u = new URL(response.url());
              Object.assign(record,{executed:true,action:u.origin + u.pathname,method:'GET'});
            }
            return response;
          }
          const response = await fillAndSubmit(page,frame,current,selected,timeLeft,blocked,() => {
            intent('form "' + (selected.label || form.id || 'unnamed') + '" ' + selected.method + ' ' + new URL(selected.action).pathname,
              safe ? {effect:'read',form_method:selected.method,form_action:selected.action} : {});
            allowedFormAction = selected.method === 'POST' ? {url:normUrl(selected.action),frame} : null;
          }, values);
          if (response) {
            attempted.add(sig);
            Object.assign(record,{executed:true,action:selected.action,method:selected.method});
          }
          return response;
        } finally {
          jsSearch = null;
          allowedFormAction = null;
        }
      };
      for (const candidate of [...selectedForms,...ready.filter(c => !c.safe)]) {
        const {frame, form, sig, safe, button, text, loadedUrl, loadedNavigation, first, field, taskRelevant} = candidate;
        if (attempted.has(sig)) continue;
        if (button.js) {
          const value = first[button.input];
          const response = await submit(candidate,first,loadedNavigation !== navigations.get(frame));
          if (response && !await blocked() && sameOriginFrame(frame) && origin(frame.url()) === origin(loadedUrl)) {
            const wireKey = matchingQuery(new URL(response.url()),value);
            const evidence = await resultEvidence(frame).catch(() => ({}));
            const second = otherSearchValue({...form,fields:[{...field,name:wireKey}]},{action:response.url()},
              {[wireKey]:value},{...evidence,links:[...(evidence.links ?? []),...links]});
            if (second) await submit(candidate,{[button.input]:second[wireKey]},loadedNavigation !== navigations.get(frame));
          }
          if (await blocked()) break;
          continue;
        }
        const response = await submit(candidate,first,loadedNavigation !== navigations.get(frame));
        if (response && safe && (taskRelevant || taskOverlap(tokens(text),objective)) && Object.keys(first).length &&
            observedValues(response,first) && !await blocked() && sameOriginFrame(frame) &&
            origin(frame.url()) === origin(loadedUrl)) {
          const evidence = await resultEvidence(frame).catch(() => ({}));
          const second = otherSearchValue(form,button,first,{...evidence,links:[...(evidence.links ?? []),...links]});
          if (second) await submit(candidate,second,loadedNavigation !== navigations.get(frame));
          else if (frame === page.mainFrame() && button.method === 'GET')
            pendingSearches.set(sig,{candidate,first});
        }
        if (await blocked()) break;
      }
      for (const [sig,{candidate,first}] of pendingSearches) {
        if (origin(page.url()) !== origin(candidate.loadedUrl) || await blocked()) continue;
        const second = otherSearchValue(candidate.form,candidate.button,first,{links},{onlyLinks:true});
        if (!second) continue;
        pendingSearches.delete(sig);
        await submit(candidate,second,true);
      }
    } catch (e) {
      say(`  error on ${url}: ${e.message.split('\n')[0]}`);
    }
  }, { minMs: PAUSE_MS });
  if (stopReason) say(`Stopped exploration: ${stopReason}`);
  const records = [...formsSeen.values()];
  fs.writeFileSync(path.join(outDir, 'forms.json'), JSON.stringify(records, null, 1));
  await context.close();
  const scrubbed = require('./scrub').scrubRun(outDir);
  const unsubmitted = records.filter(f => !f.executed).length;
  say(`Done: ${pageCount} pages, ${records.length} forms (${unsubmitted} forms not submitted, see forms.json) -> ${outDir}`);
  return {outDir,pages:pageCount,visited:[...visited],forms:records.length,unsubmitted,loggedIn,scrubbed};
  } finally {
    await browser.close();
  }
}

module.exports = { explore, langOf, isLanguageLink, linkScore, selectSubmit, tokens, otherSearchValue };
if (require.main === module) {
  const args = process.argv.slice(2);
  const [url,outDir] = args.filter(a => !a.startsWith('--'));
  const opt = key => args.find(a => a.startsWith(`--${key}=`))?.slice(key.length + 3);
  explore({url,outDir,task:opt('task'),actions:opt('actions'),maxPages:opt('max-pages'),maxSteps:opt('max-steps'),
    maxSeconds:opt('max-seconds'),loginUrl:opt('login-url'),headed:args.includes('--headed'),allowWrites:args.includes('--allow-writes')})
    .catch(error => { console.error(error); process.exitCode = 1; });
}
