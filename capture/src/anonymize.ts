// Anonymizer: two passes over everything a capture produced.
//   Pass 1 (collect): learn every sensitive value, by field name (headers, cookies, query, forms, JSON, HTML inputs,
//   ASP.NET deltas, typed values, JWT claims) and by value shape (RUT with valid check digit, e-mail, +56 phone, $ amount, JWT).
//   Pass 2 (rewrite): replace each one with its stable placeholder wherever it appears, in any encoding.
//   Then a leak check scans the output for any original; an entry that still leaks loses its bodies (or is dropped).
import type { Har, HarEntry, HarCookie, NameValue, UiAction, RawSnapshot, Rect } from './har.ts';
import { type Category, type KeyClass, SECRET, classifyKey, parseRut, rutDv, JWT_RE, EMAIL_RE, looksOpaque, looksVeryOpaque,
  isAmountValue, namesInText, digitsOf, isAccountKey } from './rules.ts';
import { Registry, type Kind } from './registry.ts';
import { formDecode, htmlDecode, htmlEncodeAttr, pctDecode } from './textcodec.ts';

const pctDecodeSafe = (s: string): string => { try { return pctDecode(s); } catch { return s; } };

type Mode = 'collect' | 'rewrite';
type ValueCat = Category | 'RUT_DV';

const TRIVIAL_COOKIE = /^(true|false|yes|no|on|off|null|undefined|0|1|-1|es|en|es-cl|es_cl|en-us)$/i;
const URL_HEADERS = new Set(['referer', 'location', 'origin', 'content-location', 'refresh']);
const FINGERPRINT_HEADERS = new Set(['x-client-data']);
export const TOOLBAR_RE = /<dadi-toolbar\b[^>]*>[\s\S]*?<\/dadi-toolbar>/gi;

export function classifyValue(cls: KeyClass | null, value: string): ValueCat | null {
  const s = value.trim();
  if (!s) return null;
  if (cls === 'PASSWORD' || cls === 'VIEWSTATE' || cls === 'CSRF' || cls === 'SESSION' || cls === 'TOKEN' || cls === 'COOKIE' || cls === 'AUTH') return cls;
  if (new RegExp(`^${JWT_RE.source}$`).test(s)) return 'TOKEN';
  if (/^(\d{1,2}\.\d{3}\.\d{3}|\d{7,8})[-‐‑][\dkK]$/.test(s) && parseRut(s)) return 'RUT';
  if (/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,24}$/.test(s)) return 'EMAIL';
  switch (cls) {
    case 'TOKEN_WEAK': return looksOpaque(s) ? 'TOKEN' : null;
    case 'RUT': return parseRut(s) ? 'RUT' : null;
    case 'RUT_DV': return /^[\dkK]$/.test(s) ? 'RUT_DV' : null;
    case 'EMAIL': return /@|%40/.test(s) ? 'EMAIL' : null;
    case 'PHONE': return digitsOf(s).length >= 8 ? 'PHONE' : null;
    case 'AMOUNT': return isAmountValue(s) ? 'AMOUNT' : null;
    // Paths, markup and key=value strings are never a person's name.
    case 'NAME': return /\p{L}{2}/u.test(s) && s.length <= 150 && !/^https?:|[\/\\<>{}=]/i.test(s) ? 'NAME' : null;
    case 'ADDRESS': return /\p{L}/u.test(s) && s.length >= 4 ? 'ADDRESS' : null;
    case 'SEARCH': return null;
    default: return looksVeryOpaque(s) ? 'TOKEN' : null;
  }
}

// A JSON number whose source text would not survive JSON.parse + stringify (9007199254740993, 1.50).
class RawNum { src: string; constructor(src: string) { this.src = src; } }
const isScalar = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number' || v instanceof RawNum;
const str = (v: unknown): string => v instanceof RawNum ? v.src : String(v);
// A replaced number stays a number in the same notation.
const asNumber = (orig: unknown, nv: string): unknown =>
  (typeof orig === 'number' || orig instanceof RawNum) && /^-?\d+(\.\d+)?$/.test(nv) ? (Number.isSafeInteger(Number(nv)) && String(Number(nv)) === nv ? Number(nv) : new RawNum(nv)) : nv;

interface Attrs { [k: string]: string }
function parseAttrs(tag: string): Attrs {
  const a: Attrs = {};
  for (const m of tag.matchAll(/([^\s=\/<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) a[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return a;
}
function setAttr(tag: string, attr: string, value: string): string {
  const re = new RegExp(`(\\s${attr}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s"'>]+)`, 'i');
  return tag.replace(re, (_m, pre: string) => `${pre}"${htmlEncodeAttr(value)}"`);
}

export function parseDelta(text: string): { type: string; id: string; content: string }[] | null {
  const out: { type: string; id: string; content: string }[] = [];
  let i = 0;
  while (i < text.length) {
    const p1 = text.indexOf('|', i); if (p1 < 0) return null;
    const lenS = text.slice(i, p1); if (!/^\d+$/.test(lenS)) return null;
    const p2 = text.indexOf('|', p1 + 1); if (p2 < 0) return null;
    const p3 = text.indexOf('|', p2 + 1); if (p3 < 0) return null;
    const len = Number(lenS), content = text.slice(p3 + 1, p3 + 1 + len);
    if (text[p3 + 1 + len] !== '|') return null;
    out.push({ type: text.slice(p1 + 1, p2), id: text.slice(p2 + 1, p3), content });
    i = p3 + 2 + len;
  }
  return out.length ? out : null;
}
export const serializeDelta = (segs: { type: string; id: string; content: string }[]): string =>
  segs.map(s => `${s.content.length}|${s.type}|${s.id}|${s.content}|`).join('');

const isText = (mime: string) => /^text\/|json|javascript|ecmascript|xml|x-www-form-urlencoded|html|svg/i.test(mime);
const kindOf = (mime: string): Kind => /javascript|ecmascript|css/i.test(mime) ? 'script' : 'text';

export interface AnonymizeInput { har: Har; actions: UiAction[]; snapshots: RawSnapshot[]; terms?: string[]; task?: string }
export interface AnonymizedSnapshot { i: number; pass: string; trigger: string; url: string; title: string; t: number; html?: string; png?: Buffer; dpr: number; redactRects: Rect[] }
export interface LeakFinding { where: string; categories: Category[]; action: string }
export interface AnonymizeResult {
  har: Har; actions: UiAction[]; snapshots: AnonymizedSnapshot[]; task?: string;
  report: {
    categories: ReturnType<Registry['summary']>; locations: Record<string, number>;
    redactedFields: Record<string, string[]>; droppedBodies: { entry: number; url: string; reason: string }[];
    leakCheck: { passed: boolean; findings: LeakFinding[] }; counts: { entries: number; actions: number; snapshots: number };
    learned: ReturnType<Registry['learned']>; namesSkippedAsSiteVocabulary: number;
  };
}

export class Anonymizer {
  readonly reg = new Registry();
  private mode: Mode = 'collect';
  private fields = new Map<Category, Set<string>>();   // field names that held each category (names only, never values)

  // Fields the page itself marks type=password (any name: TextBox2, pw, ctl00$Main$txt2): their values are passwords
  // wherever they travel (form posts, JSON, multipart), even if the name says nothing.
  private pwKeys = new Set<string>();
  private preferBody = false;             // a dv field sits next to the RUT being read: digits without a dash are the body
  private ck(k: string, path?: string[], siblings?: string[], inList?: boolean): KeyClass | null {
    return k && this.pwKeys.has(k) ? 'PASSWORD' : classifyKey(k, path, siblings, inList);
  }
  private prescan(input: AnonymizeInput) {
    const add = (k?: string | null) => { if (k) this.pwKeys.add(k); };
    for (const a of input.actions) if ((a.el?.type || '').toLowerCase() === 'password') { add(a.el!.name); add(a.el!.id); }
    for (const sn of input.snapshots) for (const inp of sn.inputs) if ((inp.type || '').toLowerCase() === 'password') { add(inp.name); add(inp.id); }
    const scan = (t?: string) => {
      if (!t || !/password/i.test(t)) return;
      for (const m of t.matchAll(/<input\b[^>]*>/gi)) { const a = parseAttrs(htmlDecode(m[0])); if ((a.type || '').toLowerCase() === 'password') { add(a.name); add(a.id); } }
    };
    for (const e of input.har.log.entries) if (e.response.content?.encoding !== 'base64') scan(e.response.content?.text);
    for (const sn of input.snapshots) scan(sn.html);
  }

  private note(cat: Category, field: string) { if (!field) return; const s = this.fields.get(cat) || new Set(); if (s.size < 40) s.add(field.slice(0, 80)); this.fields.set(cat, s); }

  // One classified value: register it (collect) or return its replacement (rewrite).
  private val(cat: Category, value: string, loc: string, field = ''): string {
    if (this.mode === 'collect') {
      this.note(cat, field);
      const src = `${field ? `field \`${field.slice(0, 60).replace(/`/g, '')}\`` : 'field'} in ${loc.replace(/^entry /, '')}`;
      if (SECRET.has(cat)) { this.reg.secret(cat, value, src); this.text(value, 'text', loc); return value; }
      switch (cat) {
        case 'RUT': { const r = parseRut(value, this.preferBody); if (r) this.reg.rut(r.body, src); break; }
        case 'EMAIL': this.reg.email(value.replace(/%40/i, '@'), src); break;
        case 'PHONE': this.reg.phone(value, src); break;
        case 'AMOUNT': this.reg.amount(value, src); break;
        case 'NAME': this.reg.name(value, src, false, !!field && !isAccountKey(field)); break;
        case 'ADDRESS': this.reg.address(value, src); break;
        case 'TYPED': this.reg.typed(value, src); break;
      }
      return value;
    }
    if (SECRET.has(cat)) return this.reg.placeholderFor(cat, value, loc);
    if (cat === 'RUT') { const r = parseRut(value, this.preferBody); if (r) return this.reg.rutValue(r.body, value, loc); }
    if (cat === 'AMOUNT') return this.reg.amountValue(value, loc);
    return this.reg.sweep(value, 'text', loc);
  }

  // Free text: detectors (collect) or full sweep (rewrite).
  private text(t: string, kind: Kind, loc: string): string {
    if (!t) return t;
    if (this.mode === 'collect') {
      this.reg.detect(t, kind, payload => { this.json(JSON.stringify(payload), 'jwt', ['jwt']); });
      if (kind === 'text') this.learnNames(t);
      return t;
    }
    return this.reg.sweep(t, kind, loc);
  }

  private learnNames(t: string) {
    if (!/[<>]/.test(t) && t.length > 20000) return;
    // Block tags become a separator so a name never runs into the next label ("... Soto | Saldo:").
    const plain = htmlDecode(t.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' | ')
      .replace(/<\/?(?:a|b|strong|span|em|i|u|font|small|label|abbr)\b[^>]*>/gi, ' ').replace(/<[^>]+>/g, ' | ')).replace(/[ \t\r\n]+/g, ' ');
    for (const n of namesInText(plain)) this.reg.name(n.name, `text after "${n.after.slice(0, 30)}"`);
  }

  // A route segment or a field name ("BuscarLicitacion", "Home", "nombreModulo.aspx") is site vocabulary.
  private vocab(word: string) {
    if (!word) return;
    this.reg.structural(word);
    const noExt = word.replace(/\.[A-Za-z0-9]{1,5}$/, ''); if (noExt !== word) this.reg.structural(noExt);
  }

  private dv(value: string, bodies: string[], loc: string): string {
    if (this.mode === 'collect') return value;
    const b = bodies.find(x => rutDv(x) === value.toUpperCase());
    if (!b) return value;
    const f = this.reg.fakeDvFor(b); if (!f) return value;
    this.reg.count('RUT', loc);
    return /k/.test(value) ? f.toLowerCase() : f;
  }

  // key=value&key=value, kept byte for byte except the values that change.
  params(raw: string, loc: string, sep = '&'): string {
    if (!raw) return raw;
    const parts = raw.split(sep).map(p => {
      const i = p.indexOf('=');
      if (i < 0) return { p };
      const kraw = p.slice(0, i), vraw = p.slice(i + 1), k = formDecode(kraw), v = formDecode(vraw);
      if (this.mode === 'collect') this.vocab(k);
      return { p, kraw, vraw, k, v, cat: classifyValue(this.ck(k), v) };
    });
    const hasDv = parts.some(x => x.cat === 'RUT_DV');
    const bodies = parts.filter(x => x.cat === 'RUT').map(x => parseRut(x.v!, hasDv)!.body);
    const prev = this.preferBody; this.preferBody = hasDv;
    try { return this.paramsOut(parts, bodies, loc, sep); } finally { this.preferBody = prev; }
  }
  private paramsOut(parts: { p: string; kraw?: string; vraw?: string; k?: string; v?: string; cat?: ValueCat | null }[], bodies: string[], loc: string, sep: string): string {
    return parts.map(x => {
      if (!x.cat || x.k === undefined) return x.p;
      const nv = x.cat === 'RUT_DV' ? this.dv(x.v!, bodies, loc) : this.val(x.cat, x.v!, loc, x.k);
      if (nv === x.v) return x.p;
      let e = encodeURIComponent(nv);
      if (x.vraw!.includes('@') && !/%40/i.test(x.vraw!)) e = e.replace(/%40/g, '@');
      if (x.vraw!.includes('+')) e = e.replace(/%20/g, '+');
      return `${x.kraw}=${e}`;
    }).join(sep);
  }

  url(u: string, loc: string): string {
    if (!u) return u;
    const h = u.indexOf('#'), frag = h >= 0 ? u.slice(h + 1) : null, noFrag = h >= 0 ? u.slice(0, h) : u;
    const q = noFrag.indexOf('?');
    let base = q >= 0 ? noFrag.slice(0, q) : noFrag;
    const query = q >= 0 ? noFrag.slice(q + 1) : null;
    if (this.mode === 'collect') {
      const m = /^[a-z][\w+.-]*:\/\/([^/?#]*)(.*)$/i.exec(base);
      for (const label of (m ? m[1] : '').split('.')) this.reg.structural(label);
      for (const seg of (m ? m[2] : base).split('/')) this.vocab(pctDecodeSafe(seg.split(';')[0]));
    }
    base = base.replace(/;(jsessionid|phpsessid|sid|sessionid)=([^;?#/]+)/gi, (_m, k: string, v: string) => `;${k}=${this.val('SESSION', v, loc + ' path', k)}`);
    let out = base;
    if (query !== null) out += '?' + this.params(query, loc + ' query');
    if (frag !== null) out += '#' + (frag.includes('=') ? this.params(frag, loc + ' fragment') : frag);
    return this.text(out, 'url', loc);
  }

  private cookieValue(name: string, value: string, loc: string): string {
    if (this.mode === 'collect') this.vocab(name);
    const v = value.trim();
    if (!v || v.length <= 3 || TRIVIAL_COOKIE.test(v)) return value;
    const cls = this.ck(name);
    const cat: Category = cls === 'SESSION' || cls === 'CSRF' || cls === 'TOKEN' || cls === 'PASSWORD' || cls === 'VIEWSTATE' ? cls : 'COOKIE';
    return this.val(cat, value, loc, name);
  }
  cookieHeader(v: string, loc: string): string {
    return v.split(';').map(part => {
      const i = part.indexOf('='); if (i < 0) return part;
      return part.slice(0, i + 1) + this.cookieValue(part.slice(0, i).trim(), part.slice(i + 1), loc);
    }).join(';');
  }
  setCookie(v: string, loc: string): string {
    return v.split('\n').map(line => {
      const semi = line.indexOf(';'), first = semi >= 0 ? line.slice(0, semi) : line, rest = semi >= 0 ? line.slice(semi) : '';
      const i = first.indexOf('='); if (i < 0) return line;
      return first.slice(0, i + 1) + this.cookieValue(first.slice(0, i).trim(), first.slice(i + 1), loc) + this.text(rest, 'url', loc);
    }).join('\n');
  }
  auth(v: string, loc: string): string {
    const m = /^(\w+)\s+(.+)$/.exec(v.trim());
    if (m) return `${m[1]} ${this.val('AUTH', m[2], loc, 'authorization')}`;
    return this.val('AUTH', v, loc, 'authorization');
  }

  headers(hs: NameValue[], loc: string): NameValue[] {
    return hs.map(h => {
      const n = h.name.toLowerCase();
      const l = `${loc} header`;
      let value: string;
      if (n === 'cookie') value = this.cookieHeader(h.value, `${l}:cookie`);
      else if (n === 'set-cookie') value = this.setCookie(h.value, `${l}:set-cookie`);
      else if (n === 'authorization' || n === 'proxy-authorization') value = this.auth(h.value, `${l}:authorization`);
      else if (URL_HEADERS.has(n)) value = this.url(h.value, `${l}:${n}`);
      else if (FINGERPRINT_HEADERS.has(n)) value = this.val('TOKEN', h.value, `${l}:${n}`, n);
      else {
        const cat = classifyValue(this.ck(n), h.value);
        value = cat && cat !== 'RUT_DV' && SECRET.has(cat as Category) ? this.val(cat as Category, h.value, `${l}:${n}`, n) : this.text(h.value, 'text', l);
      }
      return value === h.value ? h : { name: h.name, value };
    });
  }

  json(text: string, loc: string, root: string[] = []): string {
    let obj: unknown;
    // Numbers keep their exact source text (ids above 2^53, 1.50): re-serializing must not change what is not data.
    try { obj = JSON.parse(text, ((_k: string, v: unknown, ctx?: { source?: string }) => typeof v === 'number' && ctx?.source !== undefined && String(v) !== ctx.source ? new RawNum(ctx.source) : v) as (k: string, v: unknown) => unknown); }
    catch { return this.text(text, 'text', loc); }
    let changed = false;
    const walk = (node: unknown, path: string[], inList = false): unknown => {
      if (Array.isArray(node)) return node.map(x => walk(x, path, true));
      if (!node || typeof node !== 'object' || node instanceof RawNum) return node;
      const o = node as Record<string, unknown>, out: Record<string, unknown> = {};
      const cats = new Map<string, ValueCat | null>();
      const keys = Object.keys(o);
      if (this.mode === 'collect') for (const k of keys) this.vocab(k);
      for (const [k, v] of Object.entries(o)) if (isScalar(v)) cats.set(k, classifyValue(this.ck(k, path, keys, inList), str(v)));
      const hasDv = [...cats.values()].includes('RUT_DV');
      const bodies = [...cats.entries()].filter(([, c]) => c === 'RUT').map(([k]) => parseRut(str(o[k]), hasDv)!.body);
      const prev = this.preferBody; this.preferBody = hasDv;
      try {
      for (const [k, v] of Object.entries(o)) {
        if (Array.isArray(v) && v.some(isScalar)) {
          // ["Daniel"] under "nombres": each item is classified by its parent key.
          out[k] = v.map(x => {
            if (!isScalar(x)) return walk(x, [...path, k]);
            const c = classifyValue(this.ck(k, path, keys, inList), str(x));
            if (!c || c === 'RUT_DV') return x;
            const nx = this.val(c, str(x), loc + ' json', [...path, k].join('.'));
            if (nx !== str(x)) changed = true; else return x;
            return asNumber(x, nx);
          });
          continue;
        }
        if (v && typeof v === 'object' && !(v instanceof RawNum)) { out[k] = walk(v, [...path, k]); continue; }
        const cat = cats.get(k);
        if (!cat) { out[k] = v; continue; }
        const sv = str(v);
        const nv = cat === 'RUT_DV' ? this.dv(sv, bodies, loc + ' json') : this.val(cat, sv, loc + ' json', [...path, k].join('.'));
        if (nv !== sv) { changed = true; out[k] = asNumber(v, nv); }
        else out[k] = v;
      }
      } finally { this.preferBody = prev; }
      return out;
    };
    const res = walk(obj, root);
    let outText = text;
    if (changed && this.mode === 'rewrite') {
      const raws: string[] = [];
      outText = JSON.stringify(res, (_k, v) => v instanceof RawNum ? `\u0000RAW${raws.push(v.src) - 1}\u0000` : v, /\n\s/.test(text) ? 2 : undefined)
        .replace(/"\\u0000RAW(\d+)\\u0000"/g, (_m, i: string) => raws[Number(i)]);
    }
    return this.text(outText, 'text', loc);
  }

  html(text: string, loc: string): string {
    const tags = [...text.matchAll(/<input\b[^>]*>/gi)].map(m => parseAttrs(m[0]));
    const bodies: string[] = [];
    for (const a of tags) {
      const v = htmlDecode(a.value ?? '');
      if (classifyValue(this.ck(a.name || a.id || ''), v) === 'RUT') bodies.push(parseRut(v)!.body);
    }
    let out = text.replace(/<input\b[^>]*>/gi, tag => {
      const a = parseAttrs(tag);
      if (this.mode === 'collect') { this.vocab(a.name || ''); this.vocab(a.id || ''); }
      if (!('value' in a)) return tag;
      const v = htmlDecode(a.value), type = (a.type || '').toLowerCase();
      let cls: KeyClass | null = type === 'password' ? 'PASSWORD' : this.ck(a.name || a.id || '');
      if (!cls && a.name && a.id) cls = this.ck(a.id);
      const cat = classifyValue(cls, v);
      if (!cat) return tag;
      const nv = cat === 'RUT_DV' ? this.dv(v, bodies, loc + ' input') : this.val(cat, v, loc + ' input', a.name || a.id || '');
      return nv === v ? tag : setAttr(tag, 'value', nv);
    });
    // Links and form actions carry query strings too (?rut=...&dv=..., ?ticket=...).
    out = out.replace(/(\s(?:href|src|action)\s*=\s*)(["'])([^"'<>]*\?[^"'<>]*)\2/gi, (m, pre: string, q: string, u: string) => {
      const dec = htmlDecode(u), nu = this.url(dec, loc + ' link');
      return nu === dec ? m : `${pre}${q}${u.includes('&amp;') ? nu.replace(/&/g, '&amp;') : nu}${q}`;
    });
    out = out.replace(/<meta\b[^>]*>/gi, tag => {
      const a = parseAttrs(tag);
      if (!/csrf|xsrf|token|nonce/i.test(a.name || a.property || '') || !a.content) return tag;
      const v = htmlDecode(a.content), nv = this.val('CSRF', v, loc + ' meta', a.name || a.property || '');
      return nv === v ? tag : setAttr(tag, 'content', nv);
    });
    out = out.replace(/(<textarea\b[^>]*>)([\s\S]*?)(<\/textarea>)/gi, (m, open: string, body: string, close: string) => {
      const a = parseAttrs(open), v = htmlDecode(body), cat = classifyValue(this.ck(a.name || a.id || ''), v);
      if (!cat || cat === 'RUT_DV') return m;
      const nv = this.val(cat, v, loc + ' textarea', a.name || a.id || '');
      return nv === v ? m : open + htmlEncodeAttr(nv) + close;
    });
    return this.text(out, 'text', loc);
  }

  private xml(text: string, loc: string): string {
    const out = text.replace(/<([A-Za-z_][\w:.-]*)(\s[^>]*)?>([^<]{1,300})<\/\1>/g, (m, tag: string, attrs: string | undefined, body: string) => {
      const cat = classifyValue(this.ck(tag.split(':').pop()!), htmlDecode(body));
      if (!cat || cat === 'RUT_DV') return m;
      const nv = this.val(cat, htmlDecode(body), loc + ' xml', tag);
      return nv === htmlDecode(body) ? m : `<${tag}${attrs ?? ''}>${htmlEncodeAttr(nv)}</${tag}>`;
    });
    return this.text(out, 'text', loc);
  }

  private delta(segs: { type: string; id: string; content: string }[], loc: string): string {
    const out = segs.map(s => {
      let content = s.content;
      if (s.type === 'updatePanel') content = this.html(s.content, loc + ' delta');
      else if (s.type === 'hiddenField') {
        const cat = classifyValue(this.ck(s.id), s.content);
        content = cat && cat !== 'RUT_DV' ? this.val(cat, s.content, loc + ' delta', s.id) : this.text(s.content, 'text', loc + ' delta');
      } else if (s.type === 'pageRedirect') content = this.url(s.content, loc + ' delta');
      else content = this.text(s.content, /script/i.test(s.type) ? 'script' : 'text', loc + ' delta');
      return { ...s, content };
    });
    return serializeDelta(out);
  }

  private multipart(text: string, mime: string, loc: string): string {
    const b = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(mime);
    if (!b) return this.text(text, 'text', loc);
    const boundary = '--' + (b[1] || b[2]);
    const parts = text.split(boundary);
    const parsed = parts.map((part, idx) => {
      if (idx === 0 || part.startsWith('--')) return { part };
      const sep = part.indexOf('\r\n\r\n'); if (sep < 0) return { part };
      const head = part.slice(0, sep), body = part.slice(sep + 4);
      const name = /name="([^"]*)"/i.exec(head)?.[1] || '', file = /filename="([^"]*)"/i.test(head);
      return { part, head, body, name, file };
    });
    const bodies = parsed.filter(p => p.name !== undefined && !p.file && classifyValue(this.ck(p.name), (p.body || '').replace(/\r\n$/, '')) === 'RUT')
      .map(p => parseRut(p.body!.replace(/\r\n$/, ''))!.body);
    const out = parsed.map(p => {
      if (p.head === undefined) return p.part;
      const head = this.text(p.head, 'text', loc + ' multipart');
      if (p.file) return `${head}\r\n\r\n${this.mode === 'rewrite' ? '[file content omitted by dadi capture]\r\n' : p.body}`;
      const v = p.body!.replace(/\r\n$/, ''), cat = classifyValue(this.ck(p.name!), v);
      const nv = !cat ? v : cat === 'RUT_DV' ? this.dv(v, bodies, loc + ' multipart') : this.val(cat, v, loc + ' multipart', p.name);
      return `${head}\r\n\r\n${nv}\r\n`;
    }).join(boundary);
    return this.text(out, 'text', loc);
  }

  body(text: string, mime: string, loc: string): string {
    if (!text) return text;
    const m = mime.toLowerCase();
    if (m.includes('x-www-form-urlencoded')) return this.text(this.params(text, loc + ' form'), 'text', loc);
    if (m.includes('multipart/form-data')) return this.multipart(text, mime, loc);
    if (/^\d+\|/.test(text)) { const d = parseDelta(text); if (d) return this.delta(d, loc); }
    if (m.includes('json') || /^\s*[{[]/.test(text) && !m.includes('html') && !m.includes('javascript')) return this.json(text, loc);
    if (m.includes('html')) return this.html(text, loc);
    if (m.includes('xml')) return this.xml(text, loc);
    return this.text(text, kindOf(m), loc);
  }

  // ---------------- whole capture ----------------
  private entry(e: HarEntry, idx: number): HarEntry {
    const loc = `entry`;
    const req = e.request, res = e.response;
    const url = this.url(req.url, `${loc} url`);
    const reqHeaders = this.headers(req.headers, `${loc} request`);
    let postData = req.postData;
    if (postData?.text !== undefined) {
      const text = this.body(postData.text, postData.mimeType || '', `${loc} request body`);
      postData = { mimeType: postData.mimeType, text, params: postData.params ? paramsFrom(text, postData.mimeType) : undefined };
    } else if (postData?.params) {
      // HAR 1.2 allows params without text (exported by other tools): each value by its name, then a sweep.
      const keys = postData.params.map(p => p.name);
      postData = { mimeType: postData.mimeType, params: postData.params.map(p => {
        const cat = p.value === undefined ? null : classifyValue(this.ck(p.name, [], keys), p.value);
        const value = p.value === undefined ? undefined : cat && cat !== 'RUT_DV' ? this.val(cat, p.value, `${loc} request params`, p.name) : this.text(p.value, 'text', `${loc} request params`);
        return { name: p.name, value, ...(p.fileName ? { fileName: this.text(p.fileName, 'text', `${loc} request params`) } : {}), ...(p.contentType ? { contentType: p.contentType } : {}) };
      }) } as typeof postData;
    }
    const resHeaders = this.headers(res.headers, `${loc} response`);
    let content = res.content;
    if (content?.text !== undefined && content.encoding !== 'base64' && isText(content.mimeType || '')) {
      const text = this.body(content.text, content.mimeType || '', `${loc} response body`);
      content = { size: Buffer.byteLength(text), mimeType: content.mimeType, text };
    } else if (content?.text !== undefined && this.mode === 'rewrite') {
      content = { size: content.size, mimeType: content.mimeType, comment: 'binary body omitted by dadi capture (it cannot be anonymized)' };
      this.dropped.push({ entry: idx, url, reason: `binary body (${content.mimeType || 'unknown type'})` });
    }
    if (this.mode === 'collect') return e;
    // Only the HAR fields we know and rewrote. Tool-specific extras (_initiator with ticketed URLs, _webSocketMessages,
    // _securityDetails...) are not copied: nothing that was not anonymized reaches the output.
    const out: HarEntry = {
      pageref: e.pageref, startedDateTime: e.startedDateTime, time: e.time,
      request: { method: req.method, url, httpVersion: req.httpVersion, cookies: cookiesFrom(reqHeaders, 'cookie'), headers: reqHeaders,
        queryString: queryFrom(url), postData, headersSize: req.headersSize, bodySize: req.bodySize },
      response: { status: res.status, statusText: this.text(res.statusText || '', 'text', loc), httpVersion: res.httpVersion,
        cookies: cookiesFrom(resHeaders, 'set-cookie'), headers: fixLength(resHeaders, content), content,
        redirectURL: res.redirectURL ? this.url(res.redirectURL, `${loc} redirect`) : res.redirectURL, headersSize: res.headersSize, bodySize: res.bodySize,
        ...(res._failureText ? { _failureText: this.text(res._failureText, 'text', loc) } : {}) },
      cache: {}, timings: e.timings,
      ...(e._resourceType ? { _resourceType: e._resourceType } : {}), ...(e._dadiPass ? { _dadiPass: e._dadiPass } : {}),
      ...(e._dadiAction !== undefined ? { _dadiAction: e._dadiAction } : {}),
    };
    if (!postData) delete out.request.postData;
    return out;
  }

  private action(a: UiAction): UiAction {
    const out: UiAction = { ...a };
    if (a.page) out.page = this.url(a.page, 'action url');
    if (a.el) {
      out.el = { ...a.el };
      for (const k of ['text', 'field_label', 'placeholder', 'form'] as const) if (a.el[k]) out.el[k] = this.text(a.el[k]!, 'text', 'action label');
    }
    if (a.value !== undefined && a.value !== '' && a.value !== '***') {
      const el = a.el || {};
      const cls = el.type === 'password' ? 'PASSWORD' : [el.name, el.id, el.field_label, el.placeholder].map(k => this.ck(k || '')).find(Boolean) ?? null;
      let cat = classifyValue(cls, a.value);
      const choice = el.tag === 'select' || /^(checkbox|radio|date|datetime-local|month|week|time|color|range|file|submit|button)$/i.test(el.type || '');
      if (!cat && cls !== 'SEARCH' && !choice) {
        if (parseRut(a.value)) cat = 'RUT';
        else if (isAmountValue(a.value) && digitsOf(a.value.split(',')[0]).length >= 5) cat = 'AMOUNT';
        else if (a.value.trim().length >= 3 && !/^\d{1,3}$/.test(a.value.trim())) cat = 'TYPED';
      }
      out.value = cat && cat !== 'RUT_DV' ? this.val(cat, a.value, 'action value', el.name || el.id || el.field_label || '') : this.text(a.value, 'text', 'action value');
    }
    for (const k of ['intent', 'message', 'filename'] as const) if (a[k]) out[k] = this.text(a[k]!, 'text', `action ${k}`);
    return out;
  }

  private snapshot(s: RawSnapshot): AnonymizedSnapshot {
    const url = this.url(s.url, 'snapshot url'), title = this.text(s.title, 'text', 'snapshot title');
    const html = s.html ? this.html(s.html.replace(TOOLBAR_RE, '').replace(/ data-dadi-ref="[\d.]+"/g, ''), 'snapshot html') : undefined;
    if (this.mode === 'collect') {
      for (const t of s.texts) this.text(t.t, 'text', 'snapshot text');
      for (const inp of s.inputs) {
        const cls = inp.type === 'password' ? null : [inp.name, inp.id, inp.label, inp.ph].map(k => this.ck(k || '')).find(Boolean) ?? null;
        const cat = classifyValue(cls, inp.v);
        if (cat && cat !== 'RUT_DV') this.val(cat, inp.v, 'snapshot input', inp.name || inp.id);
      }
      return { i: s.i, pass: s.pass, trigger: s.trigger, url, title, t: s.t, dpr: s.dpr, redactRects: [] };
    }
    const rects: Rect[] = [...s.opaque];
    for (const t of s.texts) if (this.reg.sensitive(t.t)) rects.push(...t.r);
    for (const inp of s.inputs) {
      if (inp.type === 'password') { rects.push(inp.r); continue; }
      if (!inp.v) continue;
      const cls = [inp.name, inp.id, inp.label, inp.ph].map(k => this.ck(k || '')).find(Boolean) ?? null;
      const keep = (cls === 'SEARCH' || inp.type === 'select') && !this.reg.sensitive(inp.v);
      if (!keep) rects.push(inp.r);
    }
    return { i: s.i, pass: s.pass, trigger: s.trigger, url, title, t: s.t, html, png: s.png, dpr: s.dpr, redactRects: rects };
  }

  private dropped: { entry: number; url: string; reason: string }[] = [];

  run(input: AnonymizeInput): AnonymizeResult {
    const { har, actions, snapshots } = input;
    // Pass 1: learn.
    this.mode = 'collect';
    this.prescan(input);
    for (const t of input.terms || []) this.term(t);
    // One item the anonymizer cannot handle costs that item, never the session: it is left out (and said so in the report).
    const failed = new Set<number>(), failedActions = new Set<number>(), failedSnaps = new Set<number>();
    const guard = (set: Set<number>, i: number, f: () => void) => { if (set.has(i)) return; try { f(); } catch { set.add(i); } };
    har.log.entries.forEach((e, i) => guard(failed, i, () => this.entry(e, i)));
    for (const p of har.log.pages || []) try { this.text(p.title, 'text', 'page title'); } catch { /* title left blank below */ }
    actions.forEach((a, i) => guard(failedActions, i, () => this.action(a)));
    snapshots.forEach((s, i) => guard(failedSnaps, i, () => this.snapshot(s)));
    this.reg.freeze();
    // Pass 2: rewrite.
    this.mode = 'rewrite';
    let entries = har.log.entries.map((e, i) => {
      if (!failed.has(i)) try { return this.entry(e, i); } catch { failed.add(i); }
      this.dropped.push({ entry: i, url: '(dropped)', reason: 'anonymizer error on this request' });
      return null;
    }).filter((e): e is HarEntry => e !== null);
    const pages = (har.log.pages || []).map(p => {
      let title = ''; try { title = this.text(p.title || '', 'text', 'page title'); } catch { /* blank */ }
      return { id: p.id, startedDateTime: p.startedDateTime, title, pageTimings: p.pageTimings || {} };
    });
    let outActions = actions.map((a, i) => {
      if (!failedActions.has(i)) try { return this.action(a); } catch { /* reduced below */ }
      return { kind: a.kind, t: a.t, pass: a.pass, i: a.i } as UiAction;
    });
    let outSnaps = snapshots.map((s, i) => {
      if (!failedSnaps.has(i)) try { return this.snapshot(s); } catch { /* reduced below */ }
      return { ...s, html: undefined, png: undefined, url: '(redacted)', title: '(redacted)', texts: [], inputs: [] } as unknown as ReturnType<typeof this.snapshot>;
    });
    const task = input.task !== undefined ? this.text(input.task, 'text', 'task') : undefined;

    // Leak check: nothing original may survive. Quarantine whatever does.
    const findings: LeakFinding[] = [];
    entries = entries.map((e, i) => {
      let cats = entryLeaks(this.reg, e);
      if (!cats.length) return e;
      const stripped: HarEntry = { ...e,
        request: { ...e.request, postData: e.request.postData ? { mimeType: e.request.postData.mimeType, text: '', comment: 'dropped: residual sensitive data' } : undefined },
        response: { ...e.response, content: { size: e.response.content.size, mimeType: e.response.content.mimeType, comment: 'dropped: residual sensitive data' } } };
      const after = entryLeaks(this.reg, stripped);
      findings.push({ where: `entry ${i}`, categories: cats, action: after.length ? 'entry dropped' : 'bodies dropped' });
      this.dropped.push({ entry: i, url: after.length ? '(dropped)' : e.request.url, reason: 'leak check: residual sensitive data' });
      cats = after;
      return cats.length ? null : stripped;
    }).filter((e): e is HarEntry => e !== null);
    outActions = outActions.map((a, i) => {
      const cats = [...new Set([...this.reg.leaks(a.page || '', 'url'), ...this.reg.leaks(JSON.stringify([a.el, a.value, a.intent, a.message, a.filename]))])];
      if (!cats.length) return a;
      findings.push({ where: `action ${i}`, categories: cats, action: 'action reduced to kind and time' });
      return { kind: a.kind, t: a.t, pass: a.pass, i: a.i };
    });
    outSnaps = outSnaps.map(s => {
      const cats = [...new Set([...this.reg.leaks(s.url, 'url'), ...this.reg.leaks(`${s.html || ''}\n${s.title}`)])];
      if (!cats.length) return s;
      findings.push({ where: `snapshot ${s.i}`, categories: cats, action: 'html dropped, url and title blanked' });
      return { ...s, html: undefined, url: '(redacted)', title: '(redacted)' };
    });

    const outHar: Har = { log: { version: har.log.version || '1.2', creator: har.log.creator, ...(har.log.browser ? { browser: har.log.browser } : {}), pages, entries,
      comment: 'Anonymized by dadi capture: secrets are DADI<CATEGORY><n> placeholders, personal data are fakes (RUTs with valid check digit, user<n>@example.com, Name<n>). The same original always maps to the same placeholder.' } };
    const locations: Record<string, number> = {};
    for (const [k, v] of this.reg.locations) locations[k] = v;
    const redactedFields: Record<string, string[]> = {};
    for (const [k, v] of this.fields) redactedFields[k] = [...v].map(f => this.reg.scrub(f));
    return {
      har: outHar, actions: outActions, snapshots: outSnaps, task,
      report: {
        categories: this.reg.summary(), locations, redactedFields, droppedBodies: this.dropped,
        leakCheck: { passed: findings.length === 0, findings },
        counts: { entries: entries.length, actions: outActions.length, snapshots: outSnaps.length },
        learned: this.reg.learned(), namesSkippedAsSiteVocabulary: this.reg.dropped.length,
      },
    };
  }

  // Live views for the agent driving the browser: learn from what is known so far, then clean any text.
  learn(input: AnonymizeInput): void {
    this.mode = 'collect';
    this.prescan(input);
    for (const t of input.terms || []) this.term(t);
    input.har.log.entries.forEach((e, i) => this.entry(e, i));
    input.actions.forEach(a => this.action(a));
    input.snapshots.forEach(s => this.snapshot(s));
    this.reg.freeze();
    this.mode = 'rewrite';
  }
  clean(t: string): string { return this.text(t, 'text', 'view'); }
  cleanUrl(u: string): string { return this.url(u, 'view'); }

  // A term the person asked to hide (~/.dadi/redact.txt): their name, RUT, e-mail, phone, address.
  private term(t: string) {
    const s = t.trim(); if (!s || s.startsWith('#')) return;
    const r = parseRut(s);
    if (r) { this.reg.rut(r.body, 'redact list'); return; }
    if (/@/.test(s)) { this.reg.email(s, 'redact list'); return; }
    if (digitsOf(s).length >= 8 && /^[+\d\s().-]+$/.test(s)) { this.reg.phone(s, 'redact list'); return; }
    this.reg.name(s, 'redact list', true);
    if (/\d/.test(s)) this.reg.address(s, 'redact list');
  }
}

// Only the fields the anonymizer rewrites (timings and dates are not data and must not trip the leak check).
// URLs are checked as URLs: a person's word that is also a route segment of the site stays there.
function entryLeaks(reg: Registry, e: HarEntry): Category[] {
  const r = e.request, s = e.response;
  const isUrl = (h: NameValue) => URL_HEADERS.has(h.name.toLowerCase());
  const urls = [r.url, ...r.headers.filter(isUrl).map(h => h.value), ...s.headers.filter(isUrl).map(h => h.value), s.redirectURL ?? ''].join('\n');
  const text = [...r.headers.filter(h => !isUrl(h)).map(h => h.value), r.postData?.text ?? '', ...(r.postData?.params || []).map(p => `${p.name}=${p.value ?? ''} ${p.fileName ?? ''}`),
    ...s.headers.filter(h => !isUrl(h)).map(h => h.value), s.content.text ?? '', s.statusText ?? '', s._failureText ?? ''].join('\n');
  return [...new Set([...reg.leaks(urls, 'url'), ...reg.leaks(text)])];
}

function paramsFrom(text: string, mime: string): { name: string; value: string }[] | undefined {
  if (!/x-www-form-urlencoded/i.test(mime)) return undefined;
  return text.split('&').filter(Boolean).map(p => { const i = p.indexOf('='); return i < 0 ? { name: formDecode(p), value: '' } : { name: formDecode(p.slice(0, i)), value: formDecode(p.slice(i + 1)) }; });
}
function queryFrom(url: string): NameValue[] {
  const q = url.indexOf('?'); if (q < 0) return [];
  const h = url.indexOf('#', q);
  return url.slice(q + 1, h >= 0 ? h : undefined).split('&').filter(Boolean)
    .map(p => { const i = p.indexOf('='); return i < 0 ? { name: formDecode(p), value: '' } : { name: formDecode(p.slice(0, i)), value: formDecode(p.slice(i + 1)) }; });
}
function cookiesFrom(hs: NameValue[], header: 'cookie' | 'set-cookie'): HarCookie[] {
  const out: HarCookie[] = [];
  for (const h of hs) {
    if (h.name.toLowerCase() !== header) continue;
    if (header === 'cookie') {
      for (const p of h.value.split(';')) { const i = p.indexOf('='); if (i > 0) out.push({ name: p.slice(0, i).trim(), value: p.slice(i + 1).trim() }); }
    } else {
      for (const line of h.value.split('\n')) {
        const [first, ...attrs] = line.split(';'); const i = first.indexOf('='); if (i <= 0) continue;
        const c: HarCookie = { name: first.slice(0, i).trim(), value: first.slice(i + 1).trim() };
        for (const a of attrs) {
          const [k, ...v] = a.trim().split('='); const val = v.join('=');
          switch (k.toLowerCase()) {
            case 'path': c.path = val; break; case 'domain': c.domain = val; break; case 'expires': c.expires = val; break;
            case 'httponly': c.httpOnly = true; break; case 'secure': c.secure = true; break; case 'samesite': c.sameSite = val; break;
          }
        }
        out.push(c);
      }
    }
  }
  return out;
}
function fixLength(hs: NameValue[], content: { size: number; text?: string }): NameValue[] {
  if (content.text === undefined || hs.some(h => h.name.toLowerCase() === 'content-encoding')) return hs;
  return hs.map(h => h.name.toLowerCase() === 'content-length' ? { name: h.name, value: String(content.size) } : h);
}

export function anonymize(input: AnonymizeInput): AnonymizeResult {
  return new Anonymizer().run(input);
}
