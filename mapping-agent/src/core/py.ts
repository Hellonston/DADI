// Small helpers that behave like the Python standard library functions the first version of the mapping used
// (urllib.parse.urlsplit / parse_qsl, json.dumps, html.unescape, unicodedata NFKD). Keeping the same behaviour keeps
// the outputs (and the registry fingerprints) identical between versions.
import { createHash } from "node:crypto";
import { decodeHTML } from "entities";

export type Split = { scheme: string; netloc: string; path: string; query: string; fragment: string };

export function urlsplit(url: string | null | undefined): Split {
  let rest = (url ?? "").replace(/^[\x00-\x20]+/, "");
  let scheme = "";
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(rest);
  if (m) {
    scheme = m[1].toLowerCase();
    rest = rest.slice(m[0].length);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    const end = rest.slice(2).search(/[/?#]/);
    netloc = end < 0 ? rest.slice(2) : rest.slice(2, 2 + end);
    rest = end < 0 ? "" : rest.slice(2 + end);
  }
  let fragment = "";
  const h = rest.indexOf("#");
  if (h >= 0) {
    fragment = rest.slice(h + 1);
    rest = rest.slice(0, h);
  }
  let query = "";
  const q = rest.indexOf("?");
  if (q >= 0) {
    query = rest.slice(q + 1);
    rest = rest.slice(0, q);
  }
  return { scheme, netloc, path: rest, query, fragment };
}

export function unquote(s: string): string {
  if (!s.includes("%")) return s;
  const bytes: number[] = [];
  let out = "";
  const flush = () => {
    if (bytes.length) {
      out += new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
      bytes.length = 0;
    }
  };
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
      bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      flush();
      out += s[i];
    }
  }
  flush();
  return out;
}

/** urllib.parse.parse_qsl: '&' separated, '+' is a space, blank values dropped unless keepBlank. */
export function parseQsl(qs: string | null | undefined, keepBlank = false): [string, string][] {
  const out: [string, string][] = [];
  for (const nv of (qs ?? "").split("&")) {
    if (!nv) continue;
    const i = nv.indexOf("=");
    let name: string, value: string;
    if (i < 0) {
      if (!keepBlank) continue;
      name = nv;
      value = "";
    } else {
      name = nv.slice(0, i);
      value = nv.slice(i + 1);
    }
    if (value.length || keepBlank) out.push([unquote(name.replace(/\+/g, " ")), unquote(value.replace(/\+/g, " "))]);
  }
  return out;
}

export function urlencode(pairs: [string, string][]): string {
  const q = (s: string) => encodeURIComponent(s).replace(/%20/g, "+").replace(/[!'()*~]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%7E/g, "~");
  return pairs.map(([k, v]) => `${q(k)}=${q(v)}`).join("&");
}

export const unescapeHtml = (s: string) => decodeHTML(s ?? "");

/** NFKD + drop non-ASCII, like unicodedata.normalize("NFKD", t).encode("ascii", "ignore").decode(). */
export const asciiFold = (t: unknown) => String(t ?? "").normalize("NFKD").replace(/[^\x00-\x7f]/g, "");

/** json.dumps with Python's default separators; sortKeys and ensureAscii like Python's flags. */
export function pyDumps(obj: unknown, opts: { sortKeys?: boolean; ensureAscii?: boolean } = {}): string {
  const ea = opts.ensureAscii ?? true;
  const str = (s: string) => {
    const j = JSON.stringify(s);
    return ea ? j.replace(/[^\x20-\x7e]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")) : j;
  };
  const enc = (v: any): string => {
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : v > 0 ? "Infinity" : v < 0 ? "-Infinity" : "NaN";
    if (typeof v === "string") return str(v);
    if (Array.isArray(v)) return "[" + v.map(enc).join(", ") + "]";
    if (v instanceof Map) v = Object.fromEntries(v);
    let keys = Object.keys(v);
    if (opts.sortKeys) keys = keys.sort(pyCmp);
    return "{" + keys.map((k) => `${str(k)}: ${enc(v[k])}`).join(", ") + "}";
  };
  return enc(obj);
}

/** Python ordering for str/number/None-free values and lists of them (sorted()). */
export function pyCmp(a: any, b: any): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = pyCmp(a[i], b[i]);
      if (c) return c;
    }
    return a.length - b.length;
  }
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  const sa = String(a), sb = String(b);
  // code point order (Python compares str by code points)
  const ca = Array.from(sa), cb = Array.from(sb);
  for (let i = 0; i < Math.min(ca.length, cb.length); i++) {
    const d = ca[i].codePointAt(0)! - cb[i].codePointAt(0)!;
    if (d) return d;
  }
  return ca.length - cb.length;
}

export const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

export function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");
}

/** All matches of a global regex as RegExpExecArray (like re.finditer). */
export function finditer(re: RegExp, text: string): RegExpExecArray[] {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  const out: RegExpExecArray[] = [];
  let m: RegExpExecArray | null;
  while ((m = g.exec(text)) !== null) {
    out.push(m);
    if (m[0] === "") g.lastIndex++;
  }
  return out;
}

export const isStr = (v: unknown): v is string => typeof v === "string";
export const isScalar = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
/** str() of a value the way Python prints it in the places the mapping does it (None, True, False). */
export function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "object") return pyDumps(v, { ensureAscii: false });
  return String(v);
}
export const isDict = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
export const lastN = <T>(a: T[], n: number) => (n <= 0 ? [] : a.slice(-n));
