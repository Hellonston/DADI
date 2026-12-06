// Tools of the mapping agent. Each one wraps a deterministic, generalist piece of the pipeline: the agent decides
// what to run next (explore more, which business actions to look for, when to verify), never how a site works.
// Safety lives here, not in the prompt: writes on the site only when the caller allowed them (request context
// "allowWrites"), credentials only from the environment, and no tool returns a password.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { pick } from "../core/deciders.js";
import { runPipeline } from "../core/pipeline.js";
import { runDirFor } from "../core/runs.js";
import { validateDefinition } from "../core/validate.js";
import { explore } from "../explore/explore.js";
import { publishRun } from "../handoff/from-run.js";
import { MappingStore } from "../handoff/store.js";
import { credentials, findReplay, install, resolveOp, runOp, stateDir, verify } from "../runner/runner.js";

type Ctx = { requestContext?: { get: (k: string) => unknown } } | undefined;
const allowed = (ctx: Ctx) => ctx?.requestContext?.get("allowWrites") === true;
const ctxValue = (ctx: Ctx, k: string) => ctx?.requestContext?.get(k) as string | undefined;
const say = (m: string) => process.stderr.write(m + "\n");
const SECRET_ENV = /(_SECRET|_PASS|_PASSWORD|API_KEY|TOKEN)$/;
/** Last line of defense: never hand the model a value of a secret environment variable. */
function maskEnvSecrets(text: string) {
  let out = text;
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || v.length < 4 || !SECRET_ENV.test(k)) continue;
    for (const part of v.includes(":") && k.endsWith("_SECRET") ? [v, v.slice(v.indexOf(":") + 1)] : [v]) {
      if (part.length >= 4) out = out.split(part).join("<secret>");
    }
  }
  return out;
}
const clip = (s: string, n = 12000) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);

function actionsSummary(handoff: any) {
  return (handoff?.actions || []).map((a: any) => ({
    action_id: a.action_id, revision: a.revision, name: a.meaning?.name ?? null, effect: a.meaning?.effect ?? null, verb: a.meaning?.verb ?? null,
    named_by: a.meaning?.named_by ?? null, status: a.status, gaps: a.gaps || [], usage_pct: a.meaning?.usage_pct ?? null,
  }));
}

export const exploreSite = createTool({
  id: "explore-site",
  description: "Open a legacy web site in a real browser, walk it on its own (pages with data and forms first, task words count) " +
    "and record network.har + actions.jsonl + forms.json into a run folder. Logs in with DADI_USER/DADI_PASS from the environment " +
    "if set. Submits only read-only forms (search, filters) unless the caller allowed writes. Returns the run folder for map-capture.",
  inputSchema: z.object({
    url: z.string().describe("Start URL of the site"),
    task: z.string().optional().describe("What the person wants to do on the site; its words steer the exploration"),
    maxPages: z.number().int().min(1).max(80).optional().describe("Pages to visit (default 20)"),
    loginUrl: z.string().optional().describe("Login page if it is not the start URL"),
    outDir: z.string().optional().describe("Run folder; a new one under runs/ by default"),
  }),
  outputSchema: z.object({ outDir: z.string(), pages: z.number(), visited: z.array(z.string()), forms: z.number(), unsubmitted: z.number(), loggedIn: z.boolean() }),
  execute: async (input, ctx) => {
    const outDir = input.outDir || runDirFor(input.url);
    const r = await explore({ url: input.url, outDir, maxPages: input.maxPages, loginUrl: input.loginUrl, task: input.task, allowWrites: allowed(ctx), log: say });
    return { outDir: r.outDir, pages: r.pages, visited: r.visited.slice(0, 40), forms: r.forms, unsubmitted: r.unsubmitted, loggedIn: r.loggedIn };
  },
});

export const mapCaptureTool = createTool({
  id: "map-capture",
  description: "Map a run folder (network.har + actions.jsonl [+ forms.json]) into business actions: filters noise with universal rules, " +
    "asks the Decisions API (gpt-6-luna) about each request (role, verb, business action, critical), assigns stable act_N ids and revisions, " +
    "and writes mapping.json, report.md, integration_definition.json, replay.json and handoff.json. Returns one line per action with status and gaps.",
  inputSchema: z.object({
    runDir: z.string().describe("Run folder from explore-site (or a capture)"),
    task: z.string().optional().describe("The person's task, as context for the decisions"),
    businessActions: z.array(z.string()).optional().describe("Business actions the person cares about, in their words, e.g. ['create dispatch guide','void guide']"),
    site: z.string().optional().describe("Host of the site when the HAR has several"),
  }),
  outputSchema: z.object({
    runDir: z.string(), decider: z.string(), actions: z.array(z.any()), operations: z.number(), valid: z.boolean().nullable(), validation: z.string(),
    unexecutedForms: z.number(), registry: z.string().nullable(),
  }),
  execute: async (input, ctx) => {
    const decider = ctxValue(ctx, "decider");
    const r = await runPipeline({ captureDir: input.runDir, task: input.task, actions: input.businessActions, site: input.site,
      decider, quiet: true, log: say, registry: ctxValue(ctx, "registry") });
    const v = await validateDefinition(r.definition);
    return { runDir: input.runDir, decider: r.decider || pick(decider), actions: actionsSummary(r.handoff),
      operations: r.definition ? Object.keys(r.definition.operations).length : 0, valid: v.valid, validation: v.message,
      unexecutedForms: (r.mapping.unexecuted_forms || []).length, registry: r.mapping.registry ?? null };
  },
});

const FILES = ["report.md", "handoff.json", "forms.json", "mapping.json", "integration_definition.json", "decisions_per_request.json"] as const;
export const readRunFile = createTool({
  id: "read-run-file",
  description: "Read one result file of a run folder (report.md is the human summary; handoff.json has each action's requests, bindings, " +
    "outcome evidence and gaps; forms.json lists the forms seen and whether they were submitted). Long files are cut.",
  inputSchema: z.object({ runDir: z.string(), file: z.enum(FILES), maxChars: z.number().int().min(500).max(40000).optional() }),
  outputSchema: z.object({ file: z.string(), exists: z.boolean(), content: z.string() }),
  execute: async ({ runDir, file, maxChars }) => {
    const path = join(resolve(runDir), file);
    if (!existsSync(path)) return { file, exists: false, content: "" };
    return { file, exists: true, content: clip(maskEnvSecrets(readFileSync(path, "utf8")), maxChars ?? 12000) };
  },
});

export const verifyRun = createTool({
  id: "verify-run",
  description: "Install the run's replay.json for dadi-run and replay each operation over HTTP (browser fallback) with the recorded values, " +
    "checking for evidence that it worked. Write operations run only if the caller allowed writes; otherwise they are reported as skipped. " +
    "Needs the site credential in the environment (DADI_<SITE>_SECRET=user:password) when the site has a login.",
  inputSchema: z.object({ runDir: z.string(), ops: z.array(z.string()).optional().describe("act_N ids; all by default"), browser: z.boolean().optional() }),
  outputSchema: z.object({ site: z.string(), verified: z.number(), total: z.number(), ok: z.boolean(), operations: z.record(z.string(), z.any()) }),
  execute: async ({ runDir, ops, browser }, ctx) => {
    const inst = install(runDir);
    const { summary, ok } = await verify(inst.installed, { ops: ops?.join(","), allowWrites: allowed(ctx), browser });
    const operations = Object.fromEntries(Object.entries<any>(summary.operations).map(([k, v]) =>
      [k, { status: v.status, via: v.via, evidence: v.evidence, error: v.error, errors: v.errors, reason: v.reason }]));
    return JSON.parse(maskEnvSecrets(JSON.stringify({ site: summary.site, verified: summary.verified, total: summary.total, ok, operations })));
  },
});

export const runOperation = createTool({
  id: "run-operation",
  description: "Run one mapped operation (act_N or its name) of an installed site with the given inputs and return the result " +
    "(title, tables, messages, JSON or file). Write operations only if the caller allowed writes.",
  inputSchema: z.object({ site: z.string().describe("Site id from verify-run / dadi-run list"), op: z.string(), input: z.record(z.string(), z.any()).optional() }),
  outputSchema: z.object({ ok: z.boolean(), result: z.any() }),
  execute: async ({ site, op, input }, ctx) => {
    const [replay, sdir] = findReplay(site);
    // the guard and the run resolve the operation the same way (act_N, its name, with or without "intent:")
    let k: string;
    try { k = resolveOp(replay, op); } catch (e: any) { return { ok: false, result: String(e?.message || e) }; }
    const o = replay.operations[k];
    if (o.effect !== "read" && !allowed(ctx)) { // write, or an effect nobody established: only with the caller's permission
      return { ok: false, result: "write operation: the caller did not allow writes on this site" };
    }
    const [user, pwd] = credentials(replay);
    const out = await runOp(replay, k, input || {}, user, pwd, stateDir(sdir));
    const text = maskEnvSecrets(JSON.stringify(out));
    return { ok: !!out.ok, result: text.length > 20000 ? { truncated: text.slice(0, 20000) } : JSON.parse(text) };
  },
});

// ---------------------------------------------------------------- the builder handoff (the gate decides, never the agent)
const storeOf = (ctx: Ctx) => new MappingStore(ctxValue(ctx, "store") || process.env.DADI_STORE || undefined, ctxValue(ctx, "registry"));
const brief = (h: any) => ({ actionId: h.identity.actionId, revision: h.identity.revision, businessAction: h.meaning.businessAction,
  status: h.assessment.status, reasons: h.assessment.reasons.map((r: any) => r.code), questions: h.assessment.gaps.map((g: any) => ({ gapId: g.gapId, question: g.question })) });

export const publishHandoff = createTool({
  id: "publish-handoff",
  description: "Publish every action of a mapped run folder into the versioned builder handoff. Each action goes through the completion gate " +
    "as a new immutable revision; the gate returns its status (complete only after an acceptance check passed in a test environment, so a fresh " +
    "run is partial or unverified) and the exact questions that stand between it and complete.",
  inputSchema: z.object({ runDir: z.string() }),
  outputSchema: z.object({ portalRef: z.string(), actions: z.array(z.any()) }),
  execute: async ({ runDir }, ctx) => {
    const store = storeOf(ctx);
    const r = publishRun(store, runDir);
    return { portalRef: r.portalRef, actions: r.actions.map((a) => a.result.status === "accepted"
      ? { ...brief(store.getMapping(r.portalRef, a.result.actionId, a.result.revision)), notes: a.notes }
      : { actionId: a.actionId, businessAction: a.name, rejected: a.result.errors }) };
  },
});

export const submitMapping = createTool({
  id: "submit-mapping",
  description: "Propose a mapping revision for one business action (dadi.mapping-handoff/1 content: meaning, binding, authority, outcome, " +
    "evidence refs and acceptance case). It is stored as submitted by the agent and assessed by the gate: any status or confidence you include is ignored.",
  inputSchema: z.object({ proposal: z.record(z.string(), z.any()) }),
  outputSchema: z.object({ result: z.any(), handoff: z.any().nullable() }),
  execute: async ({ proposal }, ctx) => {
    const store = storeOf(ctx);
    const result = store.submit(proposal as any, "agent");
    return { result, handoff: result.status === "accepted" ? brief(store.getMapping(result.portalRef, result.actionId, result.revision)) : null };
  },
});

export const getMapping = createTool({
  id: "get-mapping",
  description: "Read one exact revision of a mapped action with its current gate assessment (complete | partial | contradicted | unverified).",
  inputSchema: z.object({ portalRef: z.string(), actionId: z.string(), revision: z.number().int().min(1) }),
  outputSchema: z.object({ handoff: z.any() }),
  execute: async ({ portalRef, actionId, revision }, ctx) => ({ handoff: storeOf(ctx).getMapping(portalRef, actionId, revision) }),
});

export const askMapping = createTool({
  id: "ask-mapping",
  description: "Ask about one missing or disputed portal fact of a revision (gapId, kind, question, what is needed to close it). " +
    "The reply is resolved (a later revision has the evidence), mapping_confirmed (the evidence was already there) or unresolved (with the smallest observation needed).",
  inputSchema: z.object({ ask: z.record(z.string(), z.any()) }),
  outputSchema: z.object({ reply: z.any() }),
  execute: async ({ ask }, ctx) => ({ reply: storeOf(ctx).askMapping(ask as any) }),
});

/** Keyed by tool id: the names the model sees are the ones the instructions use. */
export const tools = { "explore-site": exploreSite, "map-capture": mapCaptureTool, "read-run-file": readRunFile, "verify-run": verifyRun,
  "run-operation": runOperation, "publish-handoff": publishHandoff, "submit-mapping": submitMapping, "get-mapping": getMapping, "ask-mapping": askMapping };
