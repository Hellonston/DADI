// The completion gate. Only this code can make a revision "complete": a model's confidence, a valid schema, an HTTP 200 or a
// reference that merely exists never does. Static part (no portal): references, bindings, grounding of every expected
// observation in independent evidence, effect level (acceptance vs completion), contrast cases for look-alikes.
// Executed part (test environment): run the candidate binding from a known state, observe through the independent
// readback, then run every look-alike from the same state and require it to FAIL the same check.
import { canonical, sha256, shortId } from "./hash.js";
import { InfraError, type AuthContext, type EnvResponse, type StateSnapshot, type TestEnvironment } from "./env.js";
import {
  CHECK_VERSION, VERIFICATION_SCHEMA, type AcceptanceCase, type Assertion, type Binding, type Decision, type Evidence, type Fact, type Gap,
  type MappingHandoff, type Observation, type Reason, type Ref, type RequestTemplate, type VerificationRecord,
} from "./types.js";

export type StoredRevision = Omit<MappingHandoff, "assessment">;
export interface StoreView {
  template(portalRef: string, ref: Ref): RequestTemplate | null;
  evidence(portalRef: string, ref: Ref): Evidence | null;
  /** Latest revisions of the OTHER actions of the portal (for look-alike detection). */
  otherActions(portalRef: string, actionId: string): StoredRevision[];
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;
const norm = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const LEVEL = { none: 0, read: 1, acceptance: 2, completion: 3 } as const; // for reporting the strongest; claims check the set
type Level = keyof typeof LEVEL;

// ---------------------------------------------------------------- what each assertion can establish
export function assertionLevel(a: Assertion): Level {
  switch (a.kind) {
    case "receipt_exists": return a.stage === "completed" ? "completion" : "acceptance";
    case "record_state": return "completion";
    case "message_contains": return "acceptance";
    case "response_contains": return "read";
    default: return "none"; // status, echo, unchanged guards, lacks: never establish the effect
  }
}
export const describe = (a: Assertion, input: Record<string, string> = {}) => {
  const v = (k: string) => input[k] ?? `{${k}}`;
  switch (a.kind) {
    case "response_status": return `HTTP ${a.equals}`;
    case "response_echo": return `the response names ${v(a.input)}`;
    case "message_contains": return `the portal says "${a.text}"`;
    case "response_contains": return `the response shows "${a.value}" of ${v(a.input)}`;
    case "response_lacks": return `the response does not show "${a.value}"`;
    case "receipt_exists": return `a new ${a.receiptType} receipt (${a.stage}) for ${v(a.input)}`;
    case "record_state": return `${v(a.input)}.${a.field} = "${a.equals}" on readback`;
    case "record_unchanged": return `${a.recordId} unchanged on readback`;
  }
};

/** Is the expected observation backed by a fact in the independent evidence, for the same target and tenant? */
export function grounds(a: Assertion, f: Fact, input: Record<string, string>): boolean {
  const target = (k: string) => input[k];
  switch (a.kind) {
    case "response_status": return f.kind === "response_status" && f.value === a.equals;
    case "response_echo": return f.kind === "response_echo" && f.recordId === target(a.input);
    case "message_contains": return f.kind === "message" && norm(f.text).includes(norm(a.text));
    case "response_contains": return f.kind === "response_contains" && f.recordId === target(a.input) && norm(f.value) === norm(a.value);
    case "response_lacks": return f.kind === "response_contains" && norm(f.value) === norm(a.value) && f.recordId !== undefined;
    case "receipt_exists": return f.kind === "receipt" && f.recordId === target(a.input) && f.stage === a.stage && norm(f.receiptType) === norm(a.receiptType);
    case "record_state": return f.kind === "record_state" && f.recordId === target(a.input) && f.field === a.field && norm(f.value) === norm(a.equals);
    case "record_unchanged": return f.kind === "record_unchanged" && f.recordId === a.recordId;
  }
}

function placeholders(t: RequestTemplate): { name: string; where: string }[] {
  const out: { name: string; where: string }[] = [];
  const scan = (s: string, where: string) => { for (const m of s.matchAll(PLACEHOLDER)) out.push({ name: m[1], where }); };
  scan(t.url, "url");
  for (const [k, v] of Object.entries(t.headers)) scan(v, `header.${k}`);
  for (const [k, v] of Object.entries(t.body)) scan(v, `body.${k}`);
  return out;
}

export type Contrast = { name: string; actionId: string | null; binding: Binding; templates: Ref[] };
export type StaticResult = {
  reasons: Reason[];
  gaps: Gap[];
  grounded: boolean[];
  level: Level;
  contrasts: Contrast[];
  blocking: boolean; // a fact is missing: the revision cannot be complete whatever the execution shows
  executable: boolean; // the candidate can be run
};

const gapId = (rev: StoredRevision, code: string, key: unknown) =>
  shortId("gap_", { p: rev.identity.portalRef, a: rev.identity.actionId, r: rev.identity.revision, code, key });

function mkGap(rev: StoredRevision, code: string, key: unknown, question: string, need: string, assertion: Assertion | null, refs: Ref[] = [],
  kind: Gap["kind"] = "missing_fact"): Gap {
  return { gapId: gapId(rev, code, key), kind, code, question, neededToClose: { description: need, assertion }, evidenceRefs: refs };
}

/** The observation that would close a completion/acceptance claim for the target. */
export function decisiveSuggestion(rev: StoredRevision): Assertion | null {
  const ac = rev.evidence.acceptanceCase;
  const keyInput = ac?.actorAndTarget.target.recordInput || rev.outcome.targetRecord.keyInput;
  if (rev.meaning.effect.claim === "completed") return { kind: "receipt_exists", input: keyInput, receiptType: rev.meaning.verb, stage: "completed" };
  if (rev.meaning.effect.claim === "accepted") return { kind: "receipt_exists", input: keyInput, receiptType: rev.meaning.verb, stage: "accepted" };
  return null;
}

// ---------------------------------------------------------------- static part
export function staticCheck(store: StoreView, rev: StoredRevision): StaticResult {
  const P = rev.identity.portalRef;
  const reasons: Reason[] = [], gaps: Gap[] = [];
  const ac = rev.evidence.acceptanceCase;
  const name = rev.meaning.businessAction;
  let executable = true;

  // 1. references resolve within the portal's scope
  const templates = rev.binding.steps.map((s) => ({ s, t: store.template(P, s.template) }));
  for (const { s, t } of templates) {
    if (!t) {
      reasons.push({ code: "template_not_found", detail: `step ${s.index}: template ${s.template.id} does not resolve in ${P}`, refs: [s.template] });
      executable = false;
    }
  }
  if (!rev.binding.steps.length) {
    reasons.push({ code: "binding_empty", detail: "no request steps" });
    gaps.push(mkGap(rev, "binding_empty", null, `Which portal request(s) perform "${name}"?`, "the ordered requests a worker's UI action sends", null));
    executable = false;
  }

  // 2. every placeholder bound, every required variable with a supported source
  const vars = new Map(rev.binding.variables.map((v) => [v.name, v]));
  rev.binding.steps.forEach((s, i) => {
    const t = templates[i].t;
    if (!t) return;
    for (const ph of placeholders(t)) {
      if (!vars.has(ph.name)) {
        reasons.push({ code: "binding_unbound", detail: `step ${s.index} ${ph.where}: {{${ph.name}}} has no variable` });
        gaps.push(mkGap(rev, "binding_unbound", [s.index, ph.name], `Where does {{${ph.name}}} in step ${s.index} come from: caller input, the logged-in session, an earlier response or a fixed value?`,
          `the source of ${ph.name}`, null));
        executable = false;
      }
    }
  });
  for (const v of rev.binding.variables) {
    const m = /^step\[(\d+)\]\./.exec(v.destination);
    const step = m ? Number(m[1]) : -1;
    let bad = "";
    if (!rev.binding.steps.some((s) => s.index === step)) bad = `destination ${v.destination} names no step`;
    else if (v.source.kind === "caller_input" && v.required && ac && !(v.source.input in ac.input)) bad = `caller input ${v.source.input} is not in the acceptance input`;
    else if (v.source.kind === "previous_step" && !(v.source.step < step)) bad = `previous_step ${v.source.step} is not before step ${step}`;
    else if (v.source.kind === "constant" && !v.source.rationale.trim()) bad = "constant without a rationale";
    else if (v.source.kind === "authenticated_context" && !["csrf", "tenant", "account"].includes(v.source.key)) bad = `unsupported context key ${(v.source as any).key}`;
    if (bad) {
      reasons.push({ code: "binding_unsupported", detail: `${v.name}: ${bad}` });
      gaps.push(mkGap(rev, "binding_unsupported", v.name, `How is ${v.name} supplied? ${bad}.`, `a supported source for ${v.name}`, null));
      if (v.required) executable = false;
    }
  }

  // 3. an executable, independent acceptance case
  if (!ac) {
    reasons.push({ code: "acceptance_case_missing", detail: "no acceptance case" });
    const sug = decisiveSuggestion(rev);
    gaps.push(mkGap(rev, "acceptance_case_missing", null, `What observable result shows that "${name}" happened for one target record, and what is the starting state?`,
      "an acceptance case: initial state, actor and target, input, expected observation from an independent source", sug));
    return { reasons, gaps, grounded: [], level: "none", contrasts: [], blocking: true, executable: false };
  }
  const input = ac.input;
  const tenant = ac.actorAndTarget.target.tenant;
  const srcEv: { ref: Ref; e: Evidence }[] = [];
  for (const r of ac.observationSource.evidence) {
    const e = store.evidence(P, r);
    if (!e) reasons.push({ code: "evidence_not_found", detail: `observation source ${r.id} does not resolve`, refs: [r] });
    else if (e.tenant !== null && e.tenant !== tenant) reasons.push({ code: "evidence_out_of_scope", detail: `observation source ${r.id} is outside the target's tenant`, refs: [r] });
    else srcEv.push({ ref: r, e });
  }
  if (!(ac.input[ac.actorAndTarget.target.recordInput])) {
    reasons.push({ code: "target_missing", detail: `the acceptance input has no ${ac.actorAndTarget.target.recordInput}` });
    executable = false;
  }

  // 4. every expected observation grounded in independent evidence for this target
  const grounded = ac.expectedObservation.assertions.map((a) => srcEv.some(({ e }) => e.facts.some((f) => grounds(a, f, input))));
  ac.expectedObservation.assertions.forEach((a, i) => {
    if (!grounded[i] && assertionLevel(a) !== "none") {
      reasons.push({ code: "evidence_insufficient", detail: `"${describe(a, input)}" is not supported by the observation source`, refs: ac.observationSource.evidence });
      gaps.push(mkGap(rev, "evidence_insufficient", a, `What independent observation shows ${describe(a, input)}? The cited evidence does not show it.`,
        `evidence (worker UI recording, receipt or readback) showing ${describe(a, input)}`, a, ac.observationSource.evidence));
    }
  });
  if (!ac.expectedObservation.assertions.length) reasons.push({ code: "expected_observation_empty", detail: "the acceptance case expects nothing" });

  // 5. what the grounded observations can establish vs what the meaning claims (acceptance is not completion; a value shown
  //    back is neither): a read needs a grounded read, accepted needs acceptance or completion, completed needs completion
  const levels = new Set<Level>(ac.expectedObservation.assertions.filter((_, i) => grounded[i]).map(assertionLevel));
  let level = "none" as Level;
  for (const l of levels) if (LEVEL[l] > LEVEL[level]) level = l;
  const claim = rev.meaning.effect.claim;
  const need: Level = claim === "completed" ? "completion" : claim === "accepted" ? "acceptance" : "read";
  const enough = claim === "read" ? levels.has("read") : claim === "accepted" ? levels.has("acceptance") || levels.has("completion") : levels.has("completion");
  if (!enough) {
    const sug = decisiveSuggestion(rev);
    reasons.push({ code: claim === "read" ? "read_not_distinguishing" : "effect_overstated",
      detail: `the meaning claims "${claim}" but the grounded observations establish ${levels.size ? [...levels].map((l) => `"${l}"`).join(", ") : "nothing"}`, expected: need, observed: level });
    gaps.push(mkGap(rev, "effect_overstated", claim,
      claim === "read" ? `Which value does "${name}" show for ${input[ac.actorAndTarget.target.recordInput]} that another record does not have?`
        : `What shows that "${name}" ${claim === "completed" ? "was carried out" : "was accepted"} for ${input[ac.actorAndTarget.target.recordInput]}, beyond an HTTP status, an echo or an acknowledgement?`,
      claim === "completed" ? "a completion observation: a completed receipt or a readback of the target's new state (or claim only acceptance)"
        : claim === "accepted" ? "an acknowledgement from the portal for the target" : "a value only the target record has", sug));
  }

  // 6. look-alikes: every plausible alternative needs an executable contrast run from the same state
  const contrasts: Contrast[] = [];
  if (ac.contrastCase) contrasts.push({ name: ac.contrastCase.name, actionId: ac.contrastCase.actionId, binding: ac.contrastCase.binding,
    templates: ac.contrastCase.binding.steps.map((s) => s.template) });
  const last = rev.binding.steps[rev.binding.steps.length - 1];
  const lastT = last ? store.template(P, last.template) : null;
  const sameEndpoint = (t: RequestTemplate | null) => !!t && !!lastT && t.method === lastT.method && t.url.split("?")[0] === lastT.url.split("?")[0];
  const swap = (tpl: Ref): Binding => ({ steps: rev.binding.steps.map((s) => (s === last ? { ...s, template: tpl } : s)), variables: rev.binding.variables });
  for (const la of rev.outcome.lookAlikes) {
    if (contrasts.some((c) => norm(c.name) === norm(la.name))) continue;
    if (la.template && store.template(P, la.template)) contrasts.push({ name: la.name, actionId: la.actionId, binding: swap(la.template), templates: [la.template] });
    else {
      reasons.push({ code: "contrast_case_missing", detail: `look-alike "${la.name}" has no executable contrast case` });
      gaps.push(mkGap(rev, "contrast_case_missing", la.name, `Which request does "${la.name}" send, so the check can show it does not do "${name}"?`,
        `the request template of "${la.name}"`, null));
    }
  }
  // universal: another action of the portal on the same endpoint is a look-alike even if nobody named it
  for (const other of store.otherActions(P, rev.identity.actionId)) {
    const ol = other.binding.steps[other.binding.steps.length - 1];
    const ot = ol ? store.template(P, ol.template) : null;
    if (!ol || !sameEndpoint(ot) || ol.template.version === last?.template.version) continue;
    if (contrasts.some((c) => c.actionId === other.identity.actionId || norm(c.name) === norm(other.meaning.businessAction))) continue;
    contrasts.push({ name: other.meaning.businessAction, actionId: other.identity.actionId, binding: swap(ol.template), templates: [ol.template] });
  }

  const blocking = reasons.length > 0;
  return { reasons, gaps, grounded, level, contrasts, blocking, executable };
}

// ---------------------------------------------------------------- execution
function valueOf(v: Binding["variables"][number], input: Record<string, string>, auth: AuthContext, responses: EnvResponse[]): string | null {
  const s = v.source;
  if (s.kind === "caller_input") return input[s.input] ?? null;
  if (s.kind === "constant") return s.value;
  if (s.kind === "authenticated_context") return s.key === "tenant" ? auth.tenant : s.key === "csrf" ? auth.csrf : auth.account;
  const r = responses[s.step];
  if (!r) return null;
  if (s.extract.from === "header") return r.headers[s.extract.path.toLowerCase()] ?? null;
  if (s.extract.from === "json") {
    try {
      let cur: any = JSON.parse(r.text);
      for (const k of s.extract.path.split(".").filter(Boolean)) cur = cur?.[k];
      return cur === undefined || cur === null ? null : String(cur);
    } catch { return null; }
  }
  if (s.extract.from === "html_input") {
    const re = new RegExp(`<input[^>]*name=["']${s.extract.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>`, "i");
    const tag = re.exec(r.text)?.[0];
    return tag ? (/value=["']([^"']*)["']/i.exec(tag)?.[1] ?? "") : null;
  }
  const m = new RegExp(s.extract.path).exec(r.text);
  return m ? (m[1] ?? m[0]) : null;
}

class BindingFailure extends Error {}

async function runBinding(store: StoreView, P: string, env: TestEnvironment, b: Binding, input: Record<string, string>, auth: AuthContext) {
  const responses: EnvResponse[] = [];
  for (const step of [...b.steps].sort((x, y) => x.index - y.index)) {
    const t = store.template(P, step.template);
    if (!t) throw new BindingFailure(`template ${step.template.id} does not resolve`);
    const vals: Record<string, string> = {};
    for (const v of b.variables.filter((x) => x.destination.startsWith(`step[${step.index}].`))) {
      const val = valueOf(v, input, auth, responses);
      if (val === null && v.required) throw new BindingFailure(`${v.name} could not be resolved for step ${step.index}`);
      if (val !== null) vals[v.name] = val;
    }
    const sub = (s: string, enc: boolean) => s.replace(PLACEHOLDER, (_, n) => (n in vals ? (enc ? encodeURIComponent(vals[n]) : vals[n]) : ""));
    const headers = Object.fromEntries(Object.entries(t.headers).map(([k, v]) => [k, sub(v, false)]).filter(([, v]) => v !== ""));
    const body = Object.fromEntries(Object.entries(t.body).map(([k, v]) => [k, sub(v, false)]));
    responses[step.index] = await env.send({ method: t.method, url: sub(t.url, true), headers, bodyKind: t.bodyKind, body }, auth);
  }
  return responses;
}

function evaluate(a: Assertion, input: Record<string, string>, last: EnvResponse | undefined, before: StateSnapshot, after: StateSnapshot, mask: (s: string) => string):
  { passed: boolean; expected: unknown; observed: unknown } {
  const text = last ? last.text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";
  const newReceipts = after.receipts.filter((r) => !before.receipts.some((b) => b.id === r.id));
  switch (a.kind) {
    case "response_status": return { passed: last?.status === a.equals, expected: a.equals, observed: last?.status ?? null };
    case "response_echo": return { passed: !!last && text.includes(input[a.input]), expected: input[a.input], observed: last ? mask(text).slice(0, 160) : null };
    case "message_contains": return { passed: norm(text).includes(norm(a.text)), expected: a.text, observed: mask(text).slice(0, 160) };
    case "response_contains": return { passed: norm(text).includes(norm(a.value)), expected: a.value, observed: mask(text).slice(0, 160) };
    case "response_lacks": return { passed: !norm(text).includes(norm(a.value)), expected: `not "${a.value}"`, observed: mask(text).slice(0, 160) };
    case "receipt_exists": {
      const target = input[a.input];
      const mine = newReceipts.filter((r) => r.recordId === target);
      const ok = mine.some((r) => r.stage === a.stage && norm(r.receiptType) === norm(a.receiptType));
      return { passed: ok, expected: { recordId: target, receiptType: a.receiptType, stage: a.stage },
        observed: { newReceiptsForTarget: mine.map((r) => ({ receiptType: r.receiptType, stage: r.stage })),
          newReceiptsForOtherRecordsOfThisTenant: newReceipts.filter((r) => r.recordId !== target).map((r) => r.recordId) } };
    }
    case "record_state": {
      const v = after.records[input[a.input]]?.[a.field];
      return { passed: v !== undefined && norm(v) === norm(a.equals), expected: a.equals, observed: v ?? null };
    }
    case "record_unchanged": {
      const b = before.records[a.recordId], c = after.records[a.recordId];
      const changed = Object.keys({ ...b, ...c }).filter((k) => (b || {})[k] !== (c || {})[k]);
      return { passed: !!b && !!c && !changed.length, expected: "unchanged", observed: changed.length ? { changedFields: changed } : "unchanged" };
    }
  }
}

async function runCase(store: StoreView, P: string, env: TestEnvironment, ac: AcceptanceCase, b: Binding, grounded: boolean[]):
  Promise<{ obs: Observation[]; changed: boolean }> {
  await env.reset(ac.initialState.seed);
  const auth = await env.login({ account: ac.actorAndTarget.actor.account, tenant: ac.actorAndTarget.actor.tenant });
  const tenant = ac.actorAndTarget.target.tenant;
  const before = await env.observe(tenant); // the readback is scoped to the target's tenant: nothing else is read
  const responses = await runBinding(store, P, env, b, ac.input, auth);
  const after = await env.observe(tenant);
  const secrets = env.secrets();
  const mask = (s: string) => secrets.reduce((acc, x) => acc.split(x).join("<secret>"), s);
  const last = responses.filter(Boolean).pop();
  const obs = ac.expectedObservation.assertions.map((a, i) => ({ assertion: a, grounded: grounded[i], ...evaluate(a, ac.input, last, before, after, mask) }));
  return { obs, changed: canonical({ r: before.records, c: before.receipts }) !== canonical({ r: after.records, c: after.receipts }) };
}

const SAFE_METHODS = ["GET", "HEAD"];
/** Why running this revision and its contrasts can change portal state (empty = nothing it sends is a write). Decided from
 *  the requests and the actions' own claims, never only from the claim of the revision under test. */
export function writeReasons(store: StoreView, rev: StoredRevision, contrasts: Contrast[]): string[] {
  const P = rev.identity.portalRef;
  const unsafe = (b: Binding) => b.steps.map((s) => store.template(P, s.template)).filter((t) => !t || !SAFE_METHODS.includes(t.method.toUpperCase()))
    .map((t) => (t ? `${t.method.toUpperCase()} ${t.url.split("?")[0]}` : "an unresolved request"));
  const others = new Map(store.otherActions(P, rev.identity.actionId).map((o) => [o.identity.actionId, o]));
  const out: string[] = [];
  if (rev.meaning.effect.claim !== "read") out.push(`the meaning claims "${rev.meaning.effect.claim}"`);
  for (const u of unsafe(rev.binding)) out.push(`the candidate sends ${u}`);
  for (const c of contrasts) {
    for (const u of unsafe(c.binding)) out.push(`look-alike "${c.name}" sends ${u}`);
    const o = c.actionId ? others.get(c.actionId) : undefined;
    if (o && o.meaning.effect.claim !== "read") out.push(`look-alike "${c.name}" is mapped as "${o.meaning.effect.claim}"`);
  }
  return [...new Set(out)];
}

export type VerifyContext = { now?: () => string; currentFixtureVersion?: string | null };

export function boundTo(store: StoreView, rev: StoredRevision, contrasts: Contrast[]) {
  const ac = rev.evidence.acceptanceCase;
  const evidenceVersions: Record<string, string> = {};
  for (const r of [...rev.evidence.refs, ...(ac?.observationSource.evidence || [])]) evidenceVersions[r.id] = r.version;
  const templateVersions: Record<string, string> = {};
  for (const r of [...rev.binding.steps.map((s) => s.template), ...contrasts.flatMap((c) => c.templates)]) templateVersions[r.id] = r.version;
  return { contentHash: rev.identity.contentHash, evidenceVersions, templateVersions, acceptanceCaseVersion: ac ? sha256(ac) : null,
    fixture: ac ? ac.initialState.fixture : null, checkVersion: CHECK_VERSION };
}

/** Run the acceptance case of one revision in a test environment and decide. Never throws on infrastructure faults. */
export async function verifyRevision(store: StoreView, rev: StoredRevision, env: TestEnvironment | null, ctx: VerifyContext = {}): Promise<VerificationRecord> {
  const now = ctx.now || (() => new Date().toISOString());
  const startedAt = now();
  const st = staticCheck(store, rev);
  const ac = rev.evidence.acceptanceCase;
  const P = rev.identity.portalRef;
  const base = {
    schema: VERIFICATION_SCHEMA, portalRef: P, actionId: rev.identity.actionId, revision: rev.identity.revision, boundTo: boundTo(store, rev, st.contrasts),
    environment: env ? { id: env.id, fixtureVersion: env.fixture.version, authorizedForWrites: env.authorizedForWrites } : null, startedAt,
  } as const;
  const finish = (r: Omit<VerificationRecord, keyof typeof base | "schema" | "id" | "finishedAt">): VerificationRecord => {
    const rec = { ...base, ...r, finishedAt: now() } as Omit<VerificationRecord, "id">;
    return { id: shortId("ver_", rec), ...rec } as VerificationRecord;
  };
  const incomplete = (kind: string, detail: string, candidate: Observation[] = []) => finish({
    status: "verification_incomplete", decision: null, reasons: [{ code: "verification_incomplete", detail: `${kind}: ${detail}` }],
    candidate: { executed: false, observations: candidate }, contrast: [], gaps: [], routedTo: "test-owner", infraFault: { kind, detail },
  });

  if (!ac || !st.executable) {
    return finish({ status: "decided", decision: "partial", reasons: st.reasons, candidate: { executed: false, observations: [] }, contrast: [],
      gaps: st.gaps, routedTo: null, infraFault: null });
  }
  if (!env) return incomplete("error", "no test environment was given");
  if (env.fixture.id !== ac.initialState.fixture.id || env.fixture.version !== ac.initialState.fixture.version) {
    return incomplete("fixture_mismatch", `the environment runs ${env.fixture.id}@${env.fixture.version.slice(0, 19)}, the case needs ${ac.initialState.fixture.id}@${ac.initialState.fixture.version.slice(0, 19)}`);
  }
  // nothing is sent before this: a write (by method, or by the action's own mapping) runs only where writes are authorized
  const writes = writeReasons(store, rev, st.contrasts);
  if (writes.length && !env.authorizedForWrites) return incomplete("not_authorized", `state-changing checks need an environment authorized for writes: ${writes.join("; ")}`);

  let cand: Observation[];
  let candChanged = false;
  const contrastOut: VerificationRecord["contrast"] = [];
  try {
    ({ obs: cand, changed: candChanged } = await runCase(store, P, env, ac, rev.binding, st.grounded));
    // a look-alike is told apart only by an observation that establishes the effect, is grounded in the independent
    // evidence and that the candidate itself produced: an impossible or ungrounded assertion fails on both and proves nothing
    const decisive = cand.map((o) => o.passed && o.grounded && assertionLevel(o.assertion) !== "none");
    for (const c of st.contrasts) {
      const { obs } = await runCase(store, P, env, ac, c.binding, st.grounded);
      contrastOut.push({ name: c.name, actionId: c.actionId, executed: true, passedSameCheck: !obs.some((o, i) => !o.passed && decisive[i]), observations: obs });
    }
  } catch (ex: any) {
    if (ex instanceof InfraError) return incomplete(ex.kind, ex.message);
    if (ex instanceof BindingFailure) {
      const reasons = [...st.reasons, { code: "binding_failed", detail: ex.message }];
      const gaps = [...st.gaps, mkGap(rev, "binding_failed", ex.message, `The binding could not run: ${ex.message}. Which earlier response or context provides it?`,
        "a source that resolves at run time", null, [], "disputed_fact")];
      return finish({ status: "decided", decision: "partial", reasons, candidate: { executed: false, observations: [] }, contrast: contrastOut, gaps, routedTo: null, infraFault: null });
    }
    return incomplete("error", String(ex?.message || ex).slice(0, 200));
  }

  const reasons: Reason[] = [...st.reasons];
  const gaps: Gap[] = [...st.gaps];
  const evRefs = ac.observationSource.evidence;
  const failedGrounded = cand.filter((o) => o.grounded && !o.passed);
  const failedUngrounded = cand.filter((o) => !o.grounded && !o.passed);
  const readWrote = rev.meaning.effect.claim === "read" && candChanged;
  let decision: Decision;
  if (failedGrounded.length || readWrote) {
    decision = "contradicted";
    if (readWrote) {
      reasons.unshift({ code: "read_changed_state", detail: `the meaning claims "read" but the readback of tenant ${ac.actorAndTarget.target.tenant} changed after the candidate ran`,
        expected: "unchanged readback", observed: "changed", refs: rev.binding.steps.map((s) => s.template) });
    }
    for (const o of failedGrounded) {
      reasons.unshift({ code: "observation_conflicts", detail: `expected ${describe(o.assertion, ac.input)}; the portal did otherwise`,
        expected: o.expected, observed: o.observed, refs: [...rev.binding.steps.map((s) => s.template), ...evRefs] });
    }
  } else {
    // every expected observation must hold for the candidate, grounded or not: an assertion it fails blocks "complete"
    for (const o of failedUngrounded) {
      reasons.push({ code: "observation_not_met", detail: `the acceptance case expects ${describe(o.assertion, ac.input)}; the candidate did otherwise`,
        expected: o.expected, observed: o.observed });
      gaps.push(mkGap(rev, "observation_not_met", o.assertion, `The acceptance case expects ${describe(o.assertion, ac.input)}, but running "${rev.meaning.businessAction}" did otherwise. Is the expectation or the mapping wrong?`,
        "a corrected expected observation, or evidence that the portal produces it", o.assertion, evRefs, "disputed_fact"));
    }
    const fooled = contrastOut.filter((c) => c.passedSameCheck);
    for (const c of fooled) {
      reasons.push({ code: "contrast_case_passes", detail: `"${c.name}" passes the same check, so the check cannot tell it from "${rev.meaning.businessAction}"`,
        observed: c.observations.map((o) => describe(o.assertion, ac.input)) });
      const sug = decisiveSuggestion(rev);
      gaps.push(mkGap(rev, "not_decisive", c.name,
        `From the same starting state, "${rev.meaning.businessAction}" and "${c.name}" both produce: ${cand.map((o) => describe(o.assertion, ac.input)).join("; ")}. ` +
        `Which observation does "${rev.meaning.businessAction}" produce for ${ac.input[ac.actorAndTarget.target.recordInput]} that "${c.name}" does not?`,
        `an observation that "${c.name}" does not produce, e.g. ${sug ? describe(sug, ac.input) : "a readback of the target"}`, sug, evRefs));
    }
    decision = fooled.length || failedUngrounded.length || st.reasons.length ? "partial" : "complete";
  }
  if (decision === "contradicted") gaps.length = 0; // a contradiction is reported as expected vs observed, not as a question
  return finish({ status: "decided", decision, reasons, candidate: { executed: true, observations: cand }, contrast: contrastOut, gaps, routedTo: null, infraFault: null });
}
