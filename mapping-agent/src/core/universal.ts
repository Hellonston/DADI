// DADI universal rules: they hold for any site and any stack, with nothing specific to one portal.
// Used by the mapper (when mapping) and by dadi-run (when replaying), so both read responses the same way.
//
// The telemetry host list, the first-party telemetry paths and the id inference in URL paths come from
// har2sdk (MIT, Copyright (c) 2026 Mersbyte, https://github.com/Mersbyte/har2sdk). See NOTICE.
import { Parser } from "htmlparser2";
import { asciiFold, escapeRe, finditer, isDict, parseQsl, sha1, unescapeHtml, urlsplit } from "./py.js";

// ---------------------------------------------------------------- noise (har2sdk, MIT)
export const TRACKER_HOSTS = [
  "google-analytics.com", "analytics.google.com", "googletagmanager.com", "doubleclick.net", "googlesyndication.com",
  "googleadservices.com", "adservice.google.com", "stats.g.doubleclick.net", "facebook.net", "connect.facebook.net",
  "segment.io", "segment.com", "mixpanel.com", "amplitude.com", "hotjar.com", "hotjar.io", "sentry.io", "fullstory.com",
  "datadoghq.com", "datadoghq.eu", "browser-intake-datadoghq.com", "nr-data.net", "newrelic.com", "clarity.ms",
  "bat.bing.com", "ads.linkedin.com", "analytics.tiktok.com", "intercom.io", "intercomcdn.com", "launchdarkly.com",
  "posthog.com", "heapanalytics.com", "quantserve.com", "scorecardresearch.com", "cloudflareinsights.com", "rum.hlx.page",
  "m.stripe.network", "pendo.io", "logrocket.io", "lr-ingest.io", "bugsnag.com", "rollbar.com", "onesignal.com",
  "branch.io", "appsflyer.com", "adjust.com", "criteo.com", "taboola.com", "outbrain.com",
  "firebaselogging-pa.googleapis.com", "firebaselogging.googleapis.com", "firebaseinstallations.googleapis.com",
  "recaptcha.net", "mc.yandex.ru", "mc.yandex.com", "r.stripe.com", "m.stripe.com", "cookielaw.org", "onetrust.com",
  "tr.snapchat.com", "sc-static.net", "ct.pinterest.com", "analytics.twitter.com", "ads-twitter.com",
  "track.hubspot.com", "hs-analytics.net", "hs-banner.com", "optimizely.com", "braze.com", "braze.eu",
  "statsigapi.net", "plausible.io", "stats.wp.com", "mxpnl.com", "sentry-cdn.com", "smartlook.com", "mouseflow.com",
  "adsrvr.org", "doubleverify.com", "cookiebot.com", "usercentrics.eu", "trustarc.com",
  // not in har2sdk: common on Latin American portals
  "fonts.googleapis.com", "fonts.gstatic.com", "matomo.cloud", "piwik.pro", "yandex.ru", "zopim.com", "tawk.to",
];

export function isTrackerHost(host: string | null | undefined): boolean {
  const h = (host || "").toLowerCase().split(":")[0];
  return TRACKER_HOSTS.some((t) => h === t || h.endsWith("." + t));
}

/** A POST/PUT whose response carries no data (204, empty or a bare {ok}): that is what beacons look like. */
export function fireAndForget(method: string, status: number, resText: string, resJson: unknown): boolean {
  if (["GET", "HEAD", "DELETE"].includes(method)) return false;
  if (status === 202 || status === 204 || !(resText || "").trim()) return true;
  if (resJson !== null && resJson !== undefined) return isDict(resJson) && Object.keys(resJson).length <= 2;
  return false;
}

/** Telemetry served from the site's own origin (known paths from har2sdk). */
export function firstPartyTelemetry(method: string, host: string, path: string, query: string, status: number, resText: string, resJson: unknown): boolean {
  const qk = parseQsl(query || "").map(([k]) => k);
  const hn = (host || "").split(":")[0];
  if (/^\/(g|j|r)\/collect$|^\/collect$/.test(path) && (qk.includes("tid") || qk.includes("v") || method === "POST")) return true;
  if (/^\/_vercel\/(insights|speed-insights)(\/|$)|^\/cdn-cgi\/(rum|challenge-platform|beacon|trace)(\/|$)/.test(path)) return true;
  if (/^\/api\/\d+\/(envelope|store)\/?$/.test(path) && method === "POST") return true;
  if (/(^|\/)(rum|beacon|telemetry)(\/|$)/.test(path) && fireAndForget(method, status, resText, resJson)) return true;
  if (hn === "play.google.com" && path === "/log") return true;
  if (/(^|\.)(google|gstatic)\.com$/.test(hn) && path.startsWith("/recaptcha/")) return true;
  return false;
}

// Anti-bot, WAF and CDN endpoints (Imperva/Incapsula, Cloudflare, Akamai, PerimeterX, DataDome, Distil):
// infrastructure the browser talks to on the site's own host, never a business action.
export const ANTIBOT_PATH = /(^|\/)(_Incapsula_Resource|cdn-cgi\/(challenge-platform|bm|l|rum|beacon|trace)|akam\/\d+|_bm\/|_sec\/cp_challenge|__imp_apg__|distil_r_\w+|_px\w*\/|px\/[\w-]+\/(xhr|collect|init)|\.well-known\/sgcaptcha)/i;
export const WAF_COOKIE = /\b(incap_ses_\w+|visid_incap_\w+|nlbi_\w+|__cf_bm|cf_clearance|_abck|bm_sz|ak_bmsc|datadome|_px\w+|reese84)=/i;
// Language switches: the same site again in another language, not an action.
export const LANG_SWITCH = /(update|set|change|switch|select)[_-]?lang(uage)?\b|\/i18n\/setlang|\/lang(uage)?\/[a-z]{2}([_-][a-z]{2})?\/?$/i;
export const LANG_PARAM = /^(languageId|lang|language|locale|lng|hl|culture|idioma)$/i;
const RETURN_PARAM = /^(redirect|redirect_?url|return|return_?url|return_?to|returnurl|next|back|from|referer|ref|url|r)$/i;

export const antibot = (path: string | null | undefined) => ANTIBOT_PATH.test(path || "");

/** Real-user-monitoring beacons: many short keys whose values are all numbers (navigation timing). */
export function timingBeacon(params: Record<string, unknown>): boolean {
  const keys = Object.keys(params);
  if (keys.length < 8) return false;
  const short = keys.filter((k) => k.length <= 4).length;
  const numeric = keys.filter((k) => {
    const v = params[k];
    return v !== null && v !== undefined && /^-?\d+(\.\d+)?$/.test(String(v).trim());
  }).length;
  return short >= 0.8 * keys.length && numeric >= 0.8 * keys.length;
}

/** A request that only switches the UI language (it redirects back to the same content). */
export function languageSwitch(method: string, path: string, query: string, status: number): boolean {
  if (LANG_SWITCH.test(path || "")) return true;
  const keys = parseQsl(query || "", true).map(([k]) => k);
  return String(method).toUpperCase() === "GET" && [301, 302, 303, 307, 308].includes(status) && keys.some((k) => LANG_PARAM.test(k)) &&
    keys.every((k) => LANG_PARAM.test(k) || RETURN_PARAM.test(k));
}

export const STATIC_EXT = /\.(js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|m4a|wasm)$/i;
export const STATIC_MIME = /^(image|font|audio|video)\/|javascript|ecmascript|text\/css/i;
// A published document (a file name with a document extension, even with an id segment after it, as CMSs serve them) with no
// query other than a cache buster: content to read, not an operation with inputs.
export const STATIC_DOC = /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|zip|rar|7z)(\/|$)/i;
const CACHE_KEYS = /^(t|v|ver|version|_|ts|rnd|download|dl|inline)$/i;
export function staticDocument(path: string, query: string): boolean {
  if (!STATIC_DOC.test(path)) return false;
  return (query || "").split("&").filter(Boolean).every((kv) => {
    const k = kv.split("=")[0].replace(/\+/g, " ");
    try { return CACHE_KEYS.test(decodeURIComponent(k)); } catch { return CACHE_KEYS.test(k); }
  });
}

// ---------------------------------------------------------------- ids in URL paths (har2sdk, MIT)
const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const INT = /^-?\d+$/;
const HEXID = /^[0-9a-f]{12,}$/i;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DATE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/;
const PREFIXED = /^[A-Za-z]{1,6}[_-][A-Za-z0-9]{6,}$/;
const VERSION = /^v\d+(\.\d+)*$/i;
const EMAIL = /^[^\s@/]+@[^\s@/]+\.[A-Za-z]{2,}$/;
const PHONE = /^\+\d{7,15}$/;
const API_WORD = /^(api|apis|rest|version|versions|v)$/i;
const RUT = /^\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]$/; // not in har2sdk: Chilean RUT/RUN
const FILENAME = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const FILE_VARIANT = /^(.+?[-_])([0-9]+|[a-f0-9]{12,})(\.[A-Za-z][A-Za-z0-9]{0,9})$/i;

export function looksLikeWords(seg: string): boolean {
  const runs = seg.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) || [];
  const wordy = runs.filter((r) => r.length >= 3 && /[aeiouy]/i.test(r)).reduce((n, r) => n + r.length, 0);
  const total = seg.replace(/[^A-Za-z0-9]/g, "").length || 1;
  return wordy / total >= 0.7;
}

/** Is this path segment a value (an id) rather than the name of a resource? */
export function isValueSegment(seg: string, prev?: string | null): boolean {
  if (!seg || VERSION.test(seg)) return false;
  if (DATE.test(seg) || EMAIL.test(seg) || PHONE.test(seg) || RUT.test(seg) || UUID.test(seg) || ULID.test(seg)) return true;
  if (FILENAME.test(seg)) return false;
  if (/\s/.test(seg.trim()) || Array.from(seg).length > 80) return true;
  if (/^\d$/.test(seg) && prev && API_WORD.test(prev)) return false;
  if (INT.test(seg)) return true;
  if (HEXID.test(seg) && /\d/.test(seg)) return true;
  if (PREFIXED.test(seg) && /\d/.test(seg) && !looksLikeWords(seg)) return true;
  if (seg.length >= 16 && /^[A-Za-z0-9_\-.~]+$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg) && !looksLikeWords(seg)) return true;
  if (/^[a-z0-9]+(-[a-z0-9]+)+-\d{3,}$/i.test(seg)) return true;
  return false;
}

export function templatePath(path: string): string {
  const out: string[] = [];
  let prev: string | null = null;
  for (const s of path.split("/")) {
    out.push(s && isValueSegment(s, prev) ? "{id}" : s);
    prev = s || prev;
  }
  return out.join("/") || "/";
}

export const pathKey = (scope: string, path: string) => JSON.stringify([scope, path]);

export function observedPathTemplates(observations: [string, string, string][]): Map<string, string> {
  const templates = new Map<string, string[]>();
  const groups = new Map<string, { i: number; paths: Map<string, string> }>();
  for (const [scope, path, title] of observations) {
    const key = pathKey(scope, path);
    if (!templates.has(key)) templates.set(key, templatePath(path).split("/"));
    const template = templates.get(key)!;
    path.split("/").forEach((segment, i) => {
      const m = segment.match(FILE_VARIANT);
      if (!m) return;
      const shape = [...template.slice(0, i), m[1] + "{id}" + m[3], ...template.slice(i + 1)];
      const group = JSON.stringify([scope, title, i, shape]);
      if (!groups.has(group)) groups.set(group, { i, paths: new Map() });
      groups.get(group)!.paths.set(key, segment);
    });
  }
  for (const { i, paths } of groups.values()) {
    if (new Set(paths.values()).size >= 2) for (const key of paths.keys()) templates.get(key)![i] = "{id}";
  }
  return new Map([...templates].map(([key, path]) => [key, path.join("/")]));
}

// ---------------------------------------------------------------- secrets
export const SECRET_NAME = /pass|clave|contrase|pwd|secret|\bpin\b/i;
export const USER_NAME = /user|usuario|login|email|correo|mail|\brut\b|\brun\b|dni|cuenta|account|nombre_?usuario|username/i;
export const SECRET_MARK = "<secret>";
export const USER_MARK = "<user>";

/** Replaces passwords (by field name or by known value) so they never end up in any artifact. */
export function maskSecrets(obj: any, secretValues: string[] = [], userValues: string[] = []): any {
  const sv = new Set(secretValues.filter(Boolean));
  const uv = new Set(userValues.filter(Boolean));
  if (Array.isArray(obj)) return obj.map((x) => maskSecrets(x, [...sv], [...uv]));
  if (isDict(obj)) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v && typeof v === "object") out[k] = maskSecrets(v, [...sv], [...uv]);
      else if (SECRET_NAME.test(k) && v !== null && v !== undefined && v !== "") out[k] = SECRET_MARK;
      else if (typeof v === "string" && sv.has(v)) out[k] = SECRET_MARK;
      else if (typeof v === "string" && uv.has(v)) out[k] = USER_MARK;
      else out[k] = v;
    }
    return out;
  }
  return obj;
}

// ---------------------------------------------------------------- HTML forms
export type Option = { value: string | null; label: string; selected: boolean };
export type Control = {
  tag: string; type: string; name: string; id: string; value: string | null; checked?: boolean; hint: string;
  prev_text: string; form: string | null; onclick?: string; onchange?: string; options?: Option[]; label?: string;
};

/** Reads form controls with their type, value, options and visible label (label for, placeholder, aria-label,
 * or the text right before the control, as in the table layouts of old portals). */
function formParse(html: string) {
  const controls: Control[] = [];
  const labels: Record<string, string> = {};
  const forms: { action: string; method: string; id: string }[] = [];
  let text = "", labelFor: string | null = null, labelTxt = "";
  let select: Control | null = null, option: Option | null = null, textarea: Control | null = null;
  let form: { action: string; method: string; id: string } | null = null;
  const BREAKS = new Set(["tr", "td", "th", "table", "div", "p", "br", "li", "fieldset", "h1", "h2", "h3", "h4", "h5", "h6", "form", "ul"]);
  const parser = new Parser({
    onopentag(tag, attrs) {
      const a: Record<string, string> = {};
      for (const [k, v] of Object.entries(attrs)) a[k.toLowerCase()] = v ?? "";
      const has = (k: string) => Object.prototype.hasOwnProperty.call(a, k);
      if (tag === "form") {
        form = { action: has("action") ? a.action : "", method: (a.method || "GET").toUpperCase(), id: a.id || a.name || "" };
        forms.push(form);
      } else if (tag === "label") {
        labelFor = has("for") ? a.for : null;
        labelTxt = "";
      } else if ((tag === "input" || tag === "button") && a.name) {
        const t = (a.type || (tag === "button" ? "submit" : "text")).toLowerCase();
        controls.push({ tag, type: t, name: a.name, id: a.id ?? "", value: a.value ?? "", checked: has("checked"),
          hint: a.placeholder || a["aria-label"] || a.title || "", prev_text: text.slice(-80), form: form ? form.id : null,
          onclick: a.onclick ?? "" });
        text = "";
      } else if (tag === "select" && a.name) {
        select = { tag: "select", type: "select", name: a.name, id: a.id ?? "", value: null, options: [],
          hint: a["aria-label"] || a.title || "", prev_text: text.slice(-80), form: form ? form.id : null, onchange: a.onchange ?? "" };
        controls.push(select);
        text = "";
      } else if (tag === "option" && select) {
        option = { value: has("value") ? a.value : null, label: "", selected: has("selected") };
        select.options!.push(option);
      } else if (tag === "textarea" && a.name) {
        textarea = { tag: "textarea", type: "textarea", name: a.name, id: a.id ?? "", value: "", hint: a.placeholder || "",
          prev_text: text.slice(-80), form: form ? form.id : null };
        controls.push(textarea);
        text = "";
      } else if (BREAKS.has(tag)) {
        text += "\n";
      }
    },
    onclosetag(tag) {
      if (tag === "label") {
        if (labelFor) labels[labelFor] = labelTxt.trim();
        labelFor = null;
      } else if (tag === "select" && select) {
        const opts = select.options!;
        for (const o of opts) {
          if (o.value === null) o.value = o.label.trim();
          o.label = o.label.replace(/\s+/g, " ").trim();
        }
        const sel = opts.find((o) => o.selected) || opts[0];
        select.value = sel ? sel.value : "";
        select = null;
        option = null;
      } else if (tag === "option") {
        option = null;
      } else if (tag === "textarea") {
        textarea = null;
      } else if (tag === "form") {
        form = null;
      }
    },
    ontext(data) {
      if (option) option.label += data;
      else if (textarea) textarea.value = (textarea.value || "") + data;
      else {
        text = (text + data).slice(-200);
        if (labelFor !== null) labelTxt += data;
      }
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true, recognizeSelfClosing: true });
  try {
    parser.write(html || "");
    parser.end();
  } catch {
    /* keep what was read */
  }
  return { controls, labels, forms };
}

/** Form controls of an HTML page, with their visible label already resolved. */
export function parseControls(html: string): Control[] {
  const p = formParse(html);
  for (const c of p.controls) {
    let lbl = p.labels[c.id || "\0"] || c.hint || "";
    if (!lbl && !["hidden", "submit", "button", "image", "reset"].includes(c.type)) {
      const strip = (x: string) => x.replace(/^[ :*\t]+|[ :*\t]+$/g, "");
      const lines = (c.prev_text || "").split("\n").map(strip).filter(Boolean);
      lbl = lines.length ? lines[lines.length - 1].slice(-40) : "";
    }
    c.label = lbl.replace(/\s+/g, " ").replace(/^[ :*]+|[ :*]+$/g, "");
  }
  return p.controls;
}

/** What the browser would submit by default. {name: value} */
export function formState(html: string): Record<string, string> {
  const st: Record<string, string> = {};
  for (const c of parseControls(html)) {
    const t = c.type;
    if (["submit", "button", "image", "reset", "file"].includes(t)) continue;
    if (t === "checkbox" || t === "radio") {
      if (c.checked) st[c.name] = c.value || "on";
      continue;
    }
    st[c.name] = c.value || "";
  }
  return st;
}

// ---------------------------------------------------------------- fresh values in any response
/** The current value of a field in a response: full HTML, partial XML (JSF), pipe-delimited delta (UpdatePanel)
 * or JSON. If it appears several times, the last (newest) one wins. Universal: it knows formats, not frameworks. */
export function freshValue(field: string, text: string): string | null {
  if (!text || !field) return null;
  const f = escapeRe(field);
  let best: [number, string] | null = null;
  for (const m of finditer(new RegExp(`<input\\b[^>]*\\bname=["']${f}["'][^>]*>`, "i"), text)) {
    const v = /\bvalue=["']([^"']*)["']/i.exec(m[0]);
    best = [m.index, v ? unescapeHtml(v[1]) : ""];
  }
  for (const m of finditer(new RegExp(`<update\\s+id=["'][^"']*${f}[^"']*["']>\\s*<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>`), text)) {
    if (!m[1].includes("<") && (best === null || m.index > best[0])) best = [m.index, m[1]];
  }
  for (const m of finditer(new RegExp(`\\|${f}\\|([^|]*)\\|`), text)) {
    if (best === null || m.index > best[0]) best = [m.index, m[1]];
  }
  if (best === null) {
    const m = new RegExp(`["']${f}["']\\s*:\\s*["']([^"']*)["']`).exec(text);
    if (m) best = [m.index, m[1]];
  }
  return best ? best[1] : null;
}

/** HTML fragments inside partial responses (CDATA of <update>, deltas), to read their forms. */
export function partialFragments(text: string): string {
  return finditer(/<!\[CDATA\[([\s\S]*?)\]\]>/, text || "").map((m) => m[1]).join("\n");
}

// ---------------------------------------------------------------- context left by each response
export function* leafValues(obj: any, prefix = ""): Generator<[string, string]> {
  if (Array.isArray(obj)) {
    for (let i = 0; i < Math.min(obj.length, 30); i++) yield* leafValues(obj[i], `${prefix}[${i}]`);
  } else if (isDict(obj)) {
    for (const [k, v] of Object.entries(obj)) yield* leafValues(v, prefix ? `${prefix}.${k}` : k);
  } else if (obj !== null && obj !== undefined) {
    yield [prefix, typeof obj === "boolean" ? (obj ? "True" : "False") : String(obj)];
  }
}

export function tryJson(t: string): any {
  const s = (t || "").trim();
  if (!(s.startsWith("{") || s.startsWith("["))) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** (path, value) pairs a response makes available to later requests. Path names are shared by the mapper
 * (to find dependencies) and dadi-run (to resolve them). */
export function responseValues(text: string, mime: string, headers: [string, string][]): [string, string][] {
  const out: [string, string][] = [];
  const t = text || "";
  const js = tryJson(t);
  if (js !== undefined && js !== null) out.push(...leafValues(js));
  if (t.trimStart().startsWith("<") || (mime || "").includes("html") || (mime || "").includes("xml")) {
    for (const m of finditer(/<input\b[^>]*>/i, t)) {
      const n = /\bname=["']([^"']+)/.exec(m[0]);
      const v = /\bvalue=["']([^"']*)/.exec(m[0]);
      if (n && v && v[1]) out.push(["html.input." + n[1], unescapeHtml(v[1])]);
    }
    for (const m of finditer(/<update\s+id=["']([^"']+)["']>\s*<!\[CDATA\[([\s\S]*?)\]\]>/, t)) {
      if (m[2].length <= 4000 && !m[2].includes("<")) out.push(["xml.update." + m[1], m[2]]);
    }
    for (const m of finditer(/[?&]([A-Za-z_][\w.-]*)=([^&"'<>\s#]{1,80})/, t)) out.push(["html.link." + m[1], unescapeHtml(m[2])]);
  }
  for (const m of finditer(/\|hiddenField\|([^|]+)\|([^|]*)\|/, t)) out.push(["delta." + m[1], m[2]]);
  for (const [name, value] of headers || []) {
    const hn = name.toLowerCase();
    if (hn === "set-cookie") {
      const first = value.split(";")[0];
      const i = first.indexOf("=");
      out.push(["set-cookie", i >= 0 ? first.slice(i + 1) : first]);
    } else if (hn === "location") {
      const sp = urlsplit(value);
      for (const [k, v] of parseQsl(sp.query)) out.push(["location." + k, v]);
      for (const s of sp.path.split("/")) if (s && isValueSegment(s)) out.push(["location.path", s]);
    }
  }
  return out;
}

/** A page with a password field is the login page (universal). */
export const isLoginPage = (text: string) => /<input\b[^>]*type=["']?password/i.test(text || "");

// ---------------------------------------------------------------- readable summary of a response
const stripTags = (s: string) => s.replace(/<[^>]+>/g, " ");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** HTML tables as lists of records {header: value}. */
export function htmlTables(html: string, maxRows = 50): Record<string, string>[][] {
  const tables: Record<string, string>[][] = [];
  for (const tm of finditer(/<table\b[\s\S]*?<\/table>/i, html || "")) {
    if (/<(input|select|textarea)\b/i.test(tm[0])) continue; // a form layout table is not data
    const rows: string[][] = [];
    for (const rm of finditer(/<tr\b[\s\S]*?<\/tr>/i, tm[0])) {
      const cells = finditer(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/i, rm[0]).map((c) => squash(unescapeHtml(stripTags(c[1]))));
      if (cells.length && cells.some(Boolean)) rows.push(cells);
    }
    if (rows.length >= 2 && rows[0].length >= 2) {
      const head = rows[0].map((h, i) => h || `col${i + 1}`);
      const recs = rows.slice(1, maxRows + 1).filter((r) => r.length === head.length).map((r) => {
        const o: Record<string, string> = {};
        head.forEach((h, i) => (o[h] = r[i]));
        return o;
      });
      if (recs.length) tables.push(recs);
    } else if (rows.length) {
      tables.push(rows.slice(0, maxRows).map((r) => {
        const o: Record<string, string> = { col1: r[0] };
        r.slice(1).forEach((x, i) => (o[`col${i + 2}`] = x));
        return o;
      }));
    }
  }
  return tables;
}

export const MSG_HINT = /(msg|mensaje|message|alert|aviso|error|exito|success|info|notice|warning|lbl[A-Z]?\w*(Mensaje|Msg|Error|Resultado))/i;

// A form or request that changes or destroys data, by its own words (any language of the UI: Spanish and English here).
// Read-looking words elsewhere (a "cotización" field, a "filtro" label) never make such a form a read.
export const DESTRUCTIVE = /logout|log-out|signout|sign-out|cerrar.?sesi|delete|elimin|borrar|anular|remove|destroy|unsubscribe|desuscrib|cancel|void|rechaz|reject/i;
export const WRITE_LABEL = /\b(guardar|grabar|save|enviar|send|submit|solicitar|request|crear|create|registrar|register|agregar|add|comprar|buy|pagar|pay|cotizar|reservar|book|suscribir|subscribe|inscribir|postular|apply|confirmar|confirm|aceptar|accept|actualizar|update|modificar|editar|edit|cambiar|change|nuevo|nueva|new|subir|upload|adjuntar|attach)\b/i;

// A footnote or legend ("Notas: NC = no corresponde", "(1) ...", "Fuente: ...") sits in a message-like element but says nothing about the result.
export const NOTE_TEXT = /^\s*(\*|\(\d+\)|\d+\)|notas?\b|notes?\b|fuente\b|source\b|n\/?c\b)/i;
export const userMessages = (msgs: string[]) => (msgs || []).filter((m) => !NOTE_TEXT.test(m));
// The page an anti-bot service answers instead of the site (Incapsula, Cloudflare, Akamai, PerimeterX, DataDome)
// (their scripts are also injected in normal pages, so only challenge-only markers count, or a tiny page that is just their script)
export const ANTIBOT_PAGE = /Incapsula incident ID|window\._cf_chl_opt|cf-browser-verification|<title>\s*(Just a moment\.\.\.|Attention Required! \| Cloudflare)\s*<\/title>|px-captcha|captcha-delivery\.com/i;
export const antibotChallenge = (text: string) => {
  const t = text || "";
  return ANTIBOT_PAGE.test(t.slice(0, 20000)) || (t.length < 4000 && /_Incapsula_Resource/.test(t));
};
const TRIVIAL = /^(|0|0[.,]0+|null|none|nan|undefined|false|-|n\/a)$/i;
/** Does a run's result carry something (data, a file, a page with content), not an empty body or {"data":"0"}? */
export function substantive(r: any): boolean {
  if (!r) return false;
  if (r.file !== undefined && r.json === undefined && r.title === undefined) return (r.bytes ?? 1) > 0;
  if ("json" in r) return [...leafValues(r.json)].some(([, v]) => !TRIVIAL.test(String(v).trim()));
  if ((r.tables || []).some((t: any[]) => t.length)) return true;
  return String(r.text || "").trim().length >= 20;
}

/** Messages to the user: elements whose id or class says message, alert or error. */
export function htmlMessages(html: string): string[] {
  const out: string[] = [];
  for (const m of finditer(/<(span|div|p|li|label|td)\b([^>]*)>([\s\S]*?)<\/\1>/i, html || "")) {
    const ident = finditer(/\b(?:id|class|role)=["']([^"']+)/, m[2]).map((x) => x[1]).join(" ");
    if (ident && MSG_HINT.test(ident)) {
      const txt = squash(unescapeHtml(stripTags(m[3])));
      if (txt && !out.includes(txt) && txt.length < 300) out.push(txt);
    }
  }
  return out.slice(0, 10);
}

/** What the agent sees: JSON as is; HTML as title, messages, tables, fields and text; files as metadata. */
export function summarize(status: number, url: string, mime: string, text: string, headers: [string, string][] = [], raw?: Buffer): Record<string, any> {
  const hdr: Record<string, string> = {};
  for (const [k, v] of headers || []) hdr[k.toLowerCase()] = v;
  const disp = hdr["content-disposition"] || "";
  if (disp.includes("attachment") || /pdf|excel|spreadsheet|msword|officedocument|octet-stream|zip/.test(mime || "")) {
    const fn = /filename\*?=(?:UTF-8'')?"?([^";]+)/.exec(disp);
    const out: Record<string, any> = { status, url, file: fn ? fn[1] : null, mime, bytes: raw ? raw.length : 0 };
    if (raw && raw.length && raw.length <= 300_000) out.base64 = raw.toString("base64");
    if (/csv|text\//.test(mime || "") && text) out.text = text.slice(0, 4000);
    return out;
  }
  let t = text || "";
  const js = tryJson(t);
  if (js !== undefined) return { status, url, json: js };
  if (t.trimStart().startsWith("<?xml") && t.includes("partial-response")) t = partialFragments(t);
  if (t.includes("<")) {
    const title = /<title>([\s\S]*?)<\/title>/i.exec(t);
    const body = t.replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, " ");
    const visible = squash(unescapeHtml(stripTags(body)));
    const fields: Record<string, any> = {};
    for (const c of parseControls(t)) {
      if (["hidden", "submit", "button", "image", "reset", "password"].includes(c.type)) continue;
      if (c.value || c.type === "select") fields[c.label || c.name] = c.value;
    }
    const links: { text: string; href: string }[] = [];
    for (const m of finditer(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/i, t)) {
      const txt = squash(unescapeHtml(stripTags(m[2])));
      if (txt && !m[1].startsWith("javascript:") && !m[1].startsWith("mailto:")) links.push({ text: txt.slice(0, 60), href: unescapeHtml(m[1]) });
    }
    return { status, url, title: title ? squash(title[1]) : null, messages: htmlMessages(t), tables: htmlTables(t), fields,
      links: links.slice(0, 25), text: visible.slice(0, 2500) };
  }
  return { status, url, text: t.slice(0, 3000) };
}

// ---------------------------------------------------------------- request signature
// A deterministic key of the request that carries an action's effect: <site>__<verb>_<resource>.
// It is NOT the actionId (the registry gives business ids, act_N, that survive portal changes): it is what lets
// the registry recognize the same implementation across runs, and it is handy for people reading a mapping.
export const ID_VERBS = ["read", "create", "update", "delete", "auth", "write"];
const ID_EXT = /\.(aspx?|ashx|asmx|axd|php\d?|jspx?|xhtml|jsf|faces|do|action|cgi|pl|cfm|html?)$/i;
const ID_SKIP_SEG = /^(api|rest|services?|v\d+(\.\d+)?)$/i;
const EVENT_FIELD = /^(__EVENTTARGET|javax\.faces\.source)$/;
const DISPATCH_PARAM = /^(action|accion|acao|op|operation|operacion|cmd|command|do|task|mode|modo|event|evento|method|metodo)$/i;
const SECOND_LEVEL = new Set(["com", "gob", "gov", "org", "net", "edu", "co", "ac", "mil", "nic"]);

export function snake(text: unknown): string {
  return asciiFold(text).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

export function siteKey(site: string): string {
  const s = (site || "").toLowerCase();
  const i = s.indexOf(":");
  const host = i >= 0 ? s.slice(0, i) : s, port = i >= 0 ? s.slice(i + 1) : "";
  if (/^[\d.]+$|^localhost$|^\[/.test(host) || !host.includes(".")) return snake(port ? `${host}_${port}` : host) || "site";
  const labels = host.split(".");
  const name = labels.length >= 3 && labels[labels.length - 1].length === 2 && SECOND_LEVEL.has(labels[labels.length - 2])
    ? labels[labels.length - 3] : labels[labels.length - 2];
  return snake(name) || "site";
}

/** btn/cmd/lnk... prefix of a control name: any case when followed by an upper case letter, digit or _,
 * or lower case btn/lnk directly (Python: ^(?i:btn|cmd|...)(?=[A-Z0-9_])|^(?:btn|lnk)). */
function stripControlPrefix(base: string): string {
  const m = /^(btn|cmd|lnk|link|button|imgbtn|ibtn|bt)(?=[A-Z0-9_])/i.exec(base);
  if (m) return base.slice(m[0].length);
  const m2 = /^(btn|lnk)/.exec(base);
  return m2 ? base.slice(m2[0].length) : base;
}

/** ctl00$cph$btnGuardar -> guardar ; frmAgenda:btnReservar -> reservar ; ctl00$cph$lnkAnular -> anular */
export function controlKey(name: unknown): string {
  const parts = String(name ?? "").split(/[$:.]/);
  const base = parts[parts.length - 1].replace(/_input$/, "");
  const stripped = stripControlPrefix(base);
  return snake(stripped.length >= 3 ? stripped : base);
}

export function requestSignature(site: string, verb: string, pathTemplate: string | null | undefined, fields?: Record<string, any> | null, maxlen = 64): string {
  verb = ID_VERBS.includes(verb) ? verb : "read";
  const segs = (pathTemplate || "/").split("/").filter((s) => s && !s.startsWith("{")).map((s) => s.replace(ID_EXT, ""));
  let path = segs.filter((s) => !ID_SKIP_SEG.test(s)).map(snake).filter(Boolean);
  let trigger: string | null = null;
  const dispatch: string[] = [];
  const fv = Object.values(fields || {});
  for (const f of fv) if (f.kind === "button") { trigger = controlKey(f.field); break; }
  if (!trigger) {
    for (const f of fv) {
      if (EVENT_FIELD.test(String(f.field ?? "")) && typeof f.sample === "string" && f.sample.trim()) { trigger = controlKey(f.sample); break; }
    }
  }
  for (const f of fv) {
    const s = f.sample;
    if (DISPATCH_PARAM.test(String(f.field ?? "")) && ["constant", "page_state"].includes(f.kind) && typeof s === "string" && /^[A-Za-z][\w\-]{1,23}$/.test(s)) dispatch.push(snake(s));
  }
  const extra = [trigger, ...dispatch].filter(Boolean) as string[];
  const head = `${siteKey(site)}__${verb}_`;
  const full = head + ([...path, ...extra].join("_") || "root");
  if (full.length <= maxlen) return full;
  const h = sha1(full).slice(0, 4);
  while (path.length > 1 && (head + [...path, ...extra, h].join("_")).length > maxlen) path = path.slice(1);
  let aid = head + [...path, ...extra, h].join("_");
  if (aid.length > maxlen) aid = aid.slice(0, maxlen - 5).replace(/_+$/, "") + "_" + h;
  return aid;
}

/** requestSignature of a form the explorer saw and did not submit (forms.json record). */
export function formSignature(site: string, form: any, verb = "write"): string {
  const b = (form.fields || []).find((x: any) => x.name && ["submit", "image"].includes(x.type));
  return requestSignature(site, verb, urlsplit(form.action || "/").path, b ? { b: { field: b.name, kind: "button" } } : {});
}

/** The step that carries the action's effect: the last write step, else the last business read, else the last. */
export function mainStep(steps: any[]): any {
  for (const want of [["create", "update", "delete"], ["read"]]) {
    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      if (want.includes(st.verb) && !["noise", "ui_support", "auth"].includes(st.role)) return st;
    }
  }
  return steps.length ? steps[steps.length - 1] : {};
}
