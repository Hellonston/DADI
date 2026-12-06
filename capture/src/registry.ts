// The registry maps every sensitive original value to one stable placeholder, so a value that travels between requests
// (a session cookie, a ViewState, a RUT) gets the same placeholder everywhere and the dependencies survive anonymization.
// Originals live only in memory and never reach the report.
import {
  type Category, SECRET, RUT_RE, EMAIL_RE, PHONE_RE, MOBILE_RE, AMOUNT_RE, JWT_RE,
  rutDv, isEmailMatch, digitsOf, nameTokens, deaccent,
} from './rules.ts';
import { encodings, canon, escapeRe, caseLike, mapDigits } from './textcodec.ts';

// `src` says where a value was learned (a field name or a detector, never the value), for the report.
interface Entry { cat: Category; key: string; original: string; n: number; placeholder: string; fake?: string; src: string; hits: number; pinned?: boolean; strong?: boolean; vocab?: boolean }
type RutFmt = 'dotted-dash' | 'dash' | 'nodash' | 'body' | 'dotted-body';
interface TextVariant { e: Entry; fmt?: RutFmt }

const MAX_SECRET_IN_REGEX = 4096;
const B_BEFORE = '(?:(?<![\\p{L}\\p{N}])(?<!\\d[.,])|(?<=%[0-9A-Fa-f]{2})|(?<=\\\\u[0-9a-fA-F]{4})|(?<=\\\\[nrtbf]))';
const B_AFTER = '(?:(?![\\p{L}\\p{N}])(?![.,]\\d)|(?=%[0-9A-Fa-f]{2}))';
const S_BEFORE = '(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2})|(?<=\\\\u[0-9a-fA-F]{4}))';
const S_AFTER = '(?:(?![A-Za-z0-9])|(?=%[0-9A-Fa-f]{2}))';

// The integer part of an amount: "$ 1.234.567,50" -> 1234567, "150000.5" -> 150000, "1.234" (thousands) -> 1234.
function amountInt(v: string): string {
  const t = v.trim().replace(/^\$\s?/, '').replace(/^-/, '');
  if (/^\d+\.\d{1,2}$/.test(t)) return t.split('.')[0];                    // dot decimal (JSON numbers)
  return t.split(',')[0];
}
const amountDigits = (v: string): string => digitsOf(amountInt(v)).replace(/^0+/, '');

// Chilean national number without the 56 country code: 8 digits (older fixed lines), 9 (today) or 10 (area code + 8).
function nationalPhone(v: string): string | null {
  let d = digitsOf(v);
  if (d.startsWith('56') && d.length >= 10) d = d.slice(2);
  return d.length >= 8 && d.length <= 10 ? d : null;
}

const PARTICLES = new Set('de del la las los el y e o u da do dos das van von der den di du le lo mc'.split(' '));

const dotted = (d: string) => d.replace(/\B(?=(\d{3})+(?!\d))/g, '.');

export type Kind = 'text' | 'script' | 'url';

export class Registry {
  private entries = new Map<string, Entry>();
  private counters = new Map<Category, number>();
  private frozen = false;
  private fakes = { rut: new Set<string>(), amount: new Set<string>(), phone: new Set<string>() };
  private originals = { rut: new Set<string>(), amount: new Set<string>(), phone: new Set<string>() };
  private secretRe: RegExp | null = null;
  private secretVariants = new Map<string, Entry>();
  private longSecrets: Entry[] = [];
  private textRe: RegExp | null = null;
  private amountDecRe: RegExp | null = null;   // known amounts followed by decimals (150000.5, 150.000,50)
  private textVariants = new Map<string, TextVariant>();
  readonly dropped: string[] = [];          // sources of name tokens dropped as site vocabulary
  readonly occurrences = new Map<Category, number>();
  readonly locations = new Map<string, number>();
  // Site vocabulary: URL path segments, host labels, parameter, JSON, cookie and input names. A word the site uses
  // as a route or a field name is structure, not a person, so it never becomes a Name<n> (unless the person listed it).
  private vocab = new Set<string>();
  private quiet = false;

  // ---------------- registration (pass 1) ----------------
  private add(cat: Category, key: string, original: string, src = 'detector'): Entry {
    // A secret is one value wherever it travels (JSON "token", an access_token cookie, Authorization: Bearer):
    // one entry and one placeholder per value, whatever field it was first seen in.
    const id = SECRET.has(cat) ? `SECRET|${key}` : `${cat}|${key}`;
    let e = this.entries.get(id);
    if (!e) {
      const n = (this.counters.get(cat) || 0) + 1; this.counters.set(cat, n);
      e = { cat, key, original, n, placeholder: '', src, hits: 0 };
      this.entries.set(id, e);
      if (this.frozen) this.assign(e);
    }
    return e;
  }
  structural(word: string): void {
    if (this.frozen || !word || word.length < 3 || word.length > 60 || this.vocab.size > 100_000) return;
    this.vocab.add(canon(word));
  }
  find(cat: Category, key: string): Entry | undefined { return this.entries.get(SECRET.has(cat) ? `SECRET|${key}` : `${cat}|${key}`); }

  secret(cat: Category, value: string, src?: string): Entry { return this.add(cat, value, value, src); }
  rut(body: string, src?: string): Entry { const b = body.replace(/^0+/, ''); this.originals.rut.add(b); return this.add('RUT', b, b, src); }
  email(v: string, src?: string): Entry { const k = canon(v); return this.add('EMAIL', k, k, src); }
  phone(v: string, src?: string): Entry | null {
    const d = nationalPhone(v);
    if (!d) return null;
    this.originals.phone.add(d); return this.add('PHONE', d, d, src);
  }
  amount(v: string, src?: string): Entry | null {
    const d = amountDigits(v);
    if (d.length < 4) return null;
    this.originals.amount.add(d);
    const e = this.add('AMOUNT', d, d, src);
    if (src?.startsWith('field')) e.strong = true;
    return e;
  }
  // A value from a known amount field: its fake, in the same shape (works for 4-digit amounts and decimals too).
  amountValue(v: string, loc: string): string {
    const e = this.amount(v); if (!e) return v; if (!e.fake) this.assign(e);
    const int = amountInt(v); if (!int) return v;
    this.count('AMOUNT', loc, e); return v.replace(int, mapDigits(int, e.fake!));
  }
  name(v: string, src?: string, pinned = false, strong = false): void {
    if (pinned) {
      // The person listed it: the whole term, and every word of it but particles (de, la, del...), with no other filter.
      const whole = v.trim().replace(/\s+/g, ' ');
      if (/\s/.test(whole)) this.add('NAME', canon(whole), whole, src).pinned = true;
      for (const t of whole.split(/[^\p{L}'’-]+/u).map(x => x.replace(/^['’-]+|['’-]+$/g, '')))
        if (t.length >= 2 && !PARTICLES.has(deaccent(t).toLowerCase())) this.add('NAME', canon(t), t, src).pinned = true;
      return;
    }
    for (const t of nameTokens(v)) { const e = this.add('NAME', canon(t), t, src); if (strong) e.strong = true; }
  }
  address(v: string, src?: string): void { const k = canon(v); if (k.length >= 5) this.add('ADDRESS', k, v.trim(), src); }
  typed(v: string, src?: string): void { const k = canon(v); if (k.length >= 3) this.add('TYPED', k, v.trim(), src); }

  // ---------------- placeholders ----------------
  private assign(e: Entry): void {
    switch (e.cat) {
      case 'RUT': {
        let i = e.n, f = '';
        do { f = this.fakeRutBody(e.original.length, i); i += 97; } while (this.originals.rut.has(f) || this.fakes.rut.has(f));
        this.fakes.rut.add(f); e.fake = f; e.placeholder = f + '-' + rutDv(f); break;
      }
      case 'AMOUNT': {
        let i = e.n, f = '';
        do { f = '1' + String(i).padStart(e.original.length - 1, '0'); i += 1000; } while (this.originals.amount.has(f) || this.fakes.amount.has(f));
        this.fakes.amount.add(f); e.fake = f; e.placeholder = f; break;
      }
      case 'PHONE': {
        let i = e.n, f = '';
        do { f = e.original[0] + String(i).padStart(e.original.length - 1, '0'); i += 1000; } while (this.originals.phone.has(f) || this.fakes.phone.has(f));
        this.fakes.phone.add(f); e.fake = f; e.placeholder = f; break;
      }
      case 'EMAIL': e.placeholder = `user${e.n}@example.com`; break;
      case 'NAME': e.placeholder = `Name${e.n}`; break;
      case 'ADDRESS': e.placeholder = `Address${e.n}`; break;
      case 'TYPED': e.placeholder = `Typed${e.n}`; break;
      default: {
        // Secrets: opaque, letters and digits only (valid in cookies, URLs, base64 and JSON).
        // ViewState and CSRF keep the original length, so length-prefixed formats stay plausible.
        const base = `DADI${e.cat}${e.n}`;
        e.placeholder = (e.cat === 'VIEWSTATE' || e.cat === 'CSRF') && e.original.length > base.length
          ? base + 'x'.repeat(e.original.length - base.length) : base;
      }
    }
  }
  private fakeRutBody(len: number, n: number): string {
    if (n <= 9) return String(n).repeat(Math.max(7, Math.min(8, len)));
    const lo = len <= 7 ? 1_000_000 : 10_000_000, span = len <= 7 ? 8_999_999 : 89_999_999;
    return String(lo + ((n * 7_654_321) % span));
  }

  // Called once pass 1 is done: assign placeholders and compile the matchers.
  freeze(): void {
    // Drop name tokens that are the site's own vocabulary, then number the rest in order.
    let n = 0;
    for (const [id, e] of [...this.entries]) {
      if (e.cat !== 'NAME') continue;
      // Only names guessed from free text yield to site vocabulary; a value from a person field (apellidos: "Campos") stays hidden.
      // A strong name that is also a site word stays hidden in bodies and text, but URLs keep the site word (/api/campos/lista).
      if (!e.pinned && this.vocab.has(e.key)) { if (!e.strong) { this.entries.delete(id); this.dropped.push(e.src); continue; } e.vocab = true; }
      e.n = ++n;
    }
    this.counters.set('NAME', n);
    for (const e of this.entries.values()) this.assign(e);
    this.frozen = true;
    this.compile();
  }

  private compile(): void {
    const secretAlts: string[] = []; this.secretVariants.clear(); this.longSecrets = [];
    const textAlts = new Set<string>(); this.textVariants.clear();
    const amountAlts = new Set<string>();
    const addText = (raw: string, v: TextVariant, encode: boolean) => {
      const forms = encode ? encodings(raw) : [raw];
      for (const f of forms) {
        textAlts.add(f);
        for (const plus of [false, true]) { const k = canon(f, plus); if (!this.textVariants.has(k)) this.textVariants.set(k, v); }
      }
    };
    for (const e of this.entries.values()) {
      if (SECRET.has(e.cat)) {
        if (e.original.length < 4) continue;                       // too short to sweep safely: rewritten only where its field is known
        if (e.original.length > MAX_SECRET_IN_REGEX) { this.longSecrets.push(e); continue; }
        for (const f of new Set([e.original, encodeURIComponent(e.original), e.original.replace(/\//g, '\\/')])) {
          this.secretVariants.set(f, e); secretAlts.push(f);
        }
        continue;
      }
      switch (e.cat) {
        case 'RUT': {
          const b = e.original, dv = rutDv(b);
          addText(`${dotted(b)}-${dv}`, { e, fmt: 'dotted-dash' }, false);
          addText(`${b}-${dv}`, { e, fmt: 'dash' }, false);
          addText(`${b}${dv}`, { e, fmt: 'nodash' }, false);
          addText(b, { e, fmt: 'body' }, false);
          addText(dotted(b), { e, fmt: 'dotted-body' }, false);
          break;
        }
        case 'AMOUNT': {
          const d = e.original;
          // Bare digits only from 5 digits up (4-digit numbers are years, timeouts and codes far more often than amounts),
          // unless the amount came from a field that says it is one (montoBruto=5000).
          const forms = [dotted(d), dotted(d).replace(/\./g, ',')];
          if (d.length >= 5 || e.strong) forms.push(d);
          for (const f of forms) { addText(f, { e }, false); amountAlts.add(f); }
          break;
        }
        case 'PHONE': addText(e.original, { e }, false); addText('56' + e.original, { e }, false); break;
        case 'EMAIL': addText(e.original, { e }, true); break;
        default: {
          // Every case of the original, in every encoding: %C3%A1 and %C3%81, \u00e1 and \u00c1, &#225; and &#193; differ.
          const title = (x: string) => x.toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());
          const forms = new Set<string>();
          for (const f of [e.original, e.original.toLowerCase(), e.original.toUpperCase(), title(e.original)]) { forms.add(f); forms.add(deaccent(f)); }
          for (const f of forms) addText(f, { e }, true);
        }
      }
    }
    const alt = (xs: string[], flexSpace: boolean) => xs.sort((a, b) => b.length - a.length)
      .map(x => { const r = escapeRe(x); return flexSpace ? r.replace(/ +/g, '(?:\\s|&nbsp;|&#160;|\\+|%20)+') : r; }).join('|');
    this.secretRe = secretAlts.length ? new RegExp(`${S_BEFORE}(?:${alt(secretAlts, false)})${S_AFTER}`, 'g') : null;
    this.textRe = textAlts.size ? new RegExp(`${B_BEFORE}(?:${alt([...textAlts], true)})${B_AFTER}`, 'giu') : null;
    // The same amounts with a decimal part (1 or 2 digits): the integer part is replaced, the decimals stay.
    this.amountDecRe = amountAlts.size ? new RegExp(`${B_BEFORE}(?:${alt([...amountAlts], false)})(?=[.,]\\d{1,2}(?![\\p{N}]))`, 'gu') : null;
  }

  // ---------------- rendering ----------------
  count(cat: Category, loc: string, e?: Entry): void {
    if (this.quiet) return;
    if (e) e.hits++;
    this.occurrences.set(cat, (this.occurrences.get(cat) || 0) + 1);
    const k = `${loc} ${cat}`; this.locations.set(k, (this.locations.get(k) || 0) + 1);
  }
  placeholderFor(cat: Category, value: string, loc: string): string {
    const e = this.secret(cat, value); if (!e.placeholder) this.assign(e);
    this.count(cat, loc, e); return e.placeholder;
  }
  renderRut(e: Entry, sample: string, fmt?: RutFmt): string {
    const f = e.fake!, dv = rutDv(f);
    const lowerK = /k$/.test(sample);
    const out = (() => {
      switch (fmt) {
        case 'dotted-dash': return `${dotted(f)}-${dv}`;
        case 'nodash': return `${f}${dv}`;
        case 'body': return f;
        case 'dotted-body': return dotted(f);
        case 'dash': return `${f}-${dv}`;
        default: {
          if (/^\d{1,2}\.\d{3}\.\d{3}[-‐‑][\dkK]$/.test(sample)) return `${dotted(f)}${sample.slice(-2, -1)}${dv}`;
          if (/[-‐‑][\dkK]$/.test(sample)) return `${f}-${dv}`;
          if (/\./.test(sample)) return dotted(f);
          return digitsOf(sample).length > e.original.length ? `${f}${dv}` : f;
        }
      }
    })();
    return lowerK ? out.replace(/K$/, 'k') : out;
  }
  rutValue(body: string, sample: string, loc: string): string {
    const e = this.rut(body); if (!e.fake) this.assign(e);
    this.count('RUT', loc, e); return this.renderRut(e, sample.trim());
  }
  fakeDvFor(origBody: string): string | null {
    const e = this.find('RUT', origBody.replace(/^0+/, '')); return e?.fake ? rutDv(e.fake) : null;
  }

  private renderText(v: TextVariant, m: string): string {
    const e = v.e;
    switch (e.cat) {
      case 'RUT': return this.renderRut(e, m, v.fmt);
      case 'AMOUNT': case 'PHONE': {
        const fake = e.cat === 'PHONE' && digitsOf(m).length === e.fake!.length + 2 ? '56' + e.fake : e.fake!;
        return mapDigits(m, fake);
      }
      case 'EMAIL': return /%40/i.test(m) ? e.placeholder.replace('@', '%40') : e.placeholder;
      default: return caseLike(m, e.placeholder);
    }
  }

  // Rewrite every known value and every detector hit in one string (pass 2).
  sweep(text: string, kind: Kind, loc: string): string {
    if (!text) return text;
    let t = text;
    if (this.secretRe) t = t.replace(this.secretRe, m => { const e = this.secretVariants.get(m); if (!e) return m; this.count(e.cat, loc, e); return e.placeholder; });
    for (const e of this.longSecrets) if (t.includes(e.original)) { t = t.split(e.original).join(e.placeholder); this.count(e.cat, loc, e); }
    if (this.textRe) t = t.replace(this.textRe, m => {
      const v = this.textVariants.get(canon(m)) ?? this.textVariants.get(canon(m, true));
      if (!v || (kind === 'url' && v.e.vocab)) return m; this.count(v.e.cat, loc, v.e); return this.renderText(v, m);
    });
    if (this.amountDecRe) t = t.replace(this.amountDecRe, m => {
      const v = this.textVariants.get(canon(m)); if (!v || v.e.cat !== 'AMOUNT') return m;
      this.count('AMOUNT', loc, v.e); return this.renderText(v, m);
    });
    t = t.replace(JWT_RE, m => this.placeholderFor('TOKEN', m, loc));
    t = t.replace(RUT_RE, (m, body: string, dv: string) => {
      const b = body.replace(/\./g, '').replace(/^0+/, '');
      if (this.fakes.rut.has(b) || rutDv(b) !== dv.toUpperCase()) return m;
      return this.rutValue(b, m, loc);
    });
    t = t.replace(EMAIL_RE, (m, tld: string) => {
      if (!isEmailMatch(m, tld) || /^user\d+(@|%40)example\.com$/i.test(m)) return m;
      const e = this.email(m); if (!e.placeholder) this.assign(e);
      this.count('EMAIL', loc, e); return /%40/i.test(m) ? e.placeholder.replace('@', '%40') : e.placeholder;
    });
    const phone = (m: string, onlyKnown: boolean) => {
      const d = nationalPhone(m) ?? digitsOf(m);
      if (this.fakes.phone.has(d)) return m;
      if (onlyKnown && !this.find('PHONE', d)) return m;
      const e = this.phone(m); if (!e) return m; if (!e.fake) this.assign(e);
      this.count('PHONE', loc, e); return mapDigits(m, digitsOf(m).length === e.fake!.length + 2 ? '56' + e.fake : e.fake!);
    };
    t = t.replace(PHONE_RE, m => phone(m, false));
    t = t.replace(MOBILE_RE, m => phone(m, true));
    if (kind === 'text') t = t.replace(AMOUNT_RE, (m, int: string) => {
      const d = digitsOf(int).replace(/^0+/, '');
      if (this.fakes.amount.has(d)) return m;
      const e = this.amount(d); if (!e) return m; if (!e.fake) this.assign(e);
      this.count('AMOUNT', loc, e); return m.replace(int, mapDigits(int, e.fake!));
    });
    return t;
  }

  // Same rewrite, not counted: for the report's own labels (field names can hold data, e.g. JSON keyed by RUT).
  scrub(text: string): string { this.quiet = true; try { return this.sweep(text, 'text', 'report'); } finally { this.quiet = false; } }

  // Personal-data placeholders with where each was learned and how many times it was replaced. Never the originals.
  learned(): { placeholder: string; category: Category; source: string; replacements: number }[] {
    return [...this.entries.values()].filter(e => !SECRET.has(e.cat))
      .map(e => ({ placeholder: e.placeholder, category: e.cat, source: this.scrub(e.src), replacements: e.hits }));
  }

  // Detectors only (pass 1): register what the regexes find, change nothing.
  detect(text: string, kind: Kind, learnJwt: (payload: unknown) => void): void {
    if (!text) return;
    for (const m of text.matchAll(JWT_RE)) {
      this.secret('TOKEN', m[0], 'JWT shape');
      try { learnJwt(JSON.parse(Buffer.from(m[0].split('.')[1], 'base64url').toString('utf8'))); } catch { /* not a JWT after all */ }
    }
    for (const m of text.matchAll(RUT_RE)) { const b = m[1].replace(/\./g, '').replace(/^0+/, ''); if (rutDv(b) === m[2].toUpperCase()) this.rut(b, 'RUT shape (valid check digit)'); }
    for (const m of text.matchAll(EMAIL_RE)) if (isEmailMatch(m[0], m[1])) this.email(m[0], 'e-mail shape');
    for (const m of text.matchAll(PHONE_RE)) this.phone(m[0], '+56 phone shape');
    if (kind === 'text') for (const m of text.matchAll(AMOUNT_RE)) this.amount(m[1], '$ amount shape');
  }

  // Does this text still show something sensitive? (screenshots, leak check)
  sensitive(text: string): boolean {
    if (!text) return false;
    const hit = (re: RegExp | null) => { if (!re) return false; re.lastIndex = 0; const r = re.test(text); re.lastIndex = 0; return r; };
    if (hit(this.secretRe) || hit(this.textRe) || hit(this.amountDecRe)) return true;
    for (const e of this.longSecrets) if (text.includes(e.original)) return true;
    if (new RegExp(JWT_RE.source).test(text)) return true;
    for (const m of text.matchAll(RUT_RE)) { const b = m[1].replace(/\./g, '').replace(/^0+/, ''); if (rutDv(b) === m[2].toUpperCase() && !this.fakes.rut.has(b)) return true; }
    for (const m of text.matchAll(EMAIL_RE)) if (isEmailMatch(m[0], m[1]) && !/^user\d+(@|%40)example\.com$/i.test(m[0])) return true;
    for (const m of text.matchAll(PHONE_RE)) { const d = nationalPhone(m[0]); if (d && !this.fakes.phone.has(d)) return true; }
    for (const m of text.matchAll(AMOUNT_RE)) if (!this.fakes.amount.has(digitsOf(m[1]).replace(/^0+/, ''))) return true;
    return false;
  }

  // Leak check: does any ORIGINAL value survive in the output? (placeholders and fakes do not count)
  leaks(text: string, kind: Kind = 'text'): Category[] {
    const found = new Set<Category>();
    if (!text) return [];
    const scan = (re: RegExp | null, resolve: (m: string) => Category | null) => {
      if (!re) return; re.lastIndex = 0;
      for (const m of text.matchAll(re)) { const c = resolve(m[0]); if (c) found.add(c); }
    };
    scan(this.secretRe, m => this.secretVariants.get(m)?.cat ?? null);
    scan(this.textRe, m => {
      const v = this.textVariants.get(canon(m)) ?? this.textVariants.get(canon(m, true)); if (!v || (kind === 'url' && v.e.vocab)) return null;
      // A fake RUT or amount can coincide with a body/amount variant of an original only by chance: ignore fakes.
      const d = digitsOf(m);
      if (v.e.cat === 'RUT' && this.fakes.rut.has(d.length > 8 ? d.slice(0, -1) : d)) return null;
      if (v.e.cat === 'AMOUNT' && this.fakes.amount.has(d)) return null;
      return v.e.cat;
    });
    scan(this.amountDecRe, m => { const v = this.textVariants.get(canon(m)); return v && v.e.cat === 'AMOUNT' && !this.fakes.amount.has(digitsOf(m)) ? 'AMOUNT' : null; });
    for (const e of this.longSecrets) { const mid = e.original.slice(Math.floor(e.original.length / 2), Math.floor(e.original.length / 2) + 64); if (text.includes(mid)) found.add(e.cat); }
    if (new RegExp(JWT_RE.source).test(text)) found.add('TOKEN');
    for (const m of text.matchAll(RUT_RE)) { const b = m[1].replace(/\./g, '').replace(/^0+/, ''); if (rutDv(b) === m[2].toUpperCase() && !this.fakes.rut.has(b)) found.add('RUT'); }
    for (const m of text.matchAll(EMAIL_RE)) if (isEmailMatch(m[0], m[1]) && !/^user\d+(@|%40)example\.com$/i.test(m[0])) found.add('EMAIL');
    for (const m of text.matchAll(PHONE_RE)) { const d = nationalPhone(m[0]); if (d && !this.fakes.phone.has(d)) found.add('PHONE'); }
    return [...found];
  }

  summary(): { category: Category; distinct: number; occurrences: number; placeholders: string[] }[] {
    const by = new Map<Category, Entry[]>();
    for (const e of this.entries.values()) { const l = by.get(e.cat) || []; l.push(e); by.set(e.cat, l); }
    return [...by.entries()].map(([category, es]) => ({
      category, distinct: es.length, occurrences: this.occurrences.get(category) || 0,
      // Placeholders and fakes only. Never the originals.
      placeholders: es.slice(0, 50).map(e => e.placeholder),
    }));
  }
}
