// Handoff material for the draft-submit fixture: templates (from templates.json), evidence with documented provenance
// (README.md), and proposals for the actions. Tests change one piece at a time from these.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HttpTestEnvironment } from "../../../src/handoff/env.js";
import type { MappingStore } from "../../../src/handoff/store.js";
import type { AcceptanceCase, Assertion, Binding, Evidence, Fact, Proposal, Ref, RequestTemplate } from "../../../src/handoff/types.js";
import { FIXTURE_ID, FIXTURE_VERSION } from "./portal.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PORTAL = "draft-submit-portal";
export const TEMPLATES_FILE = join(HERE, "templates.json");
const PROVENANCE = "test/fixtures/draft-submit/README.md (fixture spec, maintained independently of any mapping)";

export function putTemplates(store: MappingStore, baseUrl: string) {
  const spec = JSON.parse(readFileSync(TEMPLATES_FILE, "utf8"));
  const put = (k: string): Ref => {
    const t = spec[k];
    const tpl: RequestTemplate = { schema: "dadi.request-template/1", portalRef: PORTAL, method: t.method, url: baseUrl + t.path, headers: t.headers,
      bodyKind: t.bodyKind, body: t.body, source: { artifact: "test/fixtures/draft-submit/templates.json", version: null, pointer: `/${k}` }, redacted: true };
    return store.putTemplate(tpl);
  };
  return { openForm: put("open_form"), submit: put("submit"), saveDraft: put("save_draft"), requestClose: put("request_close") };
}
export type Tpl = ReturnType<typeof putTemplates>;

export const evidence = (tenant: string, description: string, facts: Fact[], kind: Evidence["kind"] = "fixture_provenance"): Evidence => ({
  schema: "dadi.evidence/1", portalRef: PORTAL, tenant, kind, description, provenance: PROVENANCE, capturedAt: "2026-12-06T00:00:00Z", facts, redacted: true,
});
export const FACTS = {
  submitA: [{ kind: "response_status", value: 200 }, { kind: "response_echo", recordId: "A" },
    { kind: "receipt", recordId: "A", receiptType: "submission", stage: "completed" }, { kind: "record_state", recordId: "A", field: "status", value: "submitted" },
    { kind: "record_unchanged", recordId: "B" }] as Fact[],
  lookAlikeOnly: [{ kind: "response_status", value: 200 }, { kind: "response_echo", recordId: "A" }, { kind: "record_unchanged", recordId: "B" }] as Fact[],
  formOpened: [{ kind: "response_status", value: 200 }, { kind: "form_opened", recordId: "A", form: "edit" }] as Fact[],
  receiptB: [{ kind: "receipt", recordId: "B", receiptType: "submission", stage: "completed" }, { kind: "record_state", recordId: "B", field: "status", value: "submitted" }] as Fact[],
  closeAck: [{ kind: "response_status", value: 200 }, { kind: "message", text: "Your request was accepted and will be processed." },
    { kind: "receipt", recordId: "A", receiptType: "close_request", stage: "accepted" }] as Fact[],
};
export const ASSERT = {
  full: [{ kind: "response_status", equals: 200 }, { kind: "response_echo", input: "recordId" },
    { kind: "receipt_exists", input: "recordId", receiptType: "submission", stage: "completed" },
    { kind: "record_state", input: "recordId", field: "status", equals: "submitted" }, { kind: "record_unchanged", recordId: "B" }] as Assertion[],
  weak: [{ kind: "response_status", equals: 200 }, { kind: "response_echo", input: "recordId" }] as Assertion[], // "HTTP 200 and correct ID"
  lookAlikeOnly: [{ kind: "response_status", equals: 200 }, { kind: "response_echo", input: "recordId" }, { kind: "record_unchanged", recordId: "B" }] as Assertion[],
  closeAck: [{ kind: "response_status", equals: 200 }, { kind: "message_contains", text: "accepted" },
    { kind: "receipt_exists", input: "recordId", receiptType: "close_request", stage: "accepted" }] as Assertion[],
};

/** open the form (csrf from the page), then post it. `last` is the template of the posting step. */
export function binding(open: Ref, last: Ref, o: { recordId?: Binding["variables"][number]["source"]; tenant?: Binding["variables"][number]["source"] } = {}): Binding {
  const rid = o.recordId || { kind: "caller_input", input: "recordId" };
  const ten = o.tenant || { kind: "authenticated_context", key: "tenant" };
  return {
    steps: [{ index: 0, template: open, purpose: "open the record's edit form (fresh csrf)" }, { index: 1, template: last, purpose: "post the edit form" }],
    variables: [
      { name: "recordId", required: true, destination: "step[0].url.recordId", source: rid },
      { name: "tenant", required: true, destination: "step[0].header.x-tenant", source: ten },
      { name: "recordId", required: true, destination: "step[1].body.recordId", source: rid },
      { name: "tenant", required: true, destination: "step[1].header.x-tenant", source: ten },
      { name: "csrf", required: true, destination: "step[1].body.csrf", source: { kind: "previous_step", step: 0, extract: { from: "html_input", path: "csrf" } } },
    ],
  };
}

export function acceptanceCase(o: { assertions: Assertion[]; source: Ref[]; contrast?: { name: string; binding: Binding } | null; kind?: AcceptanceCase["observationSource"]["kind"];
  fixtureVersion?: string; id?: string }): AcceptanceCase {
  return {
    id: o.id || "ac_submit_A",
    initialState: { fixture: { id: FIXTURE_ID, version: o.fixtureVersion || FIXTURE_VERSION }, seed: "default", description: "records A and B of t1 and A of t2 in draft, no receipts" },
    actorAndTarget: { actor: { account: "clerk", role: "clerk", tenant: "t1" }, target: { recordType: "record", recordInput: "recordId", tenant: "t1" } },
    input: { recordId: "A" },
    expectedObservation: { assertions: o.assertions },
    observationSource: { kind: o.kind || "fixture_provenance", evidence: o.source, note: "expected before the candidate runs, from the fixture spec" },
    contrastCase: o.contrast === undefined || o.contrast === null ? null : { name: o.contrast.name, actionId: null, binding: o.contrast.binding,
      why: "same URL, same HTTP 200 page, same echo: a plausible mistake for submit" },
    resetOrIsolationMethod: { kind: "fixture_reset", detail: "POST /__fixture/reset seed=default before the candidate and before each contrast" },
  };
}

export function submitProposal(t: Tpl, o: { evidence: Ref[]; ac: AcceptanceCase | null; last?: Ref; bindingOverride?: Binding; lookAlikes?: Proposal["outcome"]["lookAlikes"];
  claim?: "completed" | "accepted"; proposedBy?: Proposal["proposedBy"]; actionId?: string | null }): Proposal {
  return {
    portalRef: PORTAL,
    actionId: o.actionId ?? null,
    meaning: { businessAction: "submit form", verb: "submit", intent: "send the record for processing (not just save it)",
      effect: { claim: o.claim || "completed", description: "the record is submitted: a submission receipt exists for it and its status is submitted" } },
    binding: o.bindingOverride || binding(t.openForm, o.last || t.submit),
    authority: { accountContext: "a clerk account acting in the record's company (tenant)", role: "clerk", tenantScope: "actor_tenant",
      dependencies: { browser: null, device: null, network: null } },
    outcome: { observable: "a submission receipt for the record and status=submitted on readback", targetRecord: { type: "record", keyInput: "recordId" },
      lookAlikes: o.lookAlikes ?? [{ name: "save draft", actionId: null, template: t.saveDraft, difference: "same URL, same page and echo, but no receipt and status stays draft" }],
      afterLostResponse: { verifiable: true, how: "read back the record: a submission receipt exists only if Submit went through" } },
    evidence: { refs: o.evidence, acceptanceCase: o.ac },
    proposedBy: o.proposedBy || { kind: "person", note: "fixture mapping" },
  };
}

export function saveDraftProposal(t: Tpl, ev: Ref[]): Proposal {
  return {
    portalRef: PORTAL, actionId: null,
    meaning: { businessAction: "save draft", verb: "update", intent: "keep the notes without submitting", effect: { claim: "completed", description: "the notes are stored" } },
    binding: binding(t.openForm, t.saveDraft),
    authority: { accountContext: "a clerk account of the record's company", role: "clerk", tenantScope: "actor_tenant", dependencies: { browser: null, device: null, network: null } },
    outcome: { observable: "notes stored, status stays draft", targetRecord: { type: "record", keyInput: "recordId" }, lookAlikes: [],
      afterLostResponse: { verifiable: false, how: "the notes may equal the previous ones" } },
    evidence: { refs: ev, acceptanceCase: null },
    proposedBy: { kind: "person", note: "fixture mapping" },
  };
}

export function closeProposal(t: Tpl, ev: Ref[], claim: "completed" | "accepted"): Proposal {
  return {
    portalRef: PORTAL, actionId: null,
    meaning: { businessAction: "request close", verb: "close_request", intent: "ask the back office to close the record",
      effect: { claim, description: claim === "completed" ? "the record is closed" : "the portal accepted the close request (processing happens later)" } },
    binding: binding(t.openForm, t.requestClose),
    authority: { accountContext: "a clerk account of the record's company", role: "clerk", tenantScope: "actor_tenant", dependencies: { browser: null, device: null, network: null } },
    outcome: { observable: claim === "completed" ? "record closed" : "an accepted close_request receipt", targetRecord: { type: "record", keyInput: "recordId" }, lookAlikes: [],
      afterLostResponse: { verifiable: true, how: "read back the record's receipts" } },
    evidence: { refs: ev, acceptanceCase: { ...acceptanceCase({ assertions: ASSERT.closeAck, source: ev, contrast: null, id: "ac_close_A" }) } },
    proposedBy: { kind: "person", note: "fixture mapping" },
  };
}

export function env(portal: { baseUrl: string; password: string; adminKey: string }, o: { fixtureVersion?: string; authorizedForWrites?: boolean; timeoutMs?: number; password?: string } = {}) {
  return new HttpTestEnvironment({ id: "draft-submit-local", baseUrl: portal.baseUrl, fixture: { id: FIXTURE_ID, version: o.fixtureVersion || FIXTURE_VERSION },
    adminKey: portal.adminKey, accounts: { clerk: { user: "clerk", password: o.password || portal.password } }, authorizedForWrites: o.authorizedForWrites ?? true,
    timeoutMs: o.timeoutMs ?? 3000 });
}
