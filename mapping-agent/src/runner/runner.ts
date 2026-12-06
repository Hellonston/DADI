// dadi-run: runs over HTTP the operations the Mapping left in replay.json, the way the browser would.
// What it resolves on its own, with universal rules (nothing specific to one site): login with the credential
// (DADI_<SITE>_SECRET = "user:password", or DADI_USER/DADI_PASS) and logging in again when the session expires;
// fresh page state before each form POST (__VIEWSTATE, __EVENTVALIDATION, javax.faces.ViewState, csrf...);
// ids and tokens from earlier responses; anti-cache timestamps; dropdowns by their visible text. If the HTTP
// replay fails, it repeats the operation in a real browser (browser.ts). DADI_FORCE_BROWSER=1 forces it.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as U from "../core/universal.js";
import { ROOT } from "../core/envfile.js";
import { asciiFold, parseQsl, pyStr, urlsplit } from "../core/py.js";
import { Failure, Session, quotePlus, urlencode, urljoin, urlunsplit, type Res } from "./http.js";
import { runBrowser } from "./browser.js";

export { Failure };
const norm = (s: unknown) => asciiFold(s).toLowerCase().trim();

// ---------------------------------------------------------------- sites
export function sitesDirs(): string[] {
  const out: string[] = [];
  if (process.env.DADI_SITES) out.push(process.env.DADI_SITES);
  out.push(join(ROOT, "sites"));
  return out;
}

export function findReplay(site: string, path?: string | null): [any, string] {
  if (path) return [JSON.parse(readFileSync(path, "utf8")), dirname(resolve(path))];
  for (const d of sitesDirs()) {
    const p = join(d, site, "replay.json");
    if (existsSync(p)) return [JSON.parse(readFileSync(p, "utf8")), dirname(p)];
  }
  throw new Failure(`replay.json for site ${site} not found. Run \`dadi-run install <run_dir>\` or pass --replay.`);
}

export function credentials(replay: any): [string | null, string | null] {
  let raw = process.env[replay.credentialEnv || ""] || "";
  if (!raw && process.env.DADI_USER) return [process.env.DADI_USER, process.env.DADI_PASS || ""];
  if (!raw) {
    const cands = Object.entries(process.env).filter(([k]) => /^DADI_[A-Z0-9_]+_SECRET$/.test(k)).map(([, v]) => v || "");
    raw = cands.length === 1 ? cands[0] : "";
  }
  if (raw.includes(":")) {
    const i = raw.indexOf(":");
    return [raw.slice(0, i), raw.slice(i + 1)];
  }
  return [raw || null, null];
}

export const stateDir = (sdir: string) => process.env.DADI_STATE_DIR || join(sdir, ".sessions");

/** --op takes the action_id (act_N); for people, also the action's name ("void guide"). */
export function resolveOp(replay: any, opname: string): string {
  const ops = replay.operations;
  if (opname in ops) return opname;
  const n = U.snake(opname);
  for (const [k, o] of Object.entries<any>(ops)) {
    if (o.action_id === opname || k.split("__").slice(1).join("__") === n || k === n || U.snake(o.action || "") === n ||
      U.snake(String(o.action || "").replace(/^(intent|intenci[oó]n):\s*/i, "")) === n) return k;
  }
  throw new Failure(`Operation ${opname} does not exist. Available: ${Object.keys(ops).join(", ")}`);
}

type Ctx = { tgt: Map<string, string>; given: Record<string, any>; bySample: Record<string, string>; pageText: string };
const tk = (i: number, key: string) => `${i}\u0000${key}`;

// ---------------------------------------------------------------- running one operation
export class Runner {
  s: Session;
  constructor(public replay: any, public user: string | null, public pwd: string | null, sdir?: string | null) {
    this.s = new Session(replay, sdir, user);
  }

  async login(force = false) {
    const lg = this.replay.login;
    if (!lg || (this.s.logged && !force)) return;
    if (!this.user || this.pwd === null) {
      throw new Failure(`The site requires login and the credential is missing (${this.replay.credentialEnv} as user:password).`);
    }
    if (force) {
      this.s.cookies = {};
      this.s.ctx = {};
    }
    const page = await this.s.request("GET", lg.page || lg.url);
    if (!U.isLoginPage(page.text) && Object.keys(this.s.cookies).length && lg.body_kind !== "json") {
      this.s.logged = true; // there was a session already
      return;
    }
    const body: Record<string, string> = {};
    for (const f of Object.values<any>(lg.fields)) {
      if (f.location !== "body") continue;
      const t = f.kind, name = f.field;
      if (t === "secret") body[name] = this.pwd!;
      else if (t === "user") body[name] = this.user!;
      else if (t === "page_state") {
        const v = U.freshValue(name, page.text);
        body[name] = v !== null ? v : String(f.sample ?? "").startsWith("<opaque") ? "" : f.sample ?? "";
      } else body[name] = f.sample ?? "";
    }
    if (!Object.values<any>(lg.fields).some((f) => f.kind === "user")) { // no marker: the first visible field
      const f = Object.values<any>(lg.fields).find((x) => x.kind === "parameter");
      if (f) body[f.field] = this.user!;
    }
    const [data, ctype] = lg.body_kind === "json" ? [JSON.stringify(body), "application/json"]
      : [urlencode(Object.entries(body).map(([k, v]) => [k, pyStr(v)] as [string, string]), page.charset || "utf-8"), "application/x-www-form-urlencoded"];
    const hdr = Object.fromEntries(Object.entries<string>(lg.headers || {}).filter(([k]) => k === "x-requested-with" || k === "accept"));
    const res = await this.s.request(lg.method, lg.url, data, ctype, hdr, page.url);
    if (res.status >= 400 || U.isLoginPage(res.text)) throw new Failure("The portal rejected the login: check user and password.");
    this.s.logged = true;
  }

  private subst(bySample: Record<string, string>, value: any) {
    return value !== null && value !== undefined && value !== "" && pyStr(value).length >= 3 ? bySample[pyStr(value)] ?? null : null;
  }

  private pageText(stepUrl: string, pageUrl?: string | null) {
    for (const p of [urlsplit(stepUrl).path, pageUrl ? urlsplit(pageUrl).path : null]) if (p && p in this.s.pages) return this.s.pages[p];
    return this.s.lastHtml || this.s.last?.text || "";
  }

  /** Visible text of an option -> its value, using the options the page has right now. */
  selectValue(field: string, value: any, pageText: string) {
    for (const c of U.parseControls(pageText)) {
      if (c.name === field && c.type === "select") {
        for (const o of c.options || []) if (norm(o.label) === norm(value) || String(o.value) === String(value)) return o.value;
        for (const o of c.options || []) if (norm(value) && norm(o.label).includes(norm(value))) return o.value;
      }
    }
    return value;
  }

  valueFor(i: number, key: string, f: any, cx: Ctx): any {
    const name = f.field, t = f.kind;
    if (cx.tgt.has(tk(i, key))) {
      const prop = cx.tgt.get(tk(i, key))!;
      if (prop in cx.given) {
        const v = cx.given[prop];
        return f.control === "select" || (f.options && f.options.length) ? this.selectValue(name, v, cx.pageText) : v;
      }
      if (f.location === "body") return U.formState(cx.pageText)[name] ?? "";
      return null; // optional query/path not given: not sent
    }
    if (t === "secret") return this.pwd;
    if (t === "user") return this.user;
    if (t === "timestamp") return String(Date.now());
    const sub = this.subst(cx.bySample, f.sample);
    if (sub !== null && ["dependency", "constant", "page_state", "session"].includes(t)) return sub;
    if (t === "button" || t === "constant") return f.sample ?? null;
    if (t === "page_state") {
      let v = U.freshValue(name, cx.pageText);
      if (v === null || ["select", "textarea", "checkbox", "radio"].includes(f.control)) {
        const st = U.formState(cx.pageText + "\n" + U.partialFragments(cx.pageText));
        if (name in st) v = st[name];
        else if (f.control === "checkbox" || f.control === "radio") return null; // unchecked: the browser does not send it
      }
      if (v === null) v = U.freshValue(name, this.s.last?.text || "");
      if (v !== null) return v;
      const m = f.sample;
      return typeof m === "string" && m.startsWith("<opaque") ? "" : m ?? null;
    }
    if (t === "dependency" || t === "session") {
      const d = f.source;
      if (d && d in this.s.ctx) return this.s.ctx[d];
      const v = U.freshValue(name, cx.pageText);
      return v !== null ? v : f.sample ?? null;
    }
    return f.sample ?? null;
  }

  async run(opname: string, given: Record<string, any>): Promise<Res> {
    const ops = this.replay.operations;
    opname = resolveOp(this.replay, opname);
    const op = ops[opname];
    given = Object.fromEntries(Object.entries(given || {}).filter(([, v]) => v !== null && v !== undefined));
    const unknown = Object.keys(given).filter((k) => !(k in op.inputs));
    if (unknown.length) throw new Failure(`Unknown inputs for ${opname}: ${JSON.stringify(unknown)}. Accepted: ${JSON.stringify(Object.keys(op.inputs))}`);
    if (op.form) return this.runForm(op, given);
    const { tgt, bySample } = targets(op, given);
    await this.login();
    const results: Res[] = [];
    for (let i = 0; i < op.steps.length; i++) {
      const st = op.steps[i];
      let res = await this.step(i, st, tgt, given, bySample);
      if (res && U.isLoginPage(res.text) && this.replay.login) {
        await this.login(true); // the session expired: log in again and repeat the step
        res = await this.step(i, st, tgt, given, bySample);
      }
      if (!res) continue;
      if (res.status >= 400) {
        throw new Failure(`Step ${i + 1} (${st.method} ${urlsplit(st.url).path}) answered ${res.status}: ` +
          String(U.summarize(res.status, res.url, res.mime, res.text).title || "").slice(0, 200));
      }
      if (U.isLoginPage(res.text) && this.replay.login) throw new Failure("The session does not stick after logging in again.");
      const where = `Step ${i + 1} (${st.method} ${urlsplit(st.url).path})`;
      // an anti-bot page or an empty body where the recording had content: plain HTTP is not enough, the browser takes over
      if (U.antibotChallenge(res.text)) throw new Failure(`${where} answered an anti-bot challenge page`);
      if (res.status < 300 && !res.text.trim() && (st.response?.bytes ?? 0) > 0)
        throw new Failure(`${where} answered an empty body (the recording had ${st.response.bytes} bytes)`);
      results.push(res);
    }
    if (!results.length) return { status: 200, url: this.s.origin, mime: "", text: "", headers: [], raw: Buffer.alloc(0) };
    return results[results.length - 1];
  }

  async step(i: number, st: any, tgt: Map<string, string>, given: Record<string, any>, bySample: Record<string, string>): Promise<Res | null> {
    let pageUrl: string | null = st.page || null;
    if (pageUrl) { // open the form page to get its fresh state
      const u = urlsplit(pageUrl);
      const q = parseQsl(u.query, true).map(([k, v]) => [k, bySample[v] ?? v] as [string, string]);
      pageUrl = urlunsplit(u.scheme, u.netloc, u.path, urlencode(q));
      await this.s.request("GET", pageUrl);
    }
    const pageText = this.pageText(st.url, pageUrl);
    const cx: Ctx = { tgt, given, bySample, pageText };
    const u = urlsplit(st.url);
    const segs = u.path.split("/");
    for (const [key, f] of Object.entries<any>(st.fields)) {
      if (f.location === "path") {
        const v = this.valueFor(i, key, f, cx);
        if (v === null || v === undefined) return null;
        if (f.path_prefix !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(pyStr(v)))
          throw new Error("Invalid route value");
        segs[f.position] = (f.path_prefix ?? "") + quotePlus(pyStr(v), "utf-8", false) + (f.path_suffix ?? "");
      }
    }
    const q: [string, string][] = [];
    for (const [k, v0] of parseQsl(u.query, true)) {
      const f = st.fields["query." + k];
      const v = f ? this.valueFor(i, "query." + k, f, cx) : v0;
      if (v !== null && v !== undefined) q.push([k, pyStr(v)]);
    }
    const url = urlunsplit(u.scheme, u.netloc, segs.join("/"), urlencode(q));
    const hdr: Record<string, string> = {};
    for (let [k, v] of Object.entries<string>(st.headers || {})) {
      const f = st.fields["header." + k];
      if (f && (f.kind === "session" || f.kind === "dependency")) {
        const val = this.s.ctx[f.source || ""];
        if (val !== undefined) v = (f.prefix || "") + val;
      }
      if (k !== "accept" || v) hdr[k] = v;
    }
    let body: string | null = null, ctype: string | null = null;
    if (st.method !== "GET" && st.method !== "HEAD") {
      const kind = st.body_kind;
      const fields: Record<string, any> = {};
      for (const [key, f] of Object.entries<any>(st.fields)) {
        if (f.location === "body") {
          const v = this.valueFor(i, key, f, cx);
          if (v !== null && v !== undefined) fields[f.field] = v;
        }
      }
      if (kind === "json") {
        body = JSON.stringify(fields);
        ctype = st.content_type || "application/json";
      } else if (kind === "raw") {
        body = String(st.fields.body?.sample || "");
        ctype = st.content_type;
      } else if (kind === "form" || kind === "multipart" || Object.keys(fields).length) {
        const cs = /charset=([\w-]+)/.exec(st.content_type || "");
        body = urlencode(Object.entries(fields).map(([k, v]) => [k, v === null || v === undefined ? "" : pyStr(v)] as [string, string]), cs ? cs[1] : "utf-8");
        ctype = "application/x-www-form-urlencoded" + (cs ? `; charset=${cs[1]}` : "");
      }
    }
    return this.s.request(st.method, url, body, ctype, hdr, pageUrl || this.s.last?.url || null);
  }

  /** Form seen by the explorer and never submitted: open the page, fill it in and submit. */
  async runForm(op: any, given: Record<string, any>): Promise<Res> {
    const fm = op.form;
    await this.login();
    const page = await this.s.request("GET", fm.page);
    const st = U.formState(page.text);
    for (const [prop, inp] of Object.entries<any>(op.inputs)) if (prop in given) st[inp.field] = this.selectValue(inp.field, given[prop], page.text);
    const btn = U.parseControls(page.text).find((c) => (c.type === "submit" || c.type === "image") && (c.value === fm.button || c.name === fm.button));
    if (btn && btn.name) st[btn.name] = btn.value || "";
    const action = urljoin(page.url, fm.action);
    if (String(fm.method).toUpperCase() === "GET") return this.s.request("GET", action.split("?")[0] + "?" + urlencode(st), null, null, {}, page.url);
    return this.s.request("POST", action, urlencode(st), "application/x-www-form-urlencoded", {}, page.url);
  }
}

function targets(op: any, given: Record<string, any>) {
  const tgt = new Map<string, string>();
  for (const [prop, inp] of Object.entries<any>(op.inputs)) for (const t of inp.targets || []) tgt.set(tk(t[0], t[1]), prop);
  const bySample: Record<string, string> = {};
  for (const [prop, inp] of Object.entries<any>(op.inputs)) {
    if (prop in given) {
      for (const s of [...(inp.values || []), inp.sample]) {
        if (s !== null && s !== undefined && s !== "" && pyStr(s).length >= 3) bySample[pyStr(s)] = pyStr(given[prop]);
      }
    }
  }
  return { tgt, bySample };
}

// ---------------------------------------------------------------- browser fallback plan
export function browserPlan(replay: any, op: any, given: Record<string, any>, user: string | null, pwd: string | null) {
  const { tgt, bySample } = targets(op, given);
  const plan: any = { origin: replay.origin, steps: [] };
  const lg = replay.login;
  if (lg) {
    const fv = Object.values<any>(lg.fields);
    plan.login = { page: lg.page || lg.url, user, pass: pwd, user_field: fv.find((f) => f.kind === "user")?.field ?? null,
      pass_field: fv.find((f) => f.kind === "secret")?.field ?? null };
  }
  const subUrl = (url: string) => {
    const u = urlsplit(url);
    const q = parseQsl(u.query, true).map(([k, v]) => [k, bySample[v] ?? v] as [string, string]);
    const segs = u.path.split("/").map((s) => bySample[s] ?? s);
    return urlunsplit(u.scheme, u.netloc, segs.join("/"), urlencode(q));
  };
  op.steps.forEach((st: any, i: number) => {
    if (st.page) plan.steps.push({ open: subUrl(st.page) });
    // the first step posts a form: open the page that had it (never fill fields on about:blank)
    else if (i === 0 && st.method !== "GET") plan.steps.push({ open: subUrl(st.referer || replay.origin) });
    if (st.method === "GET") {
      plan.steps.push({ open: subUrl(st.url) });
      return;
    }
    if (st.body_kind === "json") {
      const body: Record<string, any> = {};
      for (const [key, f] of Object.entries<any>(st.fields)) {
        if (f.location !== "body") continue;
        const p = tgt.get(tk(i, key));
        body[f.field] = p ? (p in given ? given[p] : f.sample) : bySample[pyStr(f.sample)] ?? f.sample;
      }
      plan.steps.push({ fetch: { method: st.method, url: subUrl(st.url), json: body } });
      return;
    }
    const fill: Record<string, any> = {};
    let click: string | null = null, event: string | null = null;
    for (const [key, f] of Object.entries<any>(st.fields)) {
      if (f.location !== "body") continue;
      const p = tgt.get(tk(i, key));
      if (p && p in given) fill[f.field] = given[p];
      else if (f.kind === "button") click = f.field;
      else if (f.kind === "constant" && typeof f.sample === "string" && /^[\w$:.\-]{3,}$/.test(f.sample) && f.field.startsWith("__")) event = f.sample;
    }
    plan.steps.push({ fill, click, event });
  });
  return plan;
}

// ---------------------------------------------------------------- commands
export function outputOf(res: Res, opname: string, via: string, trace: any[], t0: number, op: any) {
  const summ = U.summarize(res.status, res.url, res.mime, res.text, res.headers, res.raw);
  const errors: string[] = U.userMessages(summ.messages || []).filter((m: string) =>
    /error|inv[aá]lid|debe |must |obligatori|required|incorrect|no corresponde|seleccione|select a|requerido|no existe|not found|does not exist/i.test(m));
  // in the fallback browser, a field or button that is not on the page means the operation did not happen
  for (const t of trace) if (t && typeof t === "object" && t.error) errors.push(`${t.step}: ${t.error}`);
  return { ok: !errors.length, action_id: op.action_id || opname, revision: op.revision ?? null, action: op.action ?? null, via,
    ...(errors.length ? { errors } : {}), result: summ, steps: trace, ms: Date.now() - t0 } as Record<string, any>;
}

export async function runOp(replay: any, opname: string, given: Record<string, any>, user: string | null, pwd: string | null, sdir: string | null, forceBrowser?: boolean) {
  const t0 = Date.now();
  opname = resolveOp(replay, opname);
  const op = replay.operations[opname];
  const force = forceBrowser ?? process.env.DADI_FORCE_BROWSER === "1";
  let err = "forced by DADI_FORCE_BROWSER";
  if (!force) {
    const r = new Runner(replay, user, pwd, sdir);
    try {
      const res = await r.run(opname, given);
      r.s.save();
      return outputOf(res, opname, "http", r.s.trace, t0, op);
    } catch (ex: any) {
      if (!(ex instanceof Failure)) throw ex;
      r.s.forget();
      err = ex.message;
      if (!(op.steps || []).length) throw ex;
    }
  }
  const res = await runBrowser(browserPlan(replay, op, given, user, pwd));
  const out = outputOf(res, opname, "browser", res.trace || [], t0, op);
  out.browser_reason = err;
  return out;
}

export function list(site?: string | null) {
  const found: Record<string, any> = {};
  for (const d of sitesDirs()) {
    if (!existsSync(d)) continue;
    for (const s of readdirSync(d).sort()) {
      const p = join(d, s, "replay.json");
      if (existsSync(p) && (!site || site === s) && !(s in found)) found[s] = JSON.parse(readFileSync(p, "utf8"));
    }
  }
  return Object.fromEntries(Object.entries(found).map(([s, r]: [string, any]) => [s, { origin: r.origin, credential: r.credentialEnv,
    operations: Object.fromEntries(Object.entries<any>(r.operations).map(([k, o]) => [k, { name: o.action, revision: o.revision ?? null, effect: o.effect,
      inputs: Object.keys(o.inputs), usage_pct: o.usage_pct ?? null }])) }]));
}

export function install(runDir: string) {
  const rp = join(runDir, "replay.json");
  const replay = JSON.parse(readFileSync(rp, "utf8"));
  const dest = join(process.env.DADI_SITES || join(ROOT, "sites"), replay.id);
  mkdirSync(dest, { recursive: true });
  copyFileSync(rp, join(dest, "replay.json"));
  for (const extra of ["integration_definition.json", "handoff.json"]) if (existsSync(join(runDir, extra))) copyFileSync(join(runDir, extra), join(dest, extra));
  return { installed: replay.id, at: dest, credential: replay.credentialEnv, operations: Object.keys(replay.operations) };
}

function sampleInput(op: any) {
  const out: Record<string, any> = {};
  for (const [prop, inp] of Object.entries<any>(op.inputs)) {
    let v = inp.sample;
    if (v === null || v === undefined || v === "" || String(v).startsWith("<")) continue;
    for (const o of inp.options || []) if (String(o.value) === String(v) && o.text) v = o.text;
    out[prop] = v;
  }
  return out;
}

const textOf = (out: any) => {
  const r = out.result || {};
  return JSON.stringify(Object.fromEntries(["json", "tables", "text", "messages", "file"].map((k) => [k, r[k] ?? null])));
};

/** A page title with the operation's input values taken out: "Order 10467" and "Order 10459" are the same page. */
export function titleShape(title: string, values: string[]) {
  let t = norm(title);
  for (const v of [...new Set(values.map(norm).filter((x) => x.length >= 3))].sort((a, b) => b.length - a.length)) t = t.split(v).join("{}");
  return t;
}

/** Replays each operation with the recorded values and looks for the change (writes only with allowWrites). */
export async function verify(site: string, o: { replay?: string; ops?: string; allowWrites?: boolean; browser?: boolean } = {}) {
  const [replay, sdir] = findReplay(site, o.replay);
  const [user, pwd] = credentials(replay);
  const ops = replay.operations;
  const names = o.ops ? o.ops.split(",") : Object.keys(ops);
  const order: Record<string, number> = { read: 0, create: 1, update: 2, write: 2, delete: 3 };
  const rank = (k: string) => order[ops[k].effect === "write" ? ops[k].verb : "read"] ?? 2;
  names.sort((a, b) => rank(a) - rank(b));
  const snapOps = Object.keys(ops).filter((k) => ops[k].effect === "read" && (ops[k].steps || []).length &&
    !Object.values<any>(ops[k].inputs).some((i) => i.required));
  const snapshot = async () => {
    let txt = "";
    for (const k of snapOps) {
      try { txt += textOf(await runOp(replay, k, {}, user, pwd, stateDir(sdir), o.browser)); } catch (ex) { if (!(ex instanceof Failure)) throw ex; }
    }
    return txt;
  };
  const results: Record<string, any> = {};
  const created: Record<string, string> = {}; // ids the create operations just produced
  for (const k of names) {
    const op = ops[k];
    const inp = sampleInput(op);
    for (const [p, i] of Object.entries<any>(op.inputs)) if (i.field in created) inp[p] = created[i.field];
    if (op.effect === "write" && !o.allowWrites) { results[k] = { status: "skipped", reason: "write: use --allow-writes only on test sites" }; continue; }
    if (op.unverified && !o.allowWrites) { results[k] = { status: "skipped", reason: "form seen by the explorer and never submitted" }; continue; }
    try {
      const before = op.effect === "write" ? await snapshot() : "";
      const out = await runOp(replay, k, inp, user, pwd, stateDir(sdir), o.browser);
      const r = out.result;
      const steps = op.steps && op.steps.length ? op.steps : [{}];
      const last = steps[steps.length - 1].response || {};
      // the session probe has no steps and no form: logging in (or reaching the site) is its evidence. A form the explorer
      // never submitted has no steps either, but it has no recorded result to compare with: it is never "verified".
      const probe = !(op.steps || []).length && !op.form;
      if (op.effect === "read") {
        const vals = [...Object.values(inp).map((v) => String(v)), ...Object.values<any>(op.inputs)
          .flatMap((i) => [...(i.values || []), i.sample]).filter((x) => x !== null && x !== undefined && x !== "").map((x) => String(x))];
        const same = (last.title && r.title && titleShape(last.title, vals) === titleShape(r.title, vals)) ||
          (last.mime && String(r.mime || "").split(";")[0] === String(last.mime).split(";")[0]) || "json" in r ||
          probe;
        // the result must carry something: an empty body or {"data":"0"} is not evidence that the operation works
        const real = probe || U.substantive(r);
        const ran = out.ok && (r.status || 200) < 400 && real;
        const unrecorded = !(op.steps || []).length && !!op.form;
        const ok = ran && !!same && !unrecorded;
        results[k] = { status: ok ? "verified" : ran && unrecorded ? "ran_without_evidence" : "failed", via: out.via, ms: out.ms, input: inp,
          ...(out.ok && same && !real ? { reason: "empty or trivial result" }
            : ran && unrecorded ? { reason: "form never submitted while mapping: no recorded result to compare with" } : {}),
          evidence: r.title || r.file || ("json" in r ? JSON.stringify(r.json).slice(0, 80) : "") ||
            (probe ? (replay.login ? "logged in" : "site reachable") : "") };
      } else {
        const after = await snapshot();
        const newLines = after.split(/[\[\]{},]/).filter((ln) => ln.trim() && !before.includes(ln));
        const vals = Object.values(inp).map((v) => String(v)).filter((v) => v.length >= 3);
        const hit = vals.filter((v) => newLines.some((n) => norm(n).includes(norm(v))));
        const msg = U.userMessages(r.messages || []);
        const ok = out.ok && (hit.length > 0 || msg.length > 0);
        results[k] = { status: ok ? "verified" : out.ok ? "ran_without_evidence" : "failed", via: out.via, ms: out.ms, input: inp,
          evidence: (hit.length ? `${JSON.stringify(hit.slice(0, 2))} appear in ${snapOps.join(", ")}` : "") + (msg.length ? `; message: ${msg[0]}` : ""),
          ...(out.errors ? { errors: out.errors } : {}) };
      }
      if (op.verb === "create" && out.ok) {
        for (const [qk, qv] of parseQsl(urlsplit(r.url || "").query)) created[qk] = qv;
        if (r.json && typeof r.json === "object" && !Array.isArray(r.json)) {
          for (const [jk, jv] of Object.entries(r.json)) if (typeof jv === "string" || typeof jv === "number") created[jk] = String(jv);
        }
      }
    } catch (ex: any) {
      if (!(ex instanceof Failure)) throw ex;
      results[k] = { status: "failed", error: String(ex.message).slice(0, 300), input: inp };
    }
  }
  const summary = { site: replay.id, verified: Object.values(results).filter((r: any) => r.status === "verified").length,
    total: Object.keys(results).length, operations: results };
  mkdirSync(sdir, { recursive: true });
  writeFileSync(join(sdir, "verification.json"), JSON.stringify(summary, null, 2));
  return { summary, ok: Object.values(results).every((r: any) => r.status === "verified" || r.status === "skipped") };
}
