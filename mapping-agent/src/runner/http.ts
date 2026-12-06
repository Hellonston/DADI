// HTTP with a portal session, the way the browser does it: session cookies, redirects followed by hand (to learn
// the ids in Location), the page state of every HTML response kept for the next form, charset-aware decoding.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ProxyAgent, type Dispatcher } from "undici";
import * as U from "../core/universal.js";
import { urlsplit } from "../core/py.js";

export const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 DADI-run/1";
const TIMEOUT = Number(process.env.DADI_HTTP_TIMEOUT || "30") * 1000;
const SESSION_TTL = 20 * 60;

export class Failure extends Error {}

export type Res = { status: number; url: string; mime: string; headers: [string, string][]; text: string; raw: Buffer; charset?: string; trace?: any[] };

/** Bytes of a string in a charset (latin1-like charsets: 1 byte, '?' when it does not fit). */
function encodeBytes(s: string, charset: string): Buffer {
  const cs = charset.toLowerCase();
  if (/^(iso-8859-1|latin-?1|windows-1252|cp1252|us-ascii|ascii)$/.test(cs)) {
    return Buffer.from(Array.from(s).map((ch) => { const c = ch.codePointAt(0)!; return c < 256 ? c : 63; }));
  }
  return Buffer.from(s, "utf8");
}

/** urllib.parse.quote_plus / quote with safe="" in a charset. */
export function quotePlus(s: string, charset = "utf-8", plus = true): string {
  let out = "";
  for (const b of encodeBytes(s, charset)) {
    const ch = String.fromCharCode(b);
    if (/[A-Za-z0-9_.\-~]/.test(ch)) out += ch;
    else if (b === 32 && plus) out += "+";
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

export const urlencode = (pairs: [string, string][] | Record<string, string>, charset = "utf-8") =>
  (Array.isArray(pairs) ? pairs : Object.entries(pairs)).map(([k, v]) => `${quotePlus(String(k), charset)}=${quotePlus(String(v), charset)}`).join("&");

export function urlunsplit(scheme: string, netloc: string, path: string, query: string): string {
  return `${scheme ? scheme + ":" : ""}${netloc ? "//" + netloc : ""}${path}${query ? "?" + query : ""}`;
}

export function urljoin(base: string, ref: string): string {
  try {
    return new URL(ref, base).toString();
  } catch {
    return ref;
  }
}

const isLocal = (host: string) => host === "localhost" || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
let proxyAgent: Dispatcher | null = null;
function dispatcherFor(u: URL): Dispatcher | undefined {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!proxy || u.protocol !== "https:" || isLocal(u.hostname)) return undefined;
  proxyAgent ||= new ProxyAgent(proxy);
  return proxyAgent;
}

function decode(raw: Buffer, mime: string): [string, string] {
  let cs = (/charset=([\w-]+)/i.exec(mime) || [])[1];
  if (!cs) {
    const m = /<meta[^>]+charset=["']?([\w-]+)/i.exec(raw.subarray(0, 3000).toString("latin1"));
    cs = m ? m[1] : "utf-8";
  }
  try {
    return [new TextDecoder(cs.toLowerCase(), { fatal: false }).decode(raw), cs];
  } catch {
    return [new TextDecoder("utf-8").decode(raw), cs];
  }
}

export class Session {
  origin: string;
  cookies: Record<string, string> = {};
  ctx: Record<string, string> = {};
  pages: Record<string, string> = {};
  lastHtml: string | null = null;
  last: Res | null = null;
  logged = false;
  trace: any[] = [];
  statePath: string | null;

  constructor(public replay: any, stateDir?: string | null, user?: string | null) {
    this.origin = replay.origin || `https://${replay.site}`;
    const key = createHash("sha256").update(`${replay.id ?? "None"}|${user ?? "None"}`).digest("hex").slice(0, 16);
    this.statePath = stateDir ? join(stateDir, `${key}.json`) : null;
    if (this.statePath && existsSync(this.statePath)) {
      try {
        const st = JSON.parse(readFileSync(this.statePath, "utf8"));
        if (Date.now() / 1000 - (st.t || 0) < SESSION_TTL) {
          this.cookies = st.cookies || {};
          this.ctx = st.ctx || {};
          this.logged = !!st.logged;
        }
      } catch { /* a broken state file is a fresh session */ }
    }
  }

  save() {
    if (!this.statePath) return;
    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
    const tmp = this.statePath + ".tmp";
    const ctx = Object.fromEntries(Object.entries(this.ctx).filter(([, v]) => v.length < 4000));
    writeFileSync(tmp, JSON.stringify({ t: Date.now() / 1000, cookies: this.cookies, ctx, logged: this.logged }), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.statePath);
  }

  forget() {
    this.cookies = {};
    this.ctx = {};
    this.logged = false;
    if (this.statePath && existsSync(this.statePath)) rmSync(this.statePath);
  }

  /** One request with the session cookies; follows redirects like the browser. Returns the final response. */
  async request(method: string, url: string, body?: string | Buffer | null, ctype?: string | null, headers?: Record<string, string>, referer?: string | null): Promise<Res> {
    let cur = url, m = method, b = body ?? null;
    for (let hop = 0; hop < 8; hop++) {
      const u = urlsplit(cur);
      if (`${u.scheme}://${u.netloc}` !== this.origin && u.netloc !== urlsplit(this.origin).netloc) {
        throw new Failure(`Blocked: ${u.netloc} is not the mapped site (${this.origin})`);
      }
      const h: Record<string, string> = { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "es-CL,es;q=0.9", ...(headers || {}) };
      if (Object.keys(this.cookies).length) h.Cookie = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join("; ");
      if (referer) h.Referer = referer;
      if (b !== null) h["Content-Type"] = ctype || "application/x-www-form-urlencoded";
      const t0 = Date.now();
      let res: Response;
      try {
        const target = new URL(cur);
        res = await fetch(target, { method: m, headers: h, body: b === null ? undefined : b, redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT), ...(dispatcherFor(target) ? { dispatcher: dispatcherFor(target) } : {}) } as any);
      } catch (ex: any) {
        throw new Failure(`Could not connect to ${u.netloc}: ${ex?.cause?.message || ex?.message || ex}`);
      }
      const raw = Buffer.from(await res.arrayBuffer());
      const hdrs: [string, string][] = [];
      res.headers.forEach((v, k) => { if (k !== "set-cookie") hdrs.push([k, v]); });
      for (const sc of res.headers.getSetCookie()) {
        hdrs.push(["set-cookie", sc]);
        const kv = sc.split(";")[0];
        const i = kv.indexOf("=");
        const n = (i >= 0 ? kv.slice(0, i) : kv).trim(), val = i >= 0 ? kv.slice(i + 1) : "";
        if (/expires=[^;]*19[78]\d|max-age=0/i.test(sc) || val === "") delete this.cookies[n];
        else this.cookies[n] = val.trim();
      }
      this.trace.push({ step: `${m} ${u.path}${u.query ? "?" + u.query : ""}`.slice(0, 160), status: res.status, ms: Date.now() - t0 });
      const loc = res.headers.get("location");
      if ([301, 302, 303, 307, 308].includes(res.status) && loc) {
        for (const [p, v] of U.responseValues("", "", [["Location", loc]])) this.ctx[p] = v;
        referer = cur;
        cur = urljoin(cur, loc);
        if (res.status !== 307 && res.status !== 308) {
          m = "GET";
          b = null;
        }
        continue;
      }
      const mime = res.headers.get("content-type") || "";
      const [text, charset] = decode(raw, mime);
      const out: Res = { status: res.status, url: cur, mime, headers: hdrs, text, raw, charset };
      this.learn(out);
      return out;
    }
    throw new Failure("Too many redirects");
  }

  learn(res: Res) {
    this.last = res;
    for (const [p, v] of U.responseValues(res.text, res.mime, res.headers)) this.ctx[p] = v;
    const t = res.text;
    if (t.includes("<input") || t.includes("<form") || t.includes("<select")) {
      const path = urlsplit(res.url).path;
      if (t.trimStart().startsWith("<?xml") || t.slice(0, 300).includes("<partial-response")) {
        this.pages[path] = (this.pages[path] || "") + "\n" + t; // partial response: appended to the page
      } else {
        this.pages[path] = t;
        this.lastHtml = t;
      }
    }
  }
}
