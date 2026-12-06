// Builder handoff: one entry per mapped business action, keyed by (action_id, revision).
// The builder (API catalog / MCP catalog, another team) owns public endpoint paths, tool names, schemas, descriptions
// and publication checks. This gives them only what the mapping knows, by reference:
//   1. meaning            does the action read or change anything, and which business action it is
//   2. requests           the cleaned HTTP requests in order, pointing at the replay templates and redacted examples
//   3. bindings           for every value a request needs: where it comes from (caller | portal_session |
//                         earlier_response | fixed_rule) and where it goes (req.N.query.x, req.N.body.x, ...)
//   4. connection         whose portal session it runs in; browser/anti-bot/account requirements (descriptions only)
//   5. outcome_evidence   what proves the result; for writes, receipt, readback and whether it can be checked if
//                         the response is lost
// An action the mapping could not complete is status "partial" with the exact gaps.
import { parseQsl, pyCmp, urlsplit } from "./py.js";
import { templatePath } from "./universal.js";

export const FORMAT = "dadi.handoff/1";
const WRITE_VERBS = new Set(["create", "update", "delete", "write"]);
const PURPOSE: Record<string, string> = { business_write: "submit", business_read: "fetch_data", form_page: "load_page",
  ui_support: "ui_support", auth: "auth", noise: "other" };

/** JSON pointer (RFC 6901). */
export const ptr = (...parts: (string | number)[]) => "#/" + parts.map((p) => String(p).replace(/~/g, "~0").replace(/\//g, "~1")).join("/");
const baseCt = (ct: string | null | undefined) => (ct || "").split(";")[0].trim().toLowerCase() || null;
const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const notEmpty = (v: any) => !(v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length));

/** Receipt text without the run's data: caller values become {input}, other numbers {n}. */
export function templateText(text: string, values: Record<string, any>): string {
  let t = String(text);
  for (const [name, v] of Object.entries(values).sort((a, b) => String(b[1]).length - String(a[1]).length)) {
    if (v !== null && v !== undefined && v !== "" && String(v).length >= 2) t = t.split(String(v)).join("{" + name + "}");
  }
  return t.replace(/(?<![{\w])\d[\d.,-]*\d|(?<![{\w])\d(?![\w}])/g, "{n}");
}

export function templateUrl(url: string | null | undefined, absolute = false): string | null {
  if (!url) return null;
  const sp = urlsplit(url);
  const q = parseQsl(sp.query, true).map(([k]) => `${k}={${k}}`).join("&");
  const base = absolute && sp.netloc ? `${sp.scheme}://${sp.netloc}` : "";
  return base + templatePath(sp.path) + (q ? `?${q}` : "");
}

/** The steps the runner executes: no auth; none if all are noise/ui support. */
export function operationSteps(act: any): any[] {
  const steps = (act.steps || []).filter((s: any) => s.role !== "auth");
  if (!steps.length || steps.every((s: any) => s.role === "noise" || s.role === "ui_support")) return [];
  return steps;
}

function targetOf(ref: string, f: any) {
  if (f.location === "path") return `${ref}.path.${f.position}`;
  if (f.location === "raw") return `${ref}.body`;
  return `${ref}.${f.location}.${f.field}`;
}

// ---------------------------------------------------------------- connection
export function connection(mapping: any, replay: any) {
  const login = mapping.login;
  const sess = mapping.session || {};
  const con: any = {
    portal: mapping.origin ?? null,
    session: login ? "portal session of the end user's own account, opened at runtime with that account's credential (the mapping never stores it)"
      : "no login seen while mapping: public pages, no account",
    credential: login ? { env: replay.credentialEnv ?? null, format: "user:password" } : null,
    login: null, cookies: sess.cookies || [], requirements: [] as string[],
  };
  if (login) {
    con.login = { ref: "mapping.json" + ptr("login"), page: templateUrl(login.page), request: `${login.method} ${templateUrl(login.url)}`,
      fields: Object.values<any>(login.fields || {}).map((f) => ({ field: f.field, kind: f.kind })) };
    con.requirements.push("account role: the same permissions as the account used while mapping " +
      "(the portal does not expose roles over HTTP; the builder's account owner decides)");
  }
  if ((sess.anti_bot || []).length) {
    con.requirements.push("anti-bot service in front of the portal (" + sess.anti_bot.join(", ") +
      "): replay may need a real browser session (dadi-run falls back to a headless browser)");
  } else {
    con.requirements.push("browser: not required; plain HTTP replay with the session cookies (dadi-run falls back to a headless browser if a step fails)");
  }
  con.requirements.push("device: none");
  return con;
}

// ---------------------------------------------------------------- per action
function readback(act: any, rep: any, reads: [string, Record<string, any>][]) {
  const mine: Record<string, any> = {};
  for (const spec of Object.values<any>(rep.inputs || {})) mine[norm(spec.label || spec.field)] = spec.sample;
  const mineVals = new Set(Object.values(mine).filter((v) => v !== null && v !== undefined && v !== "" && String(v).length >= 3).map(String));
  let best: any = null;
  for (const [rid, rinputs] of reads) {
    const keys = new Set(Object.values<any>(rinputs).map((s) => norm(s.label || s.field)));
    const vals = new Set(Object.values<any>(rinputs).filter((s) => s.sample !== null && s.sample !== undefined && s.sample !== "").map((s) => String(s.sample)));
    if ([...keys].some((k) => k in mine) || [...vals].some((v) => mineVals.has(v))) {
      return { action_id: rid, how: ["update", "delete"].includes(act.verb) ? "by_id" : "by_search" };
    }
    if (!Object.keys(rinputs).length && best === null) best = { action_id: rid, how: "by_listing" };
  }
  return best;
}

function partitionFields(bindings: any[]) {
  return {
    inputs: bindings.filter(b => b.source === "caller"),
    constants: bindings.filter(b => b.source === "fixed_rule"),
    state: bindings.filter(b => ["portal_session", "earlier_response", "runtime_state"].includes(b.source)),
  };
}

function buildAction(name: string, act: any, opKey: string, rep: any, reads: [string, Record<string, any>][], providers: Map<number, any>) {
  const steps = operationSteps(act);
  const rsteps = rep.steps || [];
  const byHar = new Map<any, number>();
  rsteps.forEach((s: any, i: number) => byHar.set(s.har_index ?? null, i));
  const mIdx = new Map<any, number>();
  (act.steps || []).forEach((s: any, j: number) => mIdx.set(s.har_index ?? null, j));
  const requests: any[] = [], bindings: any[] = [], gaps: string[] = [];
  const refOfHar = new Map<any, string>();
  let n = 0;
  const effect = rep.effect || (WRITE_VERBS.has(act.verb) ? "write" : "read");
  // caller inputs from replay.json: which (step, field) each one fills
  const caller = new Map<string, [string, any]>();
  for (const [inp, spec] of Object.entries<any>(rep.inputs || {})) for (const [i, key] of spec.targets || []) caller.set(`${i}\u0000${key}`, [inp, spec]);

  steps.forEach((st: any, i: number) => {
    const ri = byHar.has(st.har_index ?? null) ? byHar.get(st.har_index ?? null)! : i;
    let pageRef: string | null = null;
    if (st.page) {
      n += 1;
      pageRef = `req.${n}`;
      requests.push({ ref: pageRef, purpose: "load_page", method: "GET", url: templateUrl(st.page, true),
        why: "the form's hidden state (tokens, ViewState, defaults) is read fresh from this page",
        template: "replay.json" + ptr("operations", opKey, "steps", ri, "page") });
    }
    n += 1;
    const ref = `req.${n}`;
    refOfHar.set(st.har_index ?? null, ref);
    const su = urlsplit(st.url);
    requests.push({ ref, purpose: PURPOSE[st.role] || "other", method: st.method,
      url: `${su.scheme}://${su.netloc}${st.path_template || su.path}`,
      query: st.query || [], content_type: baseCt(st.content_type), body_kind: st.body_kind ?? null,
      headers: Object.keys(st.headers || {}).sort(pyCmp),
      template: "replay.json" + ptr("operations", opKey, "steps", ri),
      example: "mapping.json" + ptr("actions", name, "steps", mIdx.has(st.har_index ?? null) ? mIdx.get(st.har_index ?? null)! : i),
      har_index: st.har_index ?? null, recorded_status: st.status ?? null,
      ...(st.trigger ? { trigger: st.trigger } : {}) });
    if (st.status && st.status >= 400) gaps.push(`${ref} failed while mapping (HTTP ${st.status}): the recorded example is an error`);
    for (const [key, f] of Object.entries<any>(st.fields || {})) {
      const kind = f.kind;
      const b: any = { target: targetOf(ref, f) };
      const ck = `${ri}\u0000${key}`;
      const dep = (st.depends_on || []).find((d: any) => d.field === key) || {};
      const sourcePath = dep.response_path || f.source || null;
      const sourceIndex = dep.from_har_index ?? null;
      const link = /^(html\.link\.|location\.)/.test(sourcePath || "");
      if (f.origin === "previous_response" || link || kind === "dependency") {
        const local = sourceIndex !== st.har_index ? refOfHar.get(sourceIndex) : null;
        const provider = providers.get(sourceIndex);
        Object.assign(b, { source: "earlier_response", response_path: sourcePath, from_har_index: sourceIndex });
        if (local && sourcePath) b.from = `${local}.response`;
        else if (provider && provider.action_id !== act.action_id && sourcePath) b.from_action = provider;
        if (!local || !sourcePath || link) {
          b.question = sourcePath && (local || b.from_action)
            ? `Which result from ${provider?.action_id || local} supplies ${b.target}, and how is it selected?`
            : `Which recorded response and extraction supply ${b.target}?`;
          gaps.push(b.question);
        }
        b.rule = sourcePath ? `value at ${sourcePath}` : "earlier response value";
      } else if (caller.has(ck)) {
        const [inp, spec] = caller.get(ck)!;
        Object.assign(b, { source: "caller", input: inp, label: spec.label || null, type: "string", required: !!spec.required });
        if (spec.options && spec.options.length) {
          b.accepts = spec.options.map((o: any) => o.text || o.value).slice(0, 50);
          b.rule = "the caller passes the visible option text; dadi-run sends the option value";
        }
      } else if (kind === "parameter") {
        Object.assign(b, { source: "caller", input: f.label || f.field, type: "string", required: false });
      } else if (kind === "file") {
        Object.assign(b, { source: "caller", input: "file", type: "file", required: true });
      } else if (kind === "page_state") {
        Object.assign(b, { source: "earlier_response", from: `${pageRef || "the page that holds the form"}.response`,
          rule: `current value of form control '${f.field}' on that page` });
        if (!pageRef) {
          b.question = `Which recorded form page supplies ${b.target}?`;
          gaps.push(b.question);
        }
      } else if (kind === "session" || kind === "secret" || kind === "user") {
        const rule = { session: `issued by the portal at login (${f.source || "login response"})`,
          secret: "account password, resolved at runtime; never stored", user: "account user name, resolved at runtime" }[kind as "session"];
        Object.assign(b, { source: "portal_session", rule });
      } else if (kind === "button") {
        Object.assign(b, { source: "fixed_rule", rule: `submit control '${f.field}' is sent as pressed` });
      } else if (kind === "timestamp") {
        Object.assign(b, { source: "runtime_state", generator: "timestamp", rule: "current time (cache buster)" });
      } else { // constant
        const v = f.sample;
        const shown = v !== null && v !== undefined && ["string", "number", "boolean"].includes(typeof v) && String(v).length <= 60 && !String(v).startsWith("<opaque") ? v : null;
        Object.assign(b, { source: "fixed_rule", rule: shown !== null ? `constant value ${JSON.stringify(shown)}` : "constant taken from the template" });
      }
      bindings.push(b);
    }
  });
  bindings.push({ source: "portal_session", target: "req.*.header.Cookie", rule: "session cookies of the account (names only in connection)" });

  // outcome evidence: the effect step's response
  let eff: any = null;
  for (let i = steps.length - 1; i >= 0; i--) if (WRITE_VERBS.has(steps[i].verb)) { eff = steps[i]; break; }
  if (!eff && steps.length) eff = steps[steps.length - 1];
  const ev = (eff || {}).response || {};
  const effRef = refOfHar.get((eff || {}).har_index ?? null) ?? null;
  const samples: Record<string, any> = {};
  for (const [inp, spec] of Object.entries<any>(rep.inputs || {})) if (spec.sample !== null && spec.sample !== undefined && spec.sample !== "") samples[inp] = spec.sample;
  const resp: any = { ref: effRef, status: ev.status ?? null, mime: baseCt(ev.mime) };
  if (ev.title) resp.title = templateText(ev.title, samples);
  for (const k of ["tables", "json_keys", "file"]) if (notEmpty(ev[k])) resp[k !== "tables" ? k : "table_columns"] = ev[k];
  if (notEmpty(ev.echoes)) {
    const ri = byHar.has(eff.har_index ?? null) ? byHar.get(eff.har_index ?? null)! : 0;
    resp.echoes_inputs = [...new Set(ev.echoes.map((k: string) => (caller.get(`${ri}\u0000${k}`) || [k])[0]))].sort(pyCmp);
  }
  const out: any = { response: Object.fromEntries(Object.entries(resp).filter(([, v]) => notEmpty(v))) };
  if (effect === "write") {
    const receipt: any = {};
    if (notEmpty(ev.messages)) receipt.messages = ev.messages.map((m: string) => templateText(m, samples));
    if (ev.location) receipt.redirect = templateUrl(ev.location);
    if (notEmpty(ev.json_keys)) receipt.json_keys = ev.json_keys;
    out.receipt = Object.keys(receipt).length ? receipt : null;
    const rb = readback(act, rep, reads);
    out.readback = rb;
    // the receipt itself may carry the new record's id (redirect query or JSON key) that a read action takes
    const ids: Record<string, string> = {};
    for (const [k] of parseQsl(urlsplit(ev.location || "").query)) ids[norm(k)] = k;
    for (const k of ev.json_keys || []) ids[norm(k)] = k;
    for (const [rid, rinputs] of reads) {
      let hit: string | null = null;
      for (const [p, sp] of Object.entries<any>(rinputs)) {
        for (const nn of [norm(p), norm(sp.field)]) if (nn in ids) { hit = ids[nn]; break; }
        if (hit) break;
      }
      if (hit && rid !== opKey) {
        out.confirm_from_receipt = { action_id: rid, how: "by_id", id_from: (ev.location ? "receipt.redirect." : "receipt.json.") + hit };
        break;
      }
    }
    out.verifiable_if_response_lost = !!rb;
    out.basis = rb ? `run ${rb.action_id} (${rb.how}) and look for the record` : "no read action in this mapping can show the record: a lost response cannot be checked";
    if (!Object.keys(receipt).length) gaps.push("submit request identified; completion receipt unknown (the response shows no message, redirect or data)");
  } else {
    const has = ["tables", "json_keys", "file", "echoes"].filter((k) => notEmpty(ev[k]));
    out.basis = has.length ? "the response carries the data: " + has.join(", ") : "only the page title/status; no table, JSON or file was found in the recorded response";
  }
  return { requests, bindings, evidence: out, gaps, effect };
}

export function build(mapping: any, replay: any) {
  const ops = replay.operations || {};
  const con = connection(mapping, replay);
  const actionsOut: any[] = [];
  const reads: [string, Record<string, any>][] = Object.entries<any>(ops)
    .filter(([k, v]) => v.effect === "read" && (v.steps || []).length && k.startsWith("act_")).map(([k, v]) => [k, v.inputs || {}]);
  const candidates = new Map<number, Map<string, { action_id: string; revision: number }>>();
  for (const act of Object.values<any>(mapping.actions || {})) {
    for (const step of operationSteps(act)) {
      if (!act.action_id || act.revision == null || step.har_index == null) continue;
      const items = candidates.get(step.har_index) || new Map();
      items.set(act.action_id, { action_id: act.action_id, revision: act.revision });
      candidates.set(step.har_index, items);
    }
  }
  const providers = new Map([...candidates].filter(([, items]) => items.size === 1)
    .map(([index, items]) => [index, [...items.values()][0]]));
  for (const [name, act] of Object.entries<any>(mapping.actions || {})) {
    const aid = act.action_id;
    if (!aid || !operationSteps(act).length) continue;
    const opKey = aid in ops ? aid : Object.keys(ops).find((k) => ops[k].action === name) || aid;
    const rep = ops[opKey] || {};
    const { requests, bindings, evidence, gaps, effect } = buildAction(name, act, opKey, rep, reads, providers);
    const namedBy = act.named_by || "request";
    const isIntent = /^(intent|intenci[oó]n):/i.test(name || "");
    if (namedBy !== "business_action" && namedBy !== "rule" && !isIntent) {
      const who = [null, undefined, "baseline"].includes(mapping.decided_by)
        ? "the rules baseline could not match it to one of the person's business actions (run with a decider, e.g. --decider openai, and the action list)"
        : "the decider did not match it to any of the person's business actions (is it in --actions?)";
      gaps.unshift("business action not identified: named from the " + (namedBy === "ui" ? "UI click" : "request path") + "; " + who);
    }
    if (act.variant_of) {
      const main = (mapping.actions || {})[act.variant_of] || {};
      gaps.push(`labeled with the same business action as ${main.action_id || act.variant_of} ("${act.variant_of}") ` +
        "but uses a route or write request shape that action does not carry: " +
        "confirm whether it is its own business action or another way to do that one");
    }
    actionsOut.push({
      action_id: aid, revision: act.revision ?? null, status: gaps.length ? "partial" : "complete", gaps,
      meaning: { name: name.replace(/^(intent|intenci[oó]n):\s*/i, ""), effect, verb: act.verb ?? null, changes_data: effect === "write",
        summary: `${effect === "write" ? "Changes" : "Reads"} portal data (${act.verb}) in ${requests.length} request(s): ` +
          requests.map((r) => `${r.ref} ${r.method} ${r.purpose}`).join(", "),
        named_by: namedBy, usage_pct: act.usage_pct ?? null },
      requests, bindings, fields: partitionFields(bindings), connection: { ref: ptr("connection"), session: con.login ? "end user account" : "none (public)" },
      outcome_evidence: evidence,
    });
  }
  const forms = mapping.unexecuted_forms || [];
  forms.forEach((f: any, fi: number) => {
    const aid = f.action_id;
    if (!aid) return;
    const rep = ops[aid] || {};
    const effect = f.effect || "write";
    const reqs: any[] = [
      { ref: "req.1", purpose: "load_page", method: "GET", url: templateUrl(f.page, true), template: "replay.json" + ptr("operations", aid, "form", "page") },
      { ref: "req.2", purpose: effect === "write" ? "submit" : "fetch_data", method: (f.method || "GET").toUpperCase(),
        url: templateUrl(f.action, true), template: "replay.json" + ptr("operations", aid, "form"), example: "mapping.json" + ptr("unexecuted_forms", fi) },
    ];
    const binds: any[] = [];
    const byField: Record<string, string> = {};
    for (const [inp, spec] of Object.entries<any>(rep.inputs || {})) byField[spec.field] = inp;
    const tgt = reqs[1].method === "GET" ? "query" : "body";
    for (const fld of f.fields || []) {
      if (!fld.name) continue;
      const t = `req.2.${tgt}.${fld.name}`;
      if (["submit", "button", "image", "reset"].includes(fld.type)) binds.push({ source: "fixed_rule", target: t, rule: `submit control '${fld.name}' is sent as pressed` });
      else if (fld.type === "hidden") binds.push({ source: "earlier_response", from: "req.1.response", target: t, rule: `current value of hidden control '${fld.name}' on the page` });
      else if (fld.type === "password") binds.push({ source: "portal_session", target: t, rule: "account password, resolved at runtime; never stored" });
      else binds.push({ source: "caller", input: byField[fld.name] ?? fld.name, label: fld.label || null, type: fld.type === "file" ? "file" : "string",
        required: !!fld.required, target: t });
    }
    binds.push({ source: "portal_session", target: "req.*.header.Cookie", rule: "session cookies of the account" });
    actionsOut.push({
      action_id: aid, revision: f.revision ?? null, status: "partial",
      gaps: ["form seen but never submitted while mapping (safe mode): the request is inferred from the HTML form, with no recorded response, so the outcome evidence is unknown"],
      meaning: { name: rep.action || (f.submits && f.submits.length ? f.submits : [f.id || "submit"])[0], effect, verb: effect === "write" ? "write" : "read",
        changes_data: effect === "write", summary: `Form on "${f.page_title ?? "None"}" (${binds.length - 1} fields)`, named_by: "form" },
      requests: reqs, bindings: binds, fields: partitionFields(binds), connection: { ref: ptr("connection"), session: con.login ? "end user account" : "none (public)" },
      outcome_evidence: { response: null, basis: "not executed while mapping" },
    });
  });
  return {
    format: FORMAT, site: mapping.site ?? null, origin: mapping.origin ?? null, decided_by: mapping.decided_by ?? null,
    rules: { action_id: "names one business action on this portal; stays when the portal implementation changes",
      revision: "goes up when the mapping of that action changes (requests, bindings, evidence shape)",
      new_action_id: "only when the business action itself changes", not_in_id: ["caller inputs", "the account used"],
      registry: "mapping/action_registry.json" },
    artifacts: { templates: "replay.json", examples: "mapping.json", recording: "network.har (scrubbed)", integration_definition: "integration_definition.json" },
    connection: con, actions: actionsOut,
  };
}

export function summary(h: any): string {
  return h.actions.map((a: any) => `  ${a.action_id} r${a.revision} ${a.status.padEnd(8)} ${a.meaning.effect.padEnd(5)} ${String(a.meaning.name).slice(0, 60)}` +
    (a.gaps.length ? `  gap: ${a.gaps[0].slice(0, 90)}` : "")).join("\n");
}
