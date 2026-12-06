// mapping.json -> the team's integration definition v2 (docs/03-integration-definition.md) + replay.json (what
// dadi-run executes). Each business action becomes an `operation` whose id is its act_N; `effect` comes from the
// verb the decider decided. inputSchema: only the fields the person typed (kind "parameter"), named after their
// visible label; fixed dropdowns become an enum with the visible text. Transport "cli" (dadi-run), because the
// host's http transport cannot carry session cookies, urlencoded/ViewState forms or query strings on GET.
import * as U from "./universal.js";
import { asciiFold, pyStr } from "./py.js";
import { operationSteps } from "./handoff.js";

const WRITE_VERBS = new Set(["create", "update", "delete"]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><title>Legacy</title>' +
  '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h6"/></svg>';

export function slug(text: string | null | undefined, maxlen = 60): string {
  let t = asciiFold(text || "").toLowerCase();
  t = t.replace(/^(intent|intenci[oó]n|intencion):\s*/, "").replace(/\(.*?\)/g, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return (t || "op").slice(0, maxlen).replace(/^_+|_+$/g, "");
}

export function cleanField(name: string): string {
  const parts = name.split(/[$:.]/);
  return parts[parts.length - 1].replace(/\[\d+\]/g, "").replace(/_input$/, "").replace(/[^A-Za-z0-9_]/g, "_") || "field";
}

function propName(f: any): string {
  if (f.label && slug(f.label, 40).length >= 2) return slug(f.label, 40);
  if (f.location === "path") return slug(f.field, 40);
  return cleanField(f.field);
}

function jsonType(v: any): string {
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return "string";
}

function enumFor(f: any, samples: any[], dropEmpty = false): string[] | null {
  const opts = (f.options || []).filter((o: any) => o.value !== null && o.value !== undefined && !(dropEmpty && o.value === ""));
  if (!opts.length || opts.length > 100) return null;
  const values = new Set(opts.map((o: any) => o.value));
  if (samples.some((s) => s !== null && s !== undefined && s !== "" && !values.has(pyStr(s)))) return null; // dependent dropdown
  const labels = opts.map((o: any) => o.text || o.value);
  if (new Set(labels).size === labels.length && labels.every(Boolean)) return labels;
  return opts.map((o: any) => o.value);
}

export function build(mapping: any): [any, any] {
  const site: string = mapping.site;
  const host = site.split(":")[0];
  const sid = slug(site.replace(/\./g, "-").replace(/:/g, "-"), 100).replace(/_/g, "-").slice(0, 128);
  const originHttps = `https://${site}`;
  const realOrigin = mapping.origin || originHttps;
  const ops: Record<string, any> = {}, replay: Record<string, any> = {}, caps: string[] = [];
  for (const [name, act] of Object.entries<any>(mapping.actions)) {
    const steps = operationSteps(act);
    if (!steps.length) continue;
    const effect = WRITE_VERBS.has(act.verb) || steps.some((s: any) => WRITE_VERBS.has(s.verb)) ? "write" : "read";
    let opname: string = act.action_id || slug(name); // the operation id IS the action_id (act_N; older mapping.json: the name)
    while (opname in ops) opname += "_2";
    // 1) group parameter fields: the same field in several steps, or two fields that carry the same value in every
    //    pass (e.g. the RUT sent to the JSON service and to the form), are a single input
    const groups: { raw: Set<string>; vals: string[]; fields: [any, any][]; targets: [number, string][] }[] = [];
    steps.forEach((st: any, i: number) => {
      for (const [key, f] of Object.entries<any>(st.fields)) {
        if (f.kind !== "parameter") continue;
        const vals = (f.values && f.values.length ? f.values : [f.sample]).map(pyStr);
        const rk = `${f.location}\u0000${f.field}`;
        let g = groups.find((g) => g.raw.has(rk));
        if (!g) g = groups.find((g) => JSON.stringify(g.vals) === JSON.stringify(vals) && (vals.length >= 2 || vals[0].length >= 6) && !["", "None"].includes(vals[0]));
        if (!g) {
          g = { raw: new Set(), vals, fields: [], targets: [] };
          groups.push(g);
        }
        g.raw.add(rk);
        g.fields.push([st, f]);
        g.targets.push([i, key]);
      }
    });
    // 2) name (the visible label wins), type, enum and whether it is required
    const props: Record<string, any> = {}, inputs: Record<string, any> = {};
    for (const g of groups) {
      const [st0, f0] = g.fields.find(([, f]) => f.label) || g.fields[0];
      let prop = propName(f0);
      while (prop in props) prop += "_2";
      const samples = f0.values && f0.values.length ? f0.values : [f0.sample];
      const sch: any = { type: f0.location === "body" && st0.body_kind === "json" ? jsonType(f0.sample) : "string" };
      const sel = g.fields.map(([, f]) => f).find((f) => f.options && f.options.length);
      if (sel) {
        const en = enumFor(sel, sel.values && sel.values.length ? sel.values : [sel.sample], effect === "write");
        if (en) sch.enum = en;
      }
      props[prop] = sch;
      const always = samples.every((x: any) => x !== null && x !== undefined && x !== "" && x !== "None");
      const keyLike = g.fields.some(([, f]) => f.location === "path" || f.origin === "previous_response");
      inputs[prop] = { field: f0.field, location: f0.location, label: f0.label || "", targets: g.targets, sample: f0.sample ?? null,
        values: f0.values ?? null, options: (sel || {}).options ?? null, control: (sel || f0).control ?? null,
        required: (always && effect === "write") || (keyLike && always) };
    }
    const required = Object.keys(inputs).filter((p) => inputs[p].required).sort();
    const words = name.split(/\s+/).filter(Boolean);
    const cap = `${slug(words.length ? words[words.length - 1] : "portal", 40)}.${effect}`.replace(/[^a-z0-9_.]/g, "_");
    caps.push(cap);
    const schema: any = { type: "object", properties: props, additionalProperties: false };
    if (required.length) schema.required = required;
    ops[opname] = { args: ["run", "--site", sid, "--op", opname], stdin: "json", effect, capability: cap, inputSchema: schema,
      outputSchema: { type: "object", properties: {}, additionalProperties: true } };
    replay[opname] = { action_id: act.action_id ?? null, revision: act.revision ?? null, action: name, effect, verb: act.verb,
      usage_pct: act.usage_pct ?? null, inputs,
      steps: steps.map((s: any) => {
        const o: any = {};
        for (const k of ["har_index", "method", "path_template", "content_type", "body_kind", "headers", "page", "referer", "fields", "status", "response"]) o[k] = s[k] ?? null;
        o.url = s.recorded_url || s.url;
        return o;
      }) };
  }
  // forms the explorer saw but did not submit (safe mode): write or read operations by their effect
  for (const f of mapping.unexecuted_forms || []) {
    const label = (f.submits && f.submits.length ? f.submits : [f.id || "submit"])[0];
    const opname: string = f.action_id || f.signature || U.formSignature(site, f, f.effect || "write");
    const effect = f.effect || "write";
    if (opname in ops) continue;
    const props: Record<string, any> = {}, inputs: Record<string, any> = {};
    for (const fld of f.fields) {
      if (fld.name && !["submit", "button", "image", "reset", "password", "file"].includes(fld.type)) {
        let p = (fld.label ? slug(fld.label, 40) : "") || cleanField(fld.name);
        while (p in props) p += "_2"; // two fields with the same label
        props[p] = { type: "string" };
        inputs[p] = { field: fld.name, location: "form", label: fld.label || "", targets: [], sample: null };
      }
    }
    const cap = `${slug(label, 40)}.${effect}`.replace(/[^a-z0-9_.]/g, "_");
    caps.push(cap);
    ops[opname] = { args: ["run", "--site", sid, "--op", opname], stdin: "json", effect, capability: cap,
      inputSchema: { type: "object", properties: props, additionalProperties: false },
      outputSchema: { type: "object", properties: {}, additionalProperties: true } };
    replay[opname] = { action_id: f.action_id ?? null, revision: f.revision ?? null, action: `${label} (${f.page_title ?? "None"})`,
      effect, verb: effect === "write" ? "write" : "read", unverified: true,
      form: { page: f.page, method: f.method, action: f.action, button: label }, inputs, steps: [] };
  }
  if (!Object.keys(ops).length) throw new Error("The mapping has no business actions to turn into operations.");
  let reads = Object.keys(ops).filter((k) => ops[k].effect === "read" && !(ops[k].inputSchema.required || []).length && !replay[k].unverified);
  if (!reads.length) { // the probe must be a read with no required inputs: a minimal one that only checks the session
    const probeId = "probe_session"; // not a business action: no action_id
    ops[probeId] = { args: ["run", "--site", sid, "--op", probeId], stdin: "json", effect: "read", capability: "session.read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object", properties: {}, additionalProperties: true } };
    replay[probeId] = { action_id: null, action: "check session", effect: "read", verb: "read", inputs: {}, steps: [] };
    caps.push("session.read");
    reads = [probeId];
  }
  const downloads = (k: string) => { // the probe should not download files
    const st = replay[k].steps || [];
    const mime = st.length ? ((st[st.length - 1].response || {}).mime || "") : "";
    return /pdf|excel|spreadsheet|csv|octet-stream|zip|msword/.test(mime);
  };
  const key = (k: string) => [downloads(k) ? 1 : 0, Object.keys(ops[k].inputSchema.properties).length, -(replay[k].usage_pct || 0)];
  const probeOp = reads.reduce((best, k) => {
    const a = key(k), b = key(best);
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? k : best;
    return best;
  });
  let env = "DADI_" + host.split(".")[0].toUpperCase().replace(/[^A-Z0-9]/g, "_").slice(0, 40) + "_SECRET";
  if (!/^[A-Z]/.test(env.slice(5))) env = "DADI_PORTAL_SECRET";
  const today = new Date().toISOString().slice(0, 10);
  const definition = {
    version: 2, id: sid, revision: today, name: `${site} (legacy, mapped by DADI)`, category: "Legacy", svg: SVG,
    source: { docsUrl: originHttps, sourceUrl: originHttps,
      version: `Mapped by DADI from network requests, ${today}, decided by ${mapping.decided_by ?? "None"}` },
    origins: [originHttps],
    auth: { type: "bearer", vaultRef: `${sid.slice(0, 100)}.login` },
    transport: { kind: "cli", command: "dadi-run", credentialEnv: env },
    setup: { label: `User and password for ${site} (format user:password)`.slice(0, 100), guideUrl: originHttps,
      permissions: Object.entries(ops).slice(0, 50).map(([k, v]) => `${v.effect}: ${k}`) },
    probe: { operation: probeOp, input: {}, cost: "Free: logs in to the portal and runs one read-only query" },
    capabilities: [...new Set(caps)].sort(),
    operations: ops,
  };
  return [definition, { version: 2, site, origin: realOrigin, id: sid, credentialEnv: env, decided_by: mapping.decided_by ?? null,
    login: mapping.login ?? null, operations: replay }];
}
