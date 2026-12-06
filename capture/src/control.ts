// Agent control: lets an agent drive the recorded browser through two files, without ever seeing raw data.
//   The agent writes   <dir>/cmd.json     {"id": 3, "op": "click", "ref": "0.12"}
//   dadi capture writes <dir>/result.json  {"id": 3, "ok": true, ...} and <dir>/view.txt (anonymized outline of the page),
//   plus <dir>/view.png (screenshot with sensitive boxes blacked out) when the command asks for it ("shot": true).
// Ops: view, goto {url}, click {ref|text}, fill {ref, value}, select {ref, value}, check {ref}, press {key}, scroll {dy},
//      back, tab {index}, pass {kind: next|error}, mark, wait {ms}, finish.
// Safety: never fills a password field, and refuses to click what looks like a final action (emitir, firmar, enviar,
// pagar, confirmar...) unless the command carries "force": true, which the agent sets only after the person says so.
import fs from 'node:fs';
import path from 'node:path';
import type { Page, Locator, Frame } from 'playwright';
import type { UiAction, RawSnapshot } from './har.ts';
import { Anonymizer } from './anonymize.ts';
import { COLLECT_SCRIPT, HIDE_TOOLBAR_CSS } from './instrument.ts';
import { classifyKey } from './rules.ts';
import { redactPngs } from './screens.ts';

export const FINAL_RE = /\b(emitir|firmar|enviar|confirmar|pagar|ofertar|publicar|aceptar|presentar|declarar|transferir|submit|send|sign|pay|confirm)\b/i;

const OUTLINE_SCRIPT = `(fi) => {
  const vis = el => { const b = el.getBoundingClientRect(); if (!(b.width > 0 && b.height > 0)) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none'; };
  const clean = s => (s || '').trim().replace(/\\s+/g, ' ').slice(0, 100);
  for (const el of document.querySelectorAll('[data-dadi-ref]')) el.removeAttribute('data-dadi-ref');
  const els = [...document.querySelectorAll('a[href],button,input,select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[onclick],summary')]
    .filter(el => !el.closest('dadi-toolbar') && (el.type || '') !== 'hidden' && vis(el)).slice(0, 500);
  const items = []; let n = 0;
  for (const el of els) {
    const ref = fi + '.' + (++n); el.setAttribute('data-dadi-ref', ref);
    const tag = el.tagName.toLowerCase(), type = (el.type || '').toLowerCase();
    const field = /^(input|select|textarea)$/.test(tag) && !/^(submit|button|reset|image)$/.test(type);
    let label = '';
    if (field) { try { label = el.labels && el.labels[0] ? el.labels[0].innerText : ''; } catch (e) {}
      if (!label) { const td = el.closest('td'); const prev = td && td.previousElementSibling; if (prev) label = prev.innerText; } }
    const name = field ? '' : clean(el.innerText || el.value || el.getAttribute('aria-label') || el.title || el.getAttribute('alt') || '');
    let value = null, options = null;
    if (tag === 'select') { value = el.selectedOptions[0] ? clean(el.selectedOptions[0].text) : ''; options = [...el.options].slice(0, 40).map(o => clean(o.text)); }
    else if (type === 'password') value = el.value ? '***' : '';
    else if (type === 'checkbox' || type === 'radio') value = el.checked ? 'checked' : 'unchecked';
    else if (field) value = clean(el.value);
    const b = el.getBoundingClientRect();
    items.push({ ref, tag, type, name, label: clean(label), field: el.name || el.id || '', placeholder: el.getAttribute('placeholder') || '',
                 value, options, href: el.getAttribute('href') || '', disabled: !!el.disabled, inView: b.top < innerHeight && b.bottom > 0 });
  }
  const text = (document.body ? document.body.innerText : '').replace(/[ \\t]+/g, ' ').replace(/\\n\\s*\\n+/g, '\\n').slice(0, 9000);
  return { items, text, url: location.href, title: document.title };
}`;

interface Item { ref: string; tag: string; type: string; name: string; label: string; field: string; placeholder: string; value: string | null; options: string[] | null; href: string; disabled: boolean; inView: boolean }
interface Cmd { id: number; op: string; ref?: string; text?: string; value?: string; url?: string; key?: string; dy?: number; index?: number; kind?: string; ms?: number; shot?: boolean; force?: boolean }

export interface ControlDeps {
  currentPage(): Page | null; pages(): Page[]; setCurrent(p: Page): void;
  actions(): UiAction[]; pass(): string; setPass(kind: 'next-pass' | 'error-pass'): string; mark(): void; finish(reason: string): void;
  terms: string[]; log(m: string): void;
}

export function startControl(dir: string, d: ControlDeps): () => void {
  fs.mkdirSync(dir, { recursive: true });
  const cmdFile = path.join(dir, 'cmd.json');
  for (const f of ['cmd.json', 'result.json', 'view.txt', 'view.png']) fs.writeFileSync(path.join(dir, f), f === 'cmd.json' ? '{"id":0}' : '');
  let last = 0, running = false;
  const write = (name: string, data: string | Buffer) => fs.writeFileSync(path.join(dir, name), data);

  const locate = (page: Page, ref: string): Locator => {
    const [fi] = ref.split('.');
    const frame: Frame = page.frames()[Number(fi)] || page.mainFrame();
    return frame.locator(`[data-dadi-ref="${ref}"]`).first();
  };

  const view = async (page: Page, shot: boolean): Promise<string> => {
    const frames = page.frames();
    const parts: { items: Item[]; text: string; url: string; title: string }[] = [];
    for (let i = 0; i < frames.length; i++) {
      const r = await frames[i].evaluate(`(${OUTLINE_SCRIPT})(${i})`).catch(() => null) as { items: Item[]; text: string; url: string; title: string } | null;
      if (r && (i === 0 || r.items.length || r.text.trim())) parts.push(r);
    }
    // Anonymize the view with what is known so far: typed values, the person's terms, this page's text and fields.
    const snap: RawSnapshot = { i: 0, pass: d.pass(), trigger: 'view', url: page.url(), title: '', t: Date.now(), dpr: 1, opaque: [],
      texts: parts.flatMap(p => p.text.split('\n').map(t => ({ t, r: [] }))),
      inputs: parts.flatMap(p => p.items.filter(it => it.value !== null).map(it => ({ name: it.field, id: '', type: it.type || it.tag, ph: it.placeholder, label: it.label, v: it.value === '***' ? '' : it.value || '', r: { x: 0, y: 0, w: 0, h: 0 } }))) };
    const an = new Anonymizer();
    an.learn({ har: { log: { version: '1.2', creator: { name: '', version: '' }, pages: [], entries: [] } }, actions: d.actions().slice(), snapshots: [snap], terms: d.terms });
    const L: string[] = [`url: ${an.cleanUrl(page.url())}`, `title: ${an.clean(await page.title().catch(() => ''))}`, `pass: ${d.pass()}`,
      `tabs: ${d.pages().map((p, i) => `${i}${p === page ? '*' : ''} ${an.cleanUrl(p.url()).slice(0, 80)}`).join(' | ')}`, ''];
    for (const p of parts) {
      if (p !== parts[0]) L.push(`--- frame ${an.cleanUrl(p.url).slice(0, 120)} ---`);
      L.push('elements:');
      for (const it of p.items) {
        const sensitiveField = it.type === 'password' || ['PASSWORD'].includes(String(classifyKey(it.field)));
        const bits = [`[${it.ref}]`, it.tag + (it.type && it.type !== it.tag ? `:${it.type}` : '')];
        if (it.name) bits.push(`"${an.clean(it.name)}"`);
        if (it.label) bits.push(`label="${an.clean(it.label)}"`);
        if (it.field) bits.push(`field=${it.field.slice(0, 60)}`);
        if (it.placeholder) bits.push(`placeholder="${an.clean(it.placeholder)}"`);
        if (it.value !== null) bits.push(`value="${sensitiveField ? (it.value ? '***' : '') : an.clean(it.value)}"`);
        if (it.options) bits.push(`options=[${it.options.map(o => an.clean(o)).join(' | ').slice(0, 600)}]`);
        if (it.href && !it.href.startsWith('javascript:void')) bits.push(`href=${an.cleanUrl(it.href).slice(0, 140)}`);
        if (it.disabled) bits.push('disabled');
        if (!it.inView) bits.push('(off-screen)');
        if (FINAL_RE.test(it.name || '')) bits.push('FINAL?');
        L.push(bits.join(' '));
      }
      L.push('text:', an.clean(p.text));
    }
    if (shot) {
      const raw = await page.screenshot({ style: HIDE_TOOLBAR_CSS, timeout: 8000 }).catch(() => null);
      const boxes = await page.mainFrame().evaluate(`(${COLLECT_SCRIPT})()`).catch(() => null) as { texts: RawSnapshot['texts']; inputs: RawSnapshot['inputs']; dpr: number } | null;
      if (raw && boxes) {
        const rects = [...boxes.texts.filter(t => an.reg.sensitive(t.t)).flatMap(t => t.r),
          ...boxes.inputs.filter(i => i.type === 'password' || (i.v && (classifyKey(i.name) !== 'SEARCH' || an.reg.sensitive(i.v)))).map(i => i.r)];
        const [png] = await redactPngs([{ png: raw, rects, dpr: boxes.dpr }]).catch(() => [undefined]);
        if (png) write('view.png', png);
      }
    }
    return L.join('\n');
  };

  const exec = async (c: Cmd): Promise<Record<string, unknown>> => {
    let page = d.currentPage();
    if (c.op === 'finish') { d.finish('agent'); return { ok: true }; }
    if (c.op === 'pass') return { ok: true, pass: d.setPass(c.kind === 'error' ? 'error-pass' : 'next-pass') };
    if (c.op === 'mark') { d.mark(); return { ok: true }; }
    if (c.op === 'tab') { const p = d.pages()[c.index ?? 0]; if (!p) throw new Error('no such tab'); d.setCurrent(p); page = p; await p.bringToFront().catch(() => {}); }
    if (!page) throw new Error('no open page');
    switch (c.op) {
      case 'view': case 'tab': break;
      case 'goto': await page.goto(c.url!, { timeout: 45000 }); break;
      case 'back': await page.goBack({ timeout: 30000 }); break;
      case 'wait': await page.waitForTimeout(Math.min(c.ms ?? 1000, 20000)); break;
      case 'press': await page.keyboard.press(c.key!); break;
      case 'scroll': await page.mouse.wheel(0, c.dy ?? 600); break;
      case 'click': {
        const loc = c.ref ? locate(page, c.ref) : page.getByText(c.text!, { exact: false }).first();
        const label = await loc.evaluate((el: Element) => ((el as HTMLElement).innerText || (el as HTMLInputElement).value || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim(), undefined, { timeout: 5000 });
        if (FINAL_RE.test(label) && !c.force) return { ok: false, blocked: true, error: `blocked: "${label.slice(0, 60)}" looks like a final action; ask the person first` };
        await loc.click({ timeout: 15000 });
        break;
      }
      case 'fill': case 'select': case 'check': {
        const loc = locate(page, c.ref!);
        const type = await loc.evaluate((el: Element) => ((el as HTMLInputElement).type || '').toLowerCase(), undefined, { timeout: 5000 });
        if (type === 'password') return { ok: false, error: 'refused: password fields are for the person only' };
        if (c.op === 'fill') await loc.fill(c.value ?? '', { timeout: 10000 });
        else if (c.op === 'select') await loc.selectOption({ label: c.value! }, { timeout: 10000 }).catch(() => loc.selectOption(c.value!, { timeout: 10000 }));
        else await loc.check({ timeout: 10000 });
        // Fire the change event the person would fire by leaving the field.
        await loc.evaluate((el: Element) => el.dispatchEvent(new Event('blur', { bubbles: false })), undefined, { timeout: 3000 }).catch(() => {});
        break;
      }
      default: throw new Error(`unknown op ${c.op}`);
    }
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(c.op === 'view' ? 100 : 900);
    const cur = d.currentPage() || page;
    write('view.txt', await view(cur, !!c.shot));
    return { ok: true };
  };

  const timer = setInterval(async () => {
    if (running) return;
    let c: Cmd;
    try { c = JSON.parse(fs.readFileSync(cmdFile, 'utf8')); } catch { return; }
    if (!c || typeof c.id !== 'number' || c.id <= last) return;
    last = c.id; running = true;
    const started = Date.now();
    let res: Record<string, unknown>;
    try { res = await exec(c); } catch (e) { res = { ok: false, error: String((e as Error).message || e).split('\n')[0].slice(0, 300) }; }
    write('result.json', JSON.stringify({ id: c.id, op: c.op, ms: Date.now() - started, ...res }, null, 1));
    d.log(`agent ${c.op}${c.ref ? ' ' + c.ref : ''}: ${res.ok ? 'ok' : res.error}`);
    running = false;
  }, 300);
  return () => clearInterval(timer);
}
