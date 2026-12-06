// The final-action guard: universal rules that decide whether pressing a control could commit something for the person
// (issue, send, sign, pay, delete, register...). Nothing site-specific lives here. When in doubt the guard blocks, and the
// agent has to ask the person (and resend with "force" only after a yes).
import { deaccent, keyWords } from './rules.ts';

// Verbs of commitment, as a button says them: infinitive, imperative (tú/usted), first person ("Acepto"), in Spanish and English.
// Participles, nouns and adjectives ("emitidas", "Pagos", "Firma electrónica", "Oferta", "Compra Pública") are not actions and stay out.
const FINAL_WORDS = new RegExp('\\b(?:' + [
  'emit(?:ir|a|e)', 'envi(?:ar|a|e)', 'firm(?:ar|e)', 'pag(?:ar|ue)', 'confirm(?:ar|a|e|o)', 'acept(?:ar|a|e|o)', 'anul(?:ar|a|e)',
  'elimin(?:ar|a|e)', 'borr(?:ar|a|e)', 'gener(?:ar|a|e)', 'grab(?:ar|a|e)', 'guard(?:ar|a|e)', 'registr(?:ar|a|e)(?:se|me)?', 'finaliz(?:ar|a)', 'finalice',
  'present(?:ar|a|e)', 'declar(?:ar|a|e)', 'transfer(?:ir)', 'transfier(?:a|e)', 'ofert(?:ar|e)', 'publicar', 'publique', 'postul(?:ar|a|e)',
  'suscrib(?:ir|a|e)', 'ratific(?:ar|a)', 'autoriz(?:ar|a)', 'autorice', 'aprob(?:ar)', 'aprueb(?:a|e)', 'adjudic(?:ar|a|e)', 'compr(?:ar|e)', 'reserv(?:ar|e)',
  'submit', 'send', 'sign', 'pay', 'confirm', 'delete', 'remove', 'purchase', 'buy', 'checkout', 'approve', 'authori[sz]e', 'accept', 'agree', 'publish', 'apply',
].join('|') + ')\\b', 'i');

export function isFinal(text: string | null | undefined): boolean {
  return !!text && FINAL_WORDS.test(deaccent(text));
}

// Submits that only read or move forward: search, filter, preview, next, back, close, download. Any other submit is blocked by default.
const SAFE_SUBMIT = /\b(?:busca(?:r)?|busqueda|consulta(?:r)?|filtra(?:r)?|filtros?|ver|mostrar|vista previa|previsualiza(?:r|cion)?|siguiente|continua(?:r)?|anterior|volver|atras|limpiar|cerrar|cancelar|descargar|exportar|calcular|ir|search|find|filter|preview|next|continue|back|previous|view|show|close|cancel|download|export|calculate|go)\b/i;
export function isSafeSubmit(label: string): boolean {
  return !!label && SAFE_SUBMIT.test(deaccent(label)) && !isFinal(label);
}

// Words that confirm whatever the page just asked ("¿Emitir la boleta?" -> "Sí").
const CONFIRM_STRICT = /^(?:si|yes|ok|okay|aceptar|acepto|de acuerdo|confirmar|proceder)$/i;
const CONFIRM_SOFT = /^(?:continuar|seguir|listo|entendido|adelante|continue|proceed|done)$/i;
const bare = (label: string) => deaccent(label).toLowerCase().replace(/[^a-z ]+/g, ' ').trim().replace(/\s+/g, ' ');

// GET actions of legacy portals: ?accion=anular, /boleta/emitir.aspx, GenerarBoleta.do.
const ACTION_PARAM = /^(?:accion|action|acc|op|oper|operacion|operation|cmd|command|do|evento|event|task|tarea|metodo|method|modo|mode|tipo)$/i;
const FINAL_INFINITIVE = /^(?:emitir|enviar|firmar|pagar|confirmar|aceptar|anular|eliminar|borrar|generar|grabar|guardar|registrar|finalizar|presentar|declarar|transferir|ofertar|publicar|postular|suscribir|autorizar|aprobar|adjudicar|comprar|submit|send|sign|pay|confirm|delete|remove|purchase|checkout|approve|publish)$/;
export function finalUrl(u: string | null | undefined): string | null {
  if (!u || /^(?:javascript|mailto|tel|data|blob|about):/i.test(u)) return null;
  let url: URL;
  try { url = new URL(u, 'http://x.invalid'); } catch { return null; }
  for (const [k, v] of url.searchParams) if (ACTION_PARAM.test(k.replace(/[^a-z]/gi, '')) && isFinal(keyWords(v).join(' '))) return `${k}=${v}`.slice(0, 60);
  for (const seg of url.pathname.split('/')) {
    const words = keyWords(decodeURIComponent(seg.replace(/\.[a-z0-9]{1,5}$/i, '')).replace(/%/g, ''));
    const w = words.find(x => FINAL_INFINITIVE.test(x));
    if (w) return seg.slice(0, 60);
  }
  return null;
}

// What pressing a control would do, read in the page. Self-contained: Playwright sends this function's source to the page.
export interface TargetInfo { label: string; context: string; dialog: boolean; submit: boolean; href: string; action: string; kind: string }
// Called as locator.evaluate(inspectTarget, { key: null }) for a click, or frame.evaluate(inspectTarget, { key }) for a key press.
export function inspectTarget(a: unknown, b?: unknown): TargetInfo | null {
  const isEl = (x: unknown): x is Element => !!x && (x as Node).nodeType === 1;
  const start = isEl(a) ? a : null;
  const arg = ((isEl(a) ? b : a) || { key: null }) as { key: string | null };
  const clean = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const typeOf = (e: Element) => (e.getAttribute('type') || '').toLowerCase();
  const labelOf = (e: Element): string => {
    const h = e as HTMLInputElement;
    const alts = [...e.querySelectorAll('img[alt],input[type=image][alt],svg title')].map(i => i.getAttribute('alt') || i.textContent);
    let lab = '';
    try { const ls = h.labels; if (ls && ls[0]) lab = ls[0].innerText; } catch { /* not labelable */ }
    const own = typeOf(e) === 'checkbox' || typeOf(e) === 'radio' ? '' : h.value;
    // Every text the control carries, each once (innerText and textContent usually repeat each other).
    const out: string[] = [];
    for (const x of [(e as HTMLElement).innerText, own, e.getAttribute('aria-label'), e.getAttribute('title'), e.getAttribute('alt'), e.textContent, lab, ...alts]) {
      const c = clean(x);
      if (c && !out.some(o => o.includes(c))) out.push(c);
    }
    return out.join(' ').slice(0, 300);
  };
  const PRESS = 'button,a[href],input[type=submit],input[type=image],input[type=button],input[type=reset],input[type=checkbox],input[type=radio],'
    + '[role=button],[role=link],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=checkbox],[role=switch],[role=option],[onclick],summary,label';
  let el: Element | null = start;
  if (arg.key) {
    const a = document.activeElement;
    if (!a || a === document.body || a.tagName === 'IFRAME' || a.tagName === 'FRAME') return null;
    el = a;
  }
  if (!el) return null;
  const tag = el.tagName;
  const field = (tag === 'INPUT' && !/^(submit|image|button|reset|checkbox|radio)$/.test(typeOf(el))) || tag === 'SELECT' || tag === 'TEXTAREA' || (el as HTMLElement).isContentEditable;
  let target: Element = el;
  let implicit = false;
  if (field) {
    // Clicking or typing in a field commits nothing; Enter in a one-line field submits its form.
    if (arg.key !== 'enter' || tag !== 'INPUT') return { label: '', context: '', dialog: false, submit: false, href: '', action: '', kind: 'field' };
    const form = (el as HTMLInputElement).form;
    if (!form) return { label: '', context: '', dialog: false, submit: false, href: '', action: '', kind: 'field' };
    const b = form.querySelector('button:not([type=button]):not([type=reset]),input[type=submit],input[type=image]');
    if (b) target = b; else implicit = true;
  } else {
    target = el.closest(PRESS) || el;
    // A label clicks its control: judge the control with the label's text.
  }
  const ttag = target.tagName, ttype = typeOf(target);
  const btn = target as HTMLButtonElement;
  const form = implicit ? (el as HTMLInputElement).form : (ttag === 'BUTTON' || ttag === 'INPUT') ? btn.form : null;
  const submit = implicit || (!!form && ((ttag === 'BUTTON' && (ttype === '' || ttype === 'submit')) || (ttag === 'INPUT' && (ttype === 'submit' || ttype === 'image'))));
  let label = labelOf(target);
  if (implicit) label = clean([labelOf(el), el.getAttribute('placeholder'), el.getAttribute('name'), el.getAttribute('aria-label')].filter(Boolean).join(' '));
  const dlg = target.closest('dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[class*=modal],[class*=dialog],[class*=popup],[class*=swal],[class*=confirm],[class*=bootbox]');
  let context = dlg ? clean((dlg as HTMLElement).innerText) : '';
  if (!context) {
    let p = target.parentElement;
    for (let i = 0; i < 4 && p; i++, p = p.parentElement) { const x = clean(p.innerText); if (x.length > label.length + 15) { context = x; break; } }
  }
  const action = submit && form ? ((ttag === 'BUTTON' || ttag === 'INPUT') && target.hasAttribute('formaction') ? btn.formAction : form.action) : '';
  return { label, context: context.slice(0, 800), dialog: !!dlg, submit, href: ttag === 'A' ? (target as HTMLAnchorElement).href : '', action, kind: ttag.toLowerCase() + (ttype ? ':' + ttype : '') };
}

// The verdict: a reason to block, or null.
export function verdict(t: TargetInfo, recentBlock: boolean): string | null {
  const label = t.label.slice(0, 60);
  if (isFinal(t.label)) return `"${label}" looks like a final action`;
  const u = finalUrl(t.href) || (t.submit ? finalUrl(t.action) : null);
  if (u) return `"${label}" leads to an action URL (${u}) that looks final`;
  const b = bare(t.label);
  if (CONFIRM_STRICT.test(b) && (recentBlock || isFinal(t.context))) return `"${label}" confirms something final (${t.context.slice(0, 80)})`;
  if (CONFIRM_SOFT.test(b) && (recentBlock || (t.dialog && isFinal(t.context)))) return `"${label}" confirms something final (${t.context.slice(0, 80)})`;
  if (t.submit && !isSafeSubmit(t.label)) return `"${label || t.kind}" submits a form and is not a search, preview or next step`;
  return null;
}
