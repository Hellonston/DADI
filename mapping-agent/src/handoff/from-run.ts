// Pipeline -> gate: every action of a mapping run (handoff.json dadi.handoff/1 + replay.json) becomes a proposal that goes
// through MappingStore.submit like any other producer. Nothing here can mark an action complete: a run has no independent
// acceptance case (no reset method, no expected observation written before the candidate runs), so its actions land as
// partial with the exact questions the builder or a person must answer. Unknown sources stay unbound on purpose: the gate
// turns them into binding questions instead of the converter guessing.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { portalKey, type MappingStore, type SubmitResult } from "./store.js";
import type { Binding, Evidence, Fact, Proposal, Ref, RequestTemplate, Variable } from "./types.js";

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
/** RFC 6901 pointer lookup ("replay.json#/operations/act_2/steps/0"). */
function at(doc: any, pointer: string) {
  const path = pointer.split("#")[1] || "";
  let cur = doc;
  for (const raw of path.split("/").slice(1)) {
    if (cur === undefined || cur === null) return undefined;
    cur = cur[raw.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return cur;
}
const varName = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^_+|_+$/g, "") || "value";
const OPAQUE = /^<(opaque|secret|user)/;
const CSRF = /csrf|xsrf|authenticity|requestverification|__requestverificationtoken|token/i;

type Built = { proposal: Proposal; notes: string[] };

/** Build one proposal from a dadi.handoff/1 action. Templates and evidence are stored first (content-addressed). */
export function proposalFromRunAction(store: MappingStore, portalRef: string, a: any, replay: any, run: { dir: string; site: string; decidedBy: string | null }, connection: any): Built {
  const notes: string[] = [];
  const steps: Binding["steps"] = [];
  const variables: Variable[] = [];
  const tpls: RequestTemplate[] = [];
  const refIndex = new Map<string, number>(); // req.N -> step index
  (a.requests || []).forEach((r: any, i: number) => refIndex.set(r.ref, i));

  (a.requests || []).forEach((r: any, i: number) => {
    // url: single-brace placeholders of the run ({id}, {k}) become {{...}}; only bindings below give them a source
    let url = String(r.url || "").replace(/\{([A-Za-z0-9_.-]+)\}/g, (_, n) => `{{${varName(n)}}}`);
    const body: Record<string, string> = {};
    tpls.push({ schema: "dadi.request-template/1", portalRef, method: String(r.method || "GET").toUpperCase(), url, headers: {},
      bodyKind: r.body_kind === "json" ? "json" : r.body_kind === "form" || (r.purpose === "submit" && String(r.method).toUpperCase() !== "GET") ? "form" : "none",
      body, source: { artifact: `${run.site}/handoff.json`, version: null, pointer: r.template || `#/actions/${a.action_id}/requests/${i}` }, redacted: true });
  });

  const source = (ptr: string | undefined) => (ptr ? at(replay, ptr) : undefined);
  for (const b of a.bindings || []) {
    const m = /^(req\.\d+)\.(query|body|path|header)\.(.+)$/.exec(b.target || "");
    if (!m) continue; // req.*.header.Cookie: the session cookies come from the authenticated test environment, never the handoff
    const si = refIndex.get(m[1]);
    if (si === undefined) continue;
    const where = m[2], field = m[3];
    const t = tpls[si];
    const rstep = source(a.requests[si].template);
    const replayField = rstep?.fields?.[`${where}.${field}`];
    const sample = replayField?.sample;
    let value: string;
    let v: Variable | null = null;
    if (b.source === "caller") {
      const name = varName(b.input || field);
      v = { name, required: !!b.required, destination: `step[${si}].${where}.${field}`, source: { kind: "caller_input", input: name } };
      value = `{{${name}}}`;
    } else if (b.source === "earlier_response") {
      const from = /^(req\.\d+)\.response/.exec(b.from || "")?.[1];
      const fi = from ? refIndex.get(from) : undefined;
      const name = varName(`${field}_from_step${fi ?? "x"}`);
      value = `{{${name}}}`;
      const control = /form control '([^']+)'|hidden control '([^']+)'/.exec(b.rule || "");
      const jsonPath = /value at (.+)$/.exec(b.rule || "")?.[1];
      if (fi !== undefined && fi < si && control) v = { name, required: true, destination: `step[${si}].${where}.${field}`, source: { kind: "previous_step", step: fi, extract: { from: "html_input", path: control[1] || control[2] } } };
      else if (!b.question && fi !== undefined && fi < si && jsonPath && jsonPath !== "None" && !/^(html\.|location\.|xml\.|delta\.|header\.|set-cookie$)/.test(jsonPath)) {
        v = { name, required: true, destination: `step[${si}].${where}.${field}`, source: { kind: "previous_step", step: fi, extract: { from: "json", path: jsonPath.replace(/^\$\.?/, "") } } };
      }
      else notes.push(b.question || `${b.target}: earlier-response source not executable (${b.rule || b.from}); left unbound for the gate to ask`);
    } else if (b.source === "portal_session") {
      const name = varName(field);
      value = `{{${name}}}`;
      if (CSRF.test(field)) v = { name, required: true, destination: `step[${si}].${where}.${field}`, source: { kind: "authenticated_context", key: "csrf" } };
      else notes.push(`${b.target}: portal-session value other than csrf; left unbound (credentials never enter the handoff)`);
    } else if (b.source === "fixed_rule" && b.rule !== "current time (cache buster), any value works") {
      const shown = /constant value (".*")$/.exec(b.rule || "")?.[1];
      const button = /submit control '([^']+)'/.exec(b.rule || "");
      const literal = shown !== undefined ? String(JSON.parse(shown)) : sample !== undefined && sample !== null && !OPAQUE.test(String(sample)) ? String(sample)
        : button ? String(source(a.requests[si].template)?.button ?? button[1]) : null;
      const name = varName(field);
      value = `{{${name}}}`;
      if (literal !== null) v = { name, required: true, destination: `step[${si}].${where}.${field}`, source: { kind: "constant", value: literal, rationale: b.rule || "fixed in the recorded request" } };
      else notes.push(`${b.target}: constant not recoverable from the run (opaque); left unbound`);
    } else {
      value = `{{${varName(field)}}}`;
      notes.push(`${b.target}: runtime state must be generated; left unbound for the gate to ask`);
    }
    if (v) variables.push(v);
    if (where === "query") t.url += (t.url.includes("?") ? "&" : "?") + `${encodeURIComponent(field)}=${value}`;
    else if (where === "body") t.body[field] = value;
    else if (where === "header") t.headers[field] = value;
    else if (where === "path") {
      const segs = t.url.split("/");
      const pos = Number(field);
      // the run's position indexes path.split("/") (0 = the empty string before the first slash); "scheme:", "", "host" come first in a URL
      const off = t.url.indexOf("://") >= 0 ? 2 : 0;
      if (Number.isInteger(pos) && segs[off + pos] !== undefined)
        segs[off + pos] = (replayField?.path_prefix ?? "") + value + (replayField?.path_suffix ?? "");
      t.url = segs.join("/");
    }
  }
  // the query of a page load was templated by the run ({k}) but nothing binds it: keep the placeholder, the gate asks
  tpls.forEach((t, i) => steps.push({ index: i, template: store.putTemplate(t), purpose: a.requests[i].purpose || "request" }));

  // evidence: what the worker's UI recording showed (scrubbed run artifacts). Never independent of the candidate.
  const oe = a.outcome_evidence || {};
  const facts: Fact[] = [];
  if (oe.response?.status) facts.push({ kind: "response_status", value: oe.response.status });
  for (const msg of oe.receipt?.messages || []) facts.push({ kind: "message", text: String(msg) });
  const executed = !!oe.response;
  if (!executed) facts.push({ kind: "form_opened", form: String(a.meaning?.name || a.action_id) });
  const ev: Evidence = { schema: "dadi.evidence/1", portalRef, tenant: null, kind: executed ? "worker_ui_recording" : "page_load",
    description: executed ? `recorded response of ${oe.response.ref || "the effect request"} while mapping` : "form seen, never submitted while mapping (safe mode)",
    provenance: `run ${run.site}: ${a.requests?.map((r: any) => r.har_index != null ? `network.har#${r.har_index}` : r.template).filter(Boolean).join(", ") || "handoff.json"} (scrubbed)`,
    capturedAt: "1970-01-01T00:00:00Z", facts, redacted: true };
  const evRef: Ref = store.putEvidence(ev);

  const write = a.meaning?.effect === "write";
  const keyInput = variables.find((v) => v.source.kind === "caller_input")?.name || "none";
  const browser = (connection?.requirements || []).find((s: string) => /anti-bot/.test(s)) || null;
  const proposal: Proposal = {
    portalRef,
    actionId: a.action_id || null,
    meaning: { businessAction: String(a.meaning?.name || a.action_id), verb: String(a.meaning?.verb || (write ? "write" : "read")),
      intent: String(a.meaning?.summary || ""), effect: { claim: write ? "completed" : "read", description: String(oe.basis || (write ? "changes portal data" : "reads portal data")) } },
    binding: { steps, variables },
    authority: { accountContext: String(connection?.session || "unknown"),
      role: "the role of the account used while mapping (the portal exposes no roles over HTTP)", tenantScope: "none",
      dependencies: { browser, device: null, network: null } },
    outcome: { observable: String(oe.basis || "unknown"), targetRecord: { type: "record", keyInput },
      lookAlikes: [], afterLostResponse: { verifiable: !!oe.verifiable_if_response_lost, how: String(oe.basis || "unknown") } },
    evidence: { refs: [evRef], acceptanceCase: null },
    proposedBy: { kind: "pipeline", model: run.decidedBy, confidence: null, note: `converted from ${run.site}/handoff.json (dadi.handoff/1) ${a.action_id} r${a.revision ?? "?"}` },
  };
  return { proposal, notes };
}

/** Publish every action of a run directory into the store (submittedVia "pipeline"). */
export function publishRun(store: MappingStore, runDir: string, o: { portalRef?: string } = {}) {
  for (const f of ["handoff.json", "replay.json"]) if (!existsSync(join(runDir, f))) throw new Error(`${runDir}/${f} missing: run the mapping first`);
  const h = readJson(join(runDir, "handoff.json"));
  const replay = readJson(join(runDir, "replay.json"));
  const site = String(h.site || replay.site || "portal");
  const portalRef = o.portalRef || portalKey(site);
  const out: { actionId: string | null; name: string; result: SubmitResult; notes: string[] }[] = [];
  // the request signature under which the registry kept each id (mapping.json), so a renamed action keeps its id
  const sigOf: Record<string, string> = {};
  if (existsSync(join(runDir, "mapping.json"))) {
    const m = readJson(join(runDir, "mapping.json"));
    for (const x of [...Object.values<any>(m.actions || {}), ...(m.unexecuted_forms || [])]) if (x?.action_id && x.signature) sigOf[x.action_id] = x.signature;
  }
  for (const a of h.actions || []) {
    const { proposal, notes: n } = proposalFromRunAction(store, portalRef, a, replay, { dir: runDir, site, decidedBy: h.decided_by ?? null }, h.connection);
    const notes = [...(a.gaps || []).map((g: string) => `run gap: ${g}`), ...n];
    out.push({ actionId: a.action_id ?? null, name: proposal.meaning.businessAction, result: store.submit(proposal, "pipeline", { signature: sigOf[a.action_id] ?? null }), notes });
  }
  return { portalRef, site, actions: out };
}
