// Encodings a value can take inside a HAR: URL (UTF-8 and Latin-1, with + or %20), HTML entities, JSON \u escapes.
import { deaccent } from './rules.ts';

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', uuml: 'ü',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', Uuml: 'Ü',
  agrave: 'à', egrave: 'è', ccedil: 'ç', Ccedil: 'Ç', ordf: 'ª', ordm: 'º', deg: '°',
};
const NAMED_REV = new Map(Object.entries(NAMED).filter(([, v]) => /[^\x00-\x7f]/.test(v) && v !== ' ').map(([k, v]) => [v, k]));

export function htmlDecode(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[A-Za-z]+);/g, (m, e: string) => {
    if (e[0] === '#') { const c = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(c) && c >= 0 && c <= 0x10FFFF ? String.fromCodePoint(c) : m; }
    return NAMED[e] ?? NAMED[e.toLowerCase()] ?? m;
  });
}
export const htmlEncodeAttr = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function pctDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { /* not UTF-8: legacy Latin-1 forms */ }
  return s.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}
export const formDecode = (s: string): string => pctDecode(s.replace(/\+/g, ' '));

const latin1Encode = (s: string): string => s.replace(/[^A-Za-z0-9\-_.!~*'()]/g, c => {
  const n = c.charCodeAt(0);
  return n < 256 ? '%' + n.toString(16).toUpperCase().padStart(2, '0') : encodeURIComponent(c);
});
const jsonU = (s: string): string => s.replace(/[\u0080-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const htmlNamed = (s: string): string => s.replace(/[^\x00-\x7f]/g, c => NAMED_REV.has(c) ? `&${NAMED_REV.get(c)};` : c);
const htmlDec = (s: string): string => s.replace(/[^\x00-\x7f]/g, c => `&#${c.codePointAt(0)};`);
const htmlHex = (s: string): string => s.replace(/[^\x00-\x7f]/g, c => `&#x${c.codePointAt(0)!.toString(16).toUpperCase()};`);

// All the ways `raw` may be written in a request or response body.
export function encodings(raw: string): string[] {
  const out = new Set<string>([raw]);
  const u = encodeURIComponent(raw);
  out.add(u); out.add(u.replace(/%20/g, '+'));
  const l = latin1Encode(raw); out.add(l); out.add(l.replace(/%20/g, '+'));
  out.add(jsonU(raw)); out.add(jsonU(raw).replace(/\\u([0-9a-f]{4})/g, (_m, h: string) => '\\u' + h.toUpperCase()));
  out.add(htmlNamed(raw)); out.add(htmlDec(raw)); out.add(htmlHex(raw)); out.add(htmlHex(raw).replace(/&#x([0-9A-F]+);/g, (_m, h: string) => `&#x${h.toLowerCase()};`));
  out.add(u.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase())); out.add(l.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase()));
  out.add(raw.replace(/&/g, '&amp;'));
  return [...out].filter(Boolean);
}

// Inverse of `encodings`, folded for lookup: same key for every spelling of the same value.
export function canon(s: string, plusIsSpace = false): string {
  let t = s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  t = htmlDecode(t);
  if (plusIsSpace) t = t.replace(/\+/g, ' ');
  if (/%[0-9A-Fa-f]{2}/.test(t)) t = pctDecode(t);
  return deaccent(t).replace(/\s+/g, ' ').trim().toLowerCase();
}

export const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Keep the letter case of what was matched: DANIEL -> NAME1, daniel -> name1, Daniel -> Name1.
export function caseLike(sample: string, placeholder: string): string {
  const letters = sample.replace(/%[0-9A-Fa-f]{2}|&#?\w+;|\\u[0-9a-fA-F]{4}/g, '').replace(/[^\p{L}]/gu, '');
  if (!letters) return placeholder;
  if (letters === letters.toUpperCase()) return placeholder.toUpperCase();
  if (letters === letters.toLowerCase()) return placeholder.toLowerCase();
  return placeholder[0].toUpperCase() + placeholder.slice(1).toLowerCase();
}

// Put `fake` digits into the shape of `sample`, right-aligned: ("$ 150.000", "100001") -> "$ 100.001".
export function mapDigits(sample: string, fake: string): string {
  const chars = [...sample]; let j = fake.length - 1;
  for (let i = chars.length - 1; i >= 0 && j >= 0; i--) if (/\d/.test(chars[i])) chars[i] = fake[j--];
  return chars.join('');
}
