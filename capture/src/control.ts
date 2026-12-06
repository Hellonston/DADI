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
import { collectBoxes } from './recorder.ts';
import { Cua, cuaKey, fieldValue, isSecret, isField, elementLabel, type CuaElement } from './cua.ts';
import { isFinal, finalUrl, inspectTarget, verdict, type TargetInfo } from './guard.ts';

// Roles a person presses. Only these can be a final action ("Publicada y disponible para ofertar" as text is not).
const ACTIONABLE = /^AX(Button|Link|MenuItem|MenuButton|PopUpButton|RadioButton|CheckBox|Cell|Row|Image)$/;

// Kept for callers that only need a yes/no on a label; the full rules live in guard.ts.
export const FINAL_RE = { test: (s: string) => isFinal(s) };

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
    const alts = [el.getAttribute('alt'), ...[...el.querySelectorAll('img[alt],input[type=image][alt]')].map(i => i.getAttribute('alt'))].filter(Boolean).join(' ');
    const name = field ? '' : clean([el.innerText || el.value || el.getAttribute('aria-label') || el.title || '', alts].filter(Boolean).join(' '));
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
interface Cmd { id: number; op: string; ref?: string; text?: string; value?: string; url?: string; key?: string; dy?: number; index?: number; kind?: string; ms?: number; shot?: boolean; force?: boolean; query?: string; chrome?: boolean }

export interface ControlDeps {
  currentPage(): Page | null; pages(): Page[]; setCurrent(p: Page): void;
  actions(): UiAction[]; pass(): string; setPass(kind: 'next-pass' | 'error-pass'): string; mark(): void; finish(reason: string): void;
  terms: string[]; log(m: string): void;
  browserPid?(): Promise<number | null>;
  cua?: Cua;                              // set: clicks, typing and reading go through Cua Driver (OS accessibility)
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

  // Screenshot with every sensitive box blacked out, written to view.png.
  const shotTo = async (page: Page, an: Anonymizer | null) => {
    const before = await collectBoxes(page);
    const raw = await page.screenshot({ style: HIDE_TOOLBAR_CSS, timeout: 8000 }).catch(() => null);
    const after = await collectBoxes(page);
    if (!raw || !before || !after) return;
    const boxes = { texts: [...before.texts, ...after.texts], inputs: [...before.inputs, ...after.inputs], opaque: [...before.opaque, ...after.opaque], dpr: after.dpr };
    if (!an) {
      an = new Anonymizer();
      const snap: RawSnapshot = { i: 0, pass: d.pass(), trigger: 'view', url: page.url(), title: '', t: Date.now(), dpr: boxes.dpr, opaque: [], texts: boxes.texts, inputs: boxes.inputs };
      an.learn({ har: { log: { version: '1.2', creator: { name: '', version: '' }, pages: [], entries: [] } }, actions: d.actions().slice(), snapshots: [snap], terms: d.terms });
    } else {
      // The outline only saw the frames it could read; learn from every frame's boxes too.
      const extra = new Anonymizer();
      const snap: RawSnapshot = { i: 0, pass: d.pass(), trigger: 'view', url: page.url(), title: '', t: Date.now(), dpr: boxes.dpr, opaque: [], texts: boxes.texts, inputs: boxes.inputs };
      extra.learn({ har: { log: { version: '1.2', creator: { name: '', version: '' }, pages: [], entries: [] } }, actions: d.actions().slice(), snapshots: [snap], terms: d.terms });
      const first = an; an = { reg: { sensitive: (t: string) => first.reg.sensitive(t) || extra.reg.sensitive(t) } } as unknown as Anonymizer;
    }
    const a = an;
    // Frames that cannot be read are blacked out whole; so is the scroll gap if the page moved (boxes from both moments).
    const rects = [...boxes.opaque, ...boxes.texts.filter(t => a.reg.sensitive(t.t)).flatMap(t => t.r),
      ...boxes.inputs.filter(i => i.type === 'password' || (i.v && (classifyKey(i.name) !== 'SEARCH' || a.reg.sensitive(i.v)))).map(i => i.r)];
    if (before.scroll !== after.scroll) { write('view.png', ''); return; }   // the page moved under the boxes: no screenshot rather than a wrong one
    const [png] = await redactPngs([{ png: raw, rects, dpr: boxes.dpr }]).catch(() => [undefined]);
    if (png) write('view.png', png);
  };
  const shotOnly = (page: Page) => shotTo(page, null);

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
        if (isFinal(it.name || '') || finalUrl(it.href)) bits.push('FINAL?');
        L.push(bits.join(' '));
      }
      L.push('text:', an.clean(p.text));
    }
    if (shot) await shotTo(page, an);
    return L.join('\n');
  };

  // Every block is remembered for two minutes: a "Sí" or "Aceptar" right after one is the confirmation of that attempt.
  let lastBlock = 0;
  const block = (why: string): Record<string, unknown> => { lastBlock = Date.now(); return { ok: false, blocked: true, error: `blocked: ${why}; ask the person first, then resend with "force": true only after a yes` }; };
  const recent = () => Date.now() - lastBlock < 120_000;
  const judge = (t: TargetInfo | null, c: Cmd): Record<string, unknown> | null => {
    if (!t || c.force) return null;
    const why = verdict(t, recent());
    return why ? block(why) : null;
  };
  // Enter or Space activates the focused control, and Enter in a field submits its form: judge that control (any frame).
  const keyGuard = async (page: Page, c: Cmd): Promise<Record<string, unknown> | null> => {
    const k = (c.key || 'Enter').toLowerCase();
    const key = /^(enter|return|numpadenter)$/.test(k) ? 'enter' : /^(space| )$/.test(k) ? 'space' : null;
    if (c.force || !key) return null;
    for (const f of page.frames()) {
      const t = await f.evaluate(inspectTarget, { key }).catch(() => null) as TargetInfo | null;
      const g = judge(t, c); if (g) return g;
    }
    return null;
  };

  // ---------------- Cua Driver: read the window's accessibility tree, act on its elements ----------------
  let cuaLast: { snapshot: string; byIndex: Map<number, CuaElement>; shown: Set<number>; pid: number; window: number } | null = null;
  const cuaTarget = async (page: Page) => {
    const pid = await d.browserPid?.();
    if (!pid) throw new Error('cannot find the browser process for Cua Driver');
    const w = await d.cua!.window(pid, await page.title().catch(() => ''));
    return { pid, window: w.window_id };
  };
  const cuaView = async (page: Page, c: Cmd): Promise<string> => {
    const t = await cuaTarget(page);
    const { snapshot, elements, truncated } = await d.cua!.elements(t.pid, t.window, c.query);
    // Browser UI (address bar with OAuth state, tabs, menus) is left out unless asked: the page is what matters.
    const all = elements.filter(e => c.chrome || e.in_web_content);
    // A static text that repeats its parent's label (a link's own text) adds nothing.
    const byIdx = new Map(elements.map(e => [e.element_index, e]));
    const shown = all.filter(e => !(e.role === 'AXStaticText' && e.parent_index !== undefined && elementLabel(byIdx.get(e.parent_index) || ({} as CuaElement)) === (e.value || elementLabel(e))));
    // Refs and text searches only reach what the agent was shown (plus the static texts folded into their parents).
    cuaLast = { snapshot, byIndex: byIdx, shown: new Set(all.map(e => e.element_index)), pid: t.pid, window: t.window };
    // Only editable fields are fields: a static text or a link is page text, never "a value under a label".
    const snap: RawSnapshot = { i: 0, pass: d.pass(), trigger: 'view', url: page.url(), title: '', t: Date.now(), dpr: 1, opaque: [],
      texts: shown.map(e => ({ t: isField(e) ? elementLabel(e) : (e.value || elementLabel(e)), r: [] })),
      inputs: shown.filter(e => isField(e) && fieldValue(e) && !isSecret(e)).map(e => ({ name: elementLabel(e), id: '', type: e.role, ph: e.placeholder || '', label: elementLabel(e), v: fieldValue(e), r: { x: 0, y: 0, w: 0, h: 0 } })) };
    const an = new Anonymizer();
    an.learn({ har: { log: { version: '1.2', creator: { name: '', version: '' }, pages: [], entries: [] } }, actions: d.actions().slice(), snapshots: [snap], terms: d.terms });
    const base = Math.min(...shown.map(e => e.depth ?? 0));
    const L: string[] = [`url: ${an.cleanUrl(page.url())}`, `title: ${an.clean(await page.title().catch(() => ''))}`, `pass: ${d.pass()}`,
      `tabs: ${d.pages().map((p, i) => `${i}${p === page ? '*' : ''} ${an.cleanUrl(p.url()).slice(0, 80)}`).join(' | ')}`,
      `driver: cua (refs are element numbers of this read; read again after the page changes)${truncated ? '; tree truncated, pass "query" to narrow' : ''}`, '', 'elements:'];
    for (const e of shown) {
      const label = elementLabel(e), v = fieldValue(e);
      const bits = [`${'  '.repeat(Math.max(0, (e.depth ?? base) - base))}[${e.element_index}]`, e.role.replace(/^AX/, '')];
      if (e.role === 'AXStaticText') bits.push(`"${an.clean(e.value || label).slice(0, 200)}"`);
      else if (label) bits.push(`"${an.clean(label).slice(0, 120)}"`);
      if (e.role === 'AXCheckBox' || e.role === 'AXRadioButton') bits.push(e.value === '1' ? 'checked' : 'unchecked');
      else if (isSecret(e)) bits.push(`password${v ? ' (filled)' : ''}`);
      else if (v && e.role !== 'AXStaticText' && e.role !== 'AXHeading' && v !== label) bits.push(`= "${an.clean(v).slice(0, 160)}"`);
      if (e.placeholder && e.placeholder !== label) bits.push(`placeholder="${an.clean(e.placeholder).slice(0, 80)}"`);
      if (e.enabled === false) bits.push('disabled');
      if (ACTIONABLE.test(e.role) && isFinal(label)) bits.push('FINAL?');
      L.push(bits.join(' '));
    }
    return L.join('\n') + '\n';
  };
  const cuaEl = (ref?: string): CuaElement => {
    const e = cuaLast?.shown.has(Number(ref)) ? cuaLast.byIndex.get(Number(ref)) : undefined;
    if (!e) throw new Error(`unknown ref ${ref}: send {"op":"view"} and use a ref from the new view`);
    return e;
  };
  // The same rules as in the page, on the accessibility tree: the pressable ancestor, its dialog or surrounding text.
  const cuaTargetInfo = (e: CuaElement): TargetInfo => {
    const by = cuaLast!.byIndex;
    const up = (x: CuaElement) => x.parent_index !== undefined ? by.get(x.parent_index) : undefined;
    let t: CuaElement = e;
    for (let x: CuaElement | undefined = e, i = 0; x && i < 6; x = up(x), i++) if (ACTIONABLE.test(x.role)) { t = x; break; }
    const textUnder = (root: CuaElement) => {
      const out: string[] = [];
      for (const x of by.values()) {
        for (let p: CuaElement | undefined = x, i = 0; p && i < 30; p = up(p), i++) if (p === root) { out.push(x.role === 'AXStaticText' ? (x.value || elementLabel(x)) : elementLabel(x)); break; }
        if (out.join(' ').length > 800) break;
      }
      return out.filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 800);
    };
    let dialog: CuaElement | undefined;
    for (let p = up(t), i = 0; p && i < 30; p = up(p), i++) if (/dialog|sheet/i.test(`${p.role} ${p.subrole || ''}`)) { dialog = p; break; }
    const label = [elementLabel(t), t === e ? '' : elementLabel(e)].filter(Boolean).join(' ');
    let context = dialog ? textUnder(dialog) : '';
    if (!context) for (let p = up(t), i = 0; p && i < 4; p = up(p), i++) { const x = textUnder(p); if (x.length > label.length + 15) { context = x; break; } }
    // A button in a web page may submit a form: without a DOM to tell, every web button counts as a submit (search, preview and next pass).
    const submit = t.role === 'AXButton' && !!t.in_web_content;
    return { label, context, dialog: !!dialog, submit, href: '', action: '', kind: t.role };
  };
  const cuaDo = async (tool: string, args: Record<string, unknown>) => {
    const r = await d.cua!.call(tool, args);
    if (!r.ok) throw new Error(r.error);
    return { effect: r.json?.effect, route: r.json?.route };
  };
  const cuaExec = async (c: Cmd, page: Page): Promise<Record<string, unknown> | null> => {
    switch (c.op) {
      case 'click': case 'check': {
        if (!c.ref && !(c.text || '').trim()) return { ok: false, error: 'give "ref" or a non-empty "text"' };
        const e = c.ref ? cuaEl(c.ref) : [...(cuaLast?.byIndex.values() || [])].find(x => cuaLast!.shown.has(x.element_index)
          && elementLabel(x).toLowerCase().includes(c.text!.trim().toLowerCase()) && (x.actions || []).some(a => /press/i.test(a)));
        if (!e) throw new Error(`no element with text "${c.text}" in the last view`);
        const g = judge(cuaTargetInfo(e), c); if (g) return g;
        if (e.role === 'AXPopUpButton') return { ok: false, error: 'this is a select: use {"op":"select","ref":...,"value":"<option text>"}' };
        return { ok: true, cua: await cuaDo('click', { element_token: e.element_token }) };
      }
      case 'fill': {
        const e = cuaEl(c.ref);
        if (isSecret(e)) return { ok: false, error: 'refused: password fields are for the person only' };
        // Typed text goes key by key: a newline would be Return and submit the form.
        if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(c.value ?? '')) return { ok: false, error: 'refused: the value has a line break or control character (it would be typed as Return); press keys with {"op":"press"}' };
        if (fieldValue(e)) await d.cua!.call('set_value', { element_token: e.element_token, value: '' });
        return { ok: true, cua: await cuaDo('type_text', { element_token: e.element_token, text: c.value ?? '' }) };
      }
      case 'select': {
        const e = cuaEl(c.ref);
        if (isSecret(e)) return { ok: false, error: 'refused: password fields are for the person only' };
        if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(c.value ?? '')) return { ok: false, error: 'refused: the value has a control character' };
        return { ok: true, cua: await cuaDo('set_value', { element_token: e.element_token, value: c.value ?? '' }) };
      }
      case 'press': {
        if (c.ref && /^(enter|return|numpadenter|space| )$/i.test(c.key || 'Enter')) {
          const e = cuaEl(c.ref);
          if (!isField(e)) { const g = judge(cuaTargetInfo(e), c); if (g) return g; }
        }
        const g = await keyGuard(page, c); if (g) return g;
        const args: Record<string, unknown> = { key: cuaKey(c.key || 'Enter') };
        if (c.ref) args.element_token = cuaEl(c.ref).element_token; else Object.assign(args, { pid: cuaLast?.pid ?? (await cuaTarget(page)).pid });
        return { ok: true, cua: await cuaDo('press_key', args) };
      }
      case 'scroll': {
        const area = [...(cuaLast?.byIndex.values() || [])].find(x => x.role === 'AXWebArea');
        if (!area) return null;   // fall back to the browser's own wheel
        return { ok: true, cua: await cuaDo('scroll', { element_token: area.element_token, direction: (c.dy ?? 600) >= 0 ? 'down' : 'up', amount: Math.max(1, Math.round(Math.abs(c.dy ?? 600) / 300)), by: 'page' }) };
      }
      default: return null;       // goto, back, wait, tab, view: same as the Playwright driver
    }
  };

  const exec = async (c: Cmd): Promise<Record<string, unknown>> => {
    let page = d.currentPage();
    if (c.op === 'finish') { d.finish('agent'); return { ok: true }; }
    if (c.op === 'pass') return { ok: true, pass: d.setPass(c.kind === 'error' ? 'error-pass' : 'next-pass') };
    if (c.op === 'mark') { d.mark(); return { ok: true }; }
    if (c.op === 'tab') { const p = d.pages()[c.index ?? 0]; if (!p) throw new Error('no such tab'); d.setCurrent(p); page = p; await p.bringToFront().catch(() => {}); }
    if (!page) throw new Error('no open page');
    if (d.cua) {
      const r = c.op === 'view' ? null : await cuaExec(c, page);
      if (r && !r.ok) return r;
      if (r || c.op === 'view') {
        if (r) await page.waitForTimeout(1500);
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        const cur = d.currentPage() || page;
        write('view.txt', await cuaView(cur, c));
        if (c.shot) await shotOnly(cur);
        return r || { ok: true };
      }
    }
    switch (c.op) {
      case 'view': case 'tab': break;
      case 'goto': {
        const u = finalUrl(c.url);
        if (u && !c.force) return block(`the URL carries an action that looks final (${u})`);
        await page.goto(c.url!, { timeout: 45000 }); break;
      }
      case 'back': await page.goBack({ timeout: 30000 }); break;
      case 'wait': await page.waitForTimeout(Math.min(c.ms ?? 1000, 20000)); break;
      case 'press': {
        const g = await keyGuard(page, c); if (g) return g;
        await page.keyboard.press(c.key!); break;
      }
      case 'scroll': await page.mouse.wheel(0, c.dy ?? 600); break;
      case 'click': {
        const loc = c.ref ? locate(page, c.ref) : page.getByText(c.text!, { exact: false }).first();
        // Judge the control that gets pressed (the button around a <span>, the link around an <img>), never just the text matched.
        const t = await loc.evaluate(inspectTarget, { key: null }, { timeout: 5000 }) as TargetInfo | null;
        if (!t && !c.force) return block('could not read what this click would press');
        const g = judge(t, c); if (g) return g;
        await loc.click({ timeout: 15000 });
        break;
      }
      case 'fill': case 'select': case 'check': {
        const loc = locate(page, c.ref!);
        const type = await loc.evaluate((el: Element) => ((el as HTMLInputElement).type || '').toLowerCase(), undefined, { timeout: 5000 });
        if (type === 'password') return { ok: false, error: 'refused: password fields are for the person only' };
        if (c.op === 'check') {
          const t = await loc.evaluate(inspectTarget, { key: null }, { timeout: 5000 }) as TargetInfo | null;
          if (!t && !c.force) return block('could not read what this box is');
          const g = judge(t, c); if (g) return g;
        }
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
    if (d.cua) { write('view.txt', await cuaView(cur, c)); if (c.shot) await shotOnly(cur); }
    else write('view.txt', await view(cur, !!c.shot));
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
    try {
      try { res = await exec(c); } catch (e) { res = { ok: false, error: String((e as Error).message || e).split('\n')[0].slice(0, 300) }; }
      // A control folder that was moved, locked or full must never take the capture down with it.
      try { write('result.json', JSON.stringify({ id: c.id, op: c.op, ms: Date.now() - started, ...res }, null, 1)); }
      catch (e) { d.log(`agent channel: cannot write result.json (${String((e as Error).message || e).split('\n')[0]})`); }
      d.log(`agent ${c.op}${c.ref ? ' ' + c.ref : ''}: ${res.ok ? 'ok' : res.error}`);
    } catch { /* logging only */ } finally { running = false; }
  }, 300);
  return () => clearInterval(timer);
}
