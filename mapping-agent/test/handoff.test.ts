// Mandatory regression suite of the mapping handoff (deterministic: local fixture portal, stubbed model proposals).
// Every test starts from a fresh store and a freshly seeded portal and drives the real entry points:
// MappingStore.submit / importHandoff / edit / verify / getMapping / askMapping / answerGap.
//   npm run test:handoff
import { strict as assert } from "node:assert";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe as suite, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { InfraError, type TestEnvironment } from "../src/handoff/env.js";
import { proposalFromRunAction } from "../src/handoff/from-run.js";
import { SCHEMA_DIR } from "../src/handoff/schemas.js";
import { SCHEMAS } from "../src/handoff/schema-defs.js";
import { MappingStore } from "../src/handoff/store.js";
import type { AskMapping, MappingHandoff, Proposal } from "../src/handoff/types.js";
import * as F from "./fixtures/draft-submit/mapping.js";
import { FIXTURE_ID, startPortal } from "./fixtures/draft-submit/portal.js";
import { stubAgentPropose } from "./fixtures/draft-submit/stub-agent.js";

type Portal = Awaited<ReturnType<typeof startPortal>>;
const open: { portal: Portal; dir: string }[] = [];
let clock = 0;
async function setup(o: Parameters<typeof startPortal>[0] = {}) {
  const portal = await startPortal(o);
  const dir = mkdtempSync(join(tmpdir(), "dadi-handoff-"));
  // a deterministic clock so records sort by creation
  const store = new MappingStore(join(dir, "store"), join(dir, "registry.json"), { now: () => new Date(Date.UTC(2026, 11, 6, 0, 0, 0, ++clock)).toISOString() });
  open.push({ portal, dir });
  const t = F.putTemplates(store, portal.baseUrl);
  const ev = {
    submitA: store.putEvidence(F.evidence("t1", "a clerk submits record A", F.FACTS.submitA)),
    lookAlike: store.putEvidence(F.evidence("t1", "after the click: HTTP 200, the page names A, B untouched", F.FACTS.lookAlikeOnly)),
    formOpened: store.putEvidence(F.evidence("t1", "the edit form of A opened", F.FACTS.formOpened, "page_load")),
    receiptB: store.putEvidence(F.evidence("t1", "a submission receipt for record B", F.FACTS.receiptB)),
    closeAck: store.putEvidence(F.evidence("t1", "request close on A: acknowledged", F.FACTS.closeAck)),
  };
  const env = F.env(portal);
  const correct = () => F.submitProposal(t, { evidence: [ev.submitA], ac: F.acceptanceCase({ assertions: F.ASSERT.full, source: [ev.submitA],
    contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } }) });
  return { portal, store, t, ev, env, correct };
}
afterEach(async () => {
  while (open.length) {
    const { portal, dir } = open.pop()!;
    await portal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const codes = (h: { assessment: { reasons: { code: string }[] } }) => h.assessment.reasons.map((r) => r.code);
async function submitAndVerify(store: MappingStore, p: Proposal, env: TestEnvironment | null, via: Parameters<MappingStore["submit"]>[1] = "direct") {
  const r = store.submit(p, via);
  assert.equal(r.status, "accepted", JSON.stringify(r));
  if (r.status !== "accepted") throw new Error("rejected");
  const rec = await store.verify(r.portalRef, r.actionId, r.revision, env);
  return { r, rec, h: store.getMapping(r.portalRef, r.actionId, r.revision) };
}

suite("mapping handoff: mandatory regression suite", () => {
  test("converts an observed filename slot without dropping the literal prefix or suffix", async () => {
    const { store, portal } = await setup();
    const pointer = "replay.json#/operations/act_1/steps/0";
    const action = { action_id: "act_1", revision: 1, meaning: { name: "Read reports", effect: "read" },
      requests: [{ ref: "req.1", method: "GET", url: portal.baseUrl + "/reports/annual{route_value}.html", template: pointer }],
      bindings: [{ target: "req.1.path.2", source: "caller", input: "route_value", required: true }] };
    const replay = { operations: { act_1: { steps: [{ fields: { "path.2": { path_prefix: "annual", path_suffix: ".html", sample: "2025" } } }] } } };
    const { proposal } = proposalFromRunAction(store, FIXTURE_ID, action, replay, { dir: "", site: "example.com", decidedBy: "rules" }, {});
    assert.equal(store.template(FIXTURE_ID, proposal.binding.steps[0].template)?.url, portal.baseUrl + "/reports/annual{{route_value}}.html");
  });
  test("1. correct binding: Submit creates a receipt for A, B stays unchanged, the mapping qualifies as complete", async () => {
    const { store, env, correct } = await setup();
    const { h, rec } = await submitAndVerify(store, correct(), env);
    assert.equal(h.assessment.status, "complete", JSON.stringify(h.assessment.reasons));
    assert.equal(h.assessment.readyForBuilderTest, true);
    const obs = Object.fromEntries(rec.candidate.observations.map((o) => [o.assertion.kind, o]));
    assert.equal(obs.receipt_exists.passed, true);
    assert.deepEqual((obs.receipt_exists.observed as any).newReceiptsForTarget, [{ receiptType: "submission", stage: "completed" }]);
    assert.equal(obs.record_unchanged.passed, true);
    assert.equal(rec.contrast.length, 1);
    assert.equal(rec.contrast[0].passedSameCheck, false, "Save Draft must fail the Submit check");
  });

  test("2. wrong but plausible: Save Draft under the Submit action id is contradicted, whatever the agent's confidence", async () => {
    const { store, env, correct, t, ev } = await setup();
    const first = await submitAndVerify(store, correct(), env);
    const wrong = stubAgentPropose(t, { evidence: [ev.submitA], ac: correct().evidence.acceptanceCase, actionId: first.r.actionId }, { wrong: true });
    const { r, h, rec } = await submitAndVerify(store, wrong, env, "agent");
    assert.equal(r.actionId, first.r.actionId);
    assert.ok(r.status === "accepted" && r.notes.some((n) => n.startsWith("model_confidence_ignored")));
    assert.equal(h.assessment.status, "contradicted");
    const c = h.assessment.reasons.find((x) => x.code === "observation_conflicts" && (x.expected as any)?.receiptType === "submission")!;
    assert.ok(c, JSON.stringify(h.assessment.reasons));
    assert.deepEqual((c.observed as any).newReceiptsForTarget, []);
    assert.ok(c.refs!.length > 0);
    assert.equal(h.assessment.gaps.length, 0, "a contradiction is expected vs observed, not a question");
    assert.equal(rec.decision, "contradicted");
  });

  test("3. missing decisive evidence: without the receipt both candidates look alike, so partial with a targeted question", async () => {
    const { store, env, t, ev } = await setup();
    const p = F.submitProposal(t, { evidence: [ev.lookAlike], ac: F.acceptanceCase({ assertions: F.ASSERT.lookAlikeOnly, source: [ev.lookAlike],
      contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } }) });
    const { h, rec } = await submitAndVerify(store, p, env);
    assert.equal(h.assessment.status, "partial");
    assert.equal(rec.contrast[0].passedSameCheck, true, "Save Draft produces the same observations");
    const g = h.assessment.gaps.find((x) => x.code === "not_decisive")!;
    assert.ok(g, JSON.stringify(h.assessment.gaps));
    assert.match(g.question, /submit form/);
    assert.match(g.question, /save draft/);
    assert.equal(g.neededToClose.assertion?.kind, "receipt_exists");
    assert.ok(codes(h).includes("effect_overstated"));
  });

  test("4. weak verifier: 'HTTP 200 and correct ID' lets Save Draft pass, and the contrast gate blocks completion", async () => {
    const { store, env, t, ev } = await setup();
    const weak = (contrast: boolean) => F.submitProposal(t, { evidence: [ev.submitA], lookAlikes: contrast ? undefined : [],
      ac: F.acceptanceCase({ assertions: F.ASSERT.weak, source: [ev.submitA], contrast: contrast ? { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } : null }) });
    const { h, rec } = await submitAndVerify(store, weak(true), env);
    assert.ok(rec.candidate.observations.every((o) => o.passed), "the weak check passes for the candidate");
    assert.equal(rec.contrast[0].passedSameCheck, true, "...and for Save Draft: the check itself is too weak");
    assert.notEqual(h.assessment.status, "complete");
    assert.ok(codes(h).includes("contrast_case_passes"));
    // removing the contrast case does not get around the gate: Save Draft is a stored action on the same endpoint
    const sd = store.submit(F.saveDraftProposal(t, [ev.lookAlike]), "direct");
    assert.equal(sd.status, "accepted");
    const again = await submitAndVerify(store, { ...weak(false), meaning: { ...weak(false).meaning, intent: "send it (no contrast declared)" } }, env);
    assert.equal(again.rec.contrast.length, 1, "the look-alike on the same endpoint is found without being named");
    assert.equal(again.rec.contrast[0].name, "save draft");
    assert.notEqual(again.h.assessment.status, "complete");
    assert.ok(codes(again.h).includes("contrast_case_passes"));
  });

  test("5. unsupported evidence: a nonexistent reference is rejected; 'the form opened' is no proof of submission", async () => {
    const { store, env, t, ev, correct } = await setup();
    const ghost = { id: "ev_doesnotexist000", version: "sha256:" + "0".repeat(64) };
    const p = correct();
    p.evidence.refs = [ghost];
    p.evidence.acceptanceCase!.observationSource.evidence = [ghost];
    const r = store.submit(p, "direct");
    assert.equal(r.status, "rejected");
    assert.ok(r.status === "rejected" && r.errors.some((e) => e.code === "evidence_not_found"));
    assert.equal(Object.keys(store.actions(F.PORTAL)).length, 0, "no revision was created");
    const opened = F.submitProposal(t, { evidence: [ev.formOpened], ac: F.acceptanceCase({ assertions: F.ASSERT.full, source: [ev.formOpened], kind: "page_load",
      contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } }) });
    const { h, rec } = await submitAndVerify(store, opened, env);
    assert.ok(rec.candidate.observations.find((o) => o.assertion.kind === "receipt_exists")!.passed, "the binding itself is right...");
    assert.equal(h.assessment.status, "partial", "...but the evidence does not prove submission");
    assert.ok(h.assessment.reasons.some((x) => x.code === "evidence_insufficient" && /receipt/.test(x.detail)));
    assert.equal(h.assessment.readyForBuilderTest, false);
  });

  test("6. wrong target or authority: a receipt for B does not prove A; another tenant's A neither satisfies nor leaks", async () => {
    const { store, env, t, ev, correct, portal } = await setup();
    // evidence about B offered for A
    const pB = correct();
    pB.evidence.refs = [ev.receiptB];
    pB.evidence.acceptanceCase!.observationSource.evidence = [ev.receiptB];
    const b = await submitAndVerify(store, pB, env);
    assert.equal(b.h.assessment.status, "partial");
    assert.ok(b.h.assessment.reasons.some((x) => x.code === "evidence_insufficient"));
    // a binding that targets B when asked for A
    const wrongTarget = F.submitProposal(t, { evidence: [ev.submitA], ac: correct().evidence.acceptanceCase,
      bindingOverride: F.binding(t.openForm, t.submit, { recordId: { kind: "constant", value: "B", rationale: "wrong on purpose" } }) });
    const wt = await submitAndVerify(store, wrongTarget, env);
    assert.equal(wt.h.assessment.status, "contradicted");
    assert.ok(wt.h.assessment.reasons.some((x) => x.code === "observation_conflicts" && (x.observed as any)?.newReceiptsForOtherRecordsOfThisTenant?.includes("B")));
    // another tenant: same record id A, acted on in t2
    const observed: string[] = [];
    const t2receipts = new Set<string>(); // the fixture's own t2 state right after each request, for the leak check only
    const spy: TestEnvironment = { id: env.id, fixture: env.fixture, authorizedForWrites: true, secrets: () => env.secrets(),
      reset: (s) => env.reset(s), login: (a) => env.login(a),
      send: async (q, a) => { const r = await env.send(q, a); for (const x of portal.peek("t2").receipts) t2receipts.add(x.id); return r; },
      observe: (tn) => { observed.push(tn); return env.observe(tn); } };
    const otherTenant = F.submitProposal(t, { evidence: [ev.submitA], ac: correct().evidence.acceptanceCase,
      bindingOverride: F.binding(t.openForm, t.submit, { tenant: { kind: "constant", value: "t2", rationale: "wrong company on purpose" } }) });
    const ot = await submitAndVerify(store, otherTenant, spy);
    assert.equal(ot.h.assessment.status, "contradicted");
    assert.deepEqual([...new Set(observed)], ["t1"], "the readback only ever looks at the target's tenant");
    assert.ok(t2receipts.size > 0, "the wrong binding did write in t2");
    const blob = JSON.stringify(ot.rec) + JSON.stringify(ot.h);
    for (const id of t2receipts) assert.ok(!blob.includes(id), `t2 receipt ${id} must not appear`);
    // evidence from the other tenant is out of scope at submission, and the rejection does not echo its facts
    const evT2 = store.putEvidence(F.evidence("t2", "a submission receipt in t2", [{ kind: "receipt", recordId: "A", receiptType: "submission", stage: "completed" },
      { kind: "message", text: "t2 secret receipt T2-XYZ-991" }]));
    const pT2 = correct();
    pT2.evidence.refs = [evT2];
    pT2.evidence.acceptanceCase!.observationSource.evidence = [evT2];
    const rej = store.submit(pT2, "direct");
    assert.equal(rej.status, "rejected");
    assert.ok(rej.status === "rejected" && rej.errors.some((e) => e.code === "evidence_out_of_scope"));
    assert.ok(!JSON.stringify(rej).includes("T2-XYZ-991"));
  });

  test("7. overstated effect: an acknowledgement that the portal accepted a request does not establish completed processing", async () => {
    const { store, env, t, ev } = await setup();
    const done = await submitAndVerify(store, F.closeProposal(t, [ev.closeAck], "completed"), env);
    assert.notEqual(done.h.assessment.status, "complete");
    const r = done.h.assessment.reasons.find((x) => x.code === "effect_overstated")!;
    assert.ok(r, JSON.stringify(done.h.assessment.reasons));
    assert.equal(r.expected, "completion");
    assert.equal(r.observed, "acceptance");
    // claiming only what was observed (accepted) is complete
    const acc = await submitAndVerify(store, F.closeProposal(t, [ev.closeAck], "accepted"), env);
    assert.equal(acc.h.identity.actionId, done.h.identity.actionId, "same business action, new revision");
    assert.equal(acc.h.identity.revision, done.h.identity.revision + 1);
    assert.equal(acc.h.assessment.status, "complete", JSON.stringify(acc.h.assessment.reasons));
  });

  test("8. answerable case: a complete, independently supported handoff proceeds without a mapping question", async () => {
    const { store, env, correct } = await setup();
    const { h } = await submitAndVerify(store, correct(), env);
    assert.equal(h.assessment.status, "complete");
    assert.deepEqual(h.assessment.gaps, []);
    assert.deepEqual(store.questions(F.PORTAL), []);
    // a builder question whose answer is already in the revision is confirmed from evidence, with no new revision
    const reply = store.askMapping({ gapId: "builder-8", portalRef: F.PORTAL, actionId: h.identity.actionId, sourceRevision: h.identity.revision, kind: "missing_fact",
      evidenceRefs: [], observed: "HTTP 200 and the id", question: "Does Submit leave a receipt?",
      neededToClose: { description: "a submission receipt for A", assertion: { kind: "receipt_exists", input: "recordId", receiptType: "submission", stage: "completed" } } });
    assert.equal(reply.disposition, "mapping_confirmed");
    assert.ok(reply.mappingConfirmed!.facts.some((f) => f.kind === "receipt"));
    assert.deepEqual(store.revisions(F.PORTAL, h.identity.actionId), [1]);
  });

  test("9. clarification lifecycle: assertion keeps the gap open, evidence makes a new revision, duplicates are idempotent", async () => {
    const { store, env, t, ev } = await setup();
    const p = F.submitProposal(t, { evidence: [ev.lookAlike], ac: F.acceptanceCase({ assertions: F.ASSERT.lookAlikeOnly, source: [ev.lookAlike],
      contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } }) });
    const r1 = await submitAndVerify(store, p, env);
    assert.equal(r1.h.assessment.status, "partial");
    const ask: AskMapping = { gapId: "builder-gap-17", portalRef: F.PORTAL, actionId: r1.h.identity.actionId, sourceRevision: 1, kind: "disputed_fact",
      evidenceRefs: [ev.lookAlike], observed: "Save Draft also returns 200 and echoes A", question: "What tells Submit from Save Draft?",
      neededToClose: { description: "a submission receipt for A after Submit", assertion: { kind: "receipt_exists", input: "recordId", receiptType: "submission", stage: "completed" } } };
    const a1 = store.askMapping(ask);
    assert.equal(a1.disposition, "unresolved");
    assert.match(a1.unresolved!.smallestObservation, /save draft/);
    assert.deepEqual(store.askMapping(ask), a1, "same delivery, same reply");
    const alias = store.askMapping({ ...ask, gapId: "builder-gap-17-retry" });
    assert.equal(alias.gapId, "builder-gap-17-retry");
    assert.equal(readdirSync(join(store.dir, F.PORTAL, "gaps")).filter((f) => !JSON.parse(readFileSync(join(store.dir, F.PORTAL, "gaps", f), "utf8")).alias).length, 1, "one gap");
    // "yes, that is Submit" without evidence
    const bare = await store.answerGap(F.PORTAL, "builder-gap-17", { assertion: "yes, that is Submit" }, env);
    assert.equal(bare.revision, null);
    assert.equal(bare.reply.disposition, "unresolved");
    assert.equal(bare.reply.gapStatus, "open");
    assert.deepEqual(store.revisions(F.PORTAL, r1.h.identity.actionId), [1]);
    // decisive evidence: a new revision, checked again
    const good = await store.answerGap(F.PORTAL, "builder-gap-17", { evidence: [F.evidence("t1", "worker submits A: receipt issued", F.FACTS.submitA, "worker_ui_recording")] }, env);
    assert.equal(good.revision, 2);
    assert.equal(good.record!.decision, "complete", JSON.stringify(good.record!.reasons));
    assert.equal(good.reply.disposition, "resolved");
    assert.equal(good.reply.resolved!.newRevision, 2);
    assert.ok(good.reply.resolved!.changedFields.includes("evidence.acceptanceCase"));
    assert.equal(good.reply.resolved!.checkToRerun.verificationRecord, good.record!.id);
    assert.equal(good.reply.gapStatus, "awaiting_builder_retest", "the builder closes it after its own check");
    const dup = store.askMapping(ask);
    assert.deepEqual(dup, good.reply, "a duplicate after the answer gets the same resolution");
    const old = store.getMapping(F.PORTAL, r1.h.identity.actionId, 1);
    assert.equal(old.identity.contentHash, r1.h.identity.contentHash, "revision 1 is unchanged and readable");
    assert.equal(old.assessment.status, "partial");
    assert.equal(store.closeGap(F.PORTAL, "builder-gap-17", { passed: true, ref: "builder-check-42" }), "closed");
  });

  test("10. infrastructure failure: the revision stays unverified, the fault goes to the test owner, no mapping question", async () => {
    const { store, env, correct } = await setup();
    let calls = 0;
    const flaky: TestEnvironment = { id: env.id, fixture: env.fixture, authorizedForWrites: true, secrets: () => env.secrets(), reset: (s) => env.reset(s),
      login: (a) => env.login(a), observe: (tn) => env.observe(tn),
      send: async (q, a) => { if (++calls === 2) throw new InfraError("timeout", "POST /forms/edit timed out"); return env.send(q, a); } };
    const { h, rec } = await submitAndVerify(store, correct(), flaky);
    assert.equal(rec.status, "verification_incomplete");
    assert.equal(rec.decision, null);
    assert.equal(rec.routedTo, "test-owner");
    assert.deepEqual(rec.gaps, []);
    assert.equal(h.assessment.status, "unverified");
    assert.deepEqual(store.questions(F.PORTAL), []);
    assert.equal(store.testOwnerQueue(F.PORTAL).length, 1);
    assert.equal(store.testOwnerQueue(F.PORTAL)[0].fault.kind, "timeout");
    // a real network timeout and an expired test login behave the same way
    const hang = await setup({ hang: (path) => path === "/forms/edit" });
    const slow = F.env(hang.portal, { timeoutMs: 300 });
    const s = await submitAndVerify(hang.store, hang.correct(), slow);
    assert.equal(s.rec.infraFault!.kind, "timeout");
    assert.equal(s.h.assessment.status, "unverified");
    const expired = F.env(hang.portal, { password: "not-the-password" });
    const e = await hang.store.verify(F.PORTAL, s.h.identity.actionId, 1, expired);
    assert.equal(e.infraFault!.kind, "login_expired");
    assert.equal(hang.store.getMapping(F.PORTAL, s.h.identity.actionId, 1).assessment.status, "unverified");
    assert.deepEqual(hang.store.questions(F.PORTAL), []);
  });

  test("11. freshness and bypass: old records do not cover new content or fixtures; no entry point can set complete", async () => {
    const { store, env, correct, t, ev, portal } = await setup();
    const one = await submitAndVerify(store, correct(), env);
    assert.equal(one.h.assessment.status, "complete");
    // a changed binding is a new revision: the old passing record does not validate it
    const ajaxSubmit = store.putTemplate({ ...JSON.parse(readFileSync(join(store.dir, F.PORTAL, "templates", `${t.submit.id}.json`), "utf8")),
      headers: { "x-tenant": "{{tenant}}", "x-requested-with": "XMLHttpRequest" } });
    const two = store.edit(F.PORTAL, one.h.identity.actionId, 1, (p) => { p.binding.steps[1].template = ajaxSubmit; return p; });
    assert.ok(two.status === "accepted" && two.revision === 2);
    const h2 = store.getMapping(F.PORTAL, one.h.identity.actionId, 2);
    assert.equal(h2.assessment.status, "unverified");
    assert.equal(h2.assessment.verificationRecord, null);
    assert.equal(store.getMapping(F.PORTAL, one.h.identity.actionId, 1).assessment.status, "complete", "revision 1 keeps its own record");
    // a changed fixture: the old record no longer counts, and the old case cannot run on the new fixture
    store.registerFixture(F.PORTAL, FIXTURE_ID, "sha256:" + "f".repeat(64));
    const stale = store.getMapping(F.PORTAL, one.h.identity.actionId, 1);
    assert.equal(stale.assessment.status, "unverified");
    assert.ok(codes(stale).includes("verification_stale"));
    const mismatch = await store.verify(F.PORTAL, one.h.identity.actionId, 1, F.env(portal, { fixtureVersion: "sha256:" + "f".repeat(64) }));
    assert.equal(mismatch.infraFault!.kind, "fixture_mismatch");
    // bypass attempts in a store with no passing record: direct submission, import of a forged export, agent output
    const s = await setup();
    const direct = s.store.submit({ ...s.correct(), assessment: { status: "complete", readyForBuilderTest: true } }, "direct");
    assert.ok(direct.status === "accepted" && direct.notes.some((n) => n.startsWith("caller_assessment_ignored")));
    const exported = s.store.getMapping(F.PORTAL, direct.actionId, direct.revision);
    assert.equal(exported.assessment.status, "unverified");
    const forged = { ...exported, assessment: { status: "complete", reasons: [], gaps: [], verificationRecord: one.h.assessment.verificationRecord, readyForBuilderTest: true } };
    const same = s.store.importHandoff(forged);
    assert.ok(same.status === "accepted" && !same.created && same.notes.some((n) => n.startsWith("imported_assessment_ignored")));
    const swapped = s.store.importHandoff({ ...forged, binding: F.binding(s.t.openForm, s.t.saveDraft) });
    assert.ok(swapped.status === "accepted" && swapped.created);
    const agent = s.store.submit(stubAgentPropose(s.t, { evidence: [s.ev.submitA], ac: s.correct().evidence.acceptanceCase }, { wrong: true }), "agent");
    assert.ok(agent.status === "accepted" && agent.notes.some((n) => /ignored/.test(n)));
    for (const r of [direct, same, swapped, agent]) {
      if (r.status !== "accepted") continue;
      assert.notEqual(s.store.getMapping(F.PORTAL, r.actionId, r.revision).assessment.status, "complete", `revision ${r.revision} must not be complete without a passing record`);
    }
    assert.equal((await s.store.verify(F.PORTAL, swapped.status === "accepted" ? swapped.actionId : "", swapped.status === "accepted" ? swapped.revision : 0, s.env)).decision, "contradicted");
    void ev;
  });

  test("12. contract: complete, partial, contradicted handoffs and an ask/reply exchange match the versioned schemas", async () => {
    const { store, env, correct, t, ev } = await setup();
    const A: any = (Ajv2020 as any).default || Ajv2020;
    const ajv = new A({ allErrors: true, strict: false });
    const files = readdirSync(SCHEMA_DIR).filter((f) => f.endsWith(".schema.json"));
    for (const f of files) ajv.addSchema(JSON.parse(readFileSync(join(SCHEMA_DIR, f), "utf8")), f.replace(".schema.json", ""));
    const check = (name: string, v: unknown) => assert.ok(ajv.validate(name, v), `${name}: ${ajv.errorsText()}`);
    // the committed files are exactly what the producer generates
    for (const [n, s] of Object.entries(SCHEMAS)) assert.deepEqual(JSON.parse(readFileSync(join(SCHEMA_DIR, `${n}.schema.json`), "utf8")), s, `schemas/${n} is stale: npm run schemas`);
    const complete = (await submitAndVerify(store, correct(), env)).h;
    const contradicted = (await submitAndVerify(store, stubAgentPropose(t, { evidence: [ev.submitA], ac: correct().evidence.acceptanceCase }, { wrong: true }), env, "agent")).h;
    const s2 = await setup();
    const partial = (await submitAndVerify(s2.store, F.submitProposal(s2.t, { evidence: [s2.ev.lookAlike], ac: F.acceptanceCase({ assertions: F.ASSERT.lookAlikeOnly,
      source: [s2.ev.lookAlike], contrast: { name: "save draft", binding: F.binding(s2.t.openForm, s2.t.saveDraft) } }) }), s2.env)).h;
    const got: MappingHandoff[] = [store.getMapping(F.PORTAL, complete.identity.actionId, complete.identity.revision),
      store.getMapping(F.PORTAL, contradicted.identity.actionId, contradicted.identity.revision), s2.store.getMapping(F.PORTAL, partial.identity.actionId, partial.identity.revision)];
    assert.deepEqual(got.map((h) => h.assessment.status), ["complete", "contradicted", "partial"]);
    for (const h of got) check("mapping-handoff.v1", h);
    for (const h of got) if (h.assessment.verificationRecord) check("verification-record.v1", (h === got[2] ? s2.store : store).verification(F.PORTAL, h.assessment.verificationRecord)!);
    const ask: AskMapping = { schema: "dadi.ask-mapping/1", gapId: "contract-1", portalRef: F.PORTAL, actionId: partial.identity.actionId, sourceRevision: partial.identity.revision,
      kind: "missing_fact", evidenceRefs: [s2.ev.lookAlike], observed: "both 200", question: "Which observation tells Submit apart?",
      neededToClose: { description: "receipt", assertion: { kind: "receipt_exists", input: "recordId", receiptType: "submission", stage: "completed" } } };
    check("ask-mapping.v1", ask);
    check("ask-mapping-reply.v1", s2.store.askMapping(ask));
    const ev0 = JSON.parse(readFileSync(join(store.dir, F.PORTAL, "evidence", `${ev.submitA.id}.json`), "utf8"));
    check("evidence.v1", ev0);
    check("request-template.v1", JSON.parse(readFileSync(join(store.dir, F.PORTAL, "templates", `${t.submit.id}.json`), "utf8")));
  });

  test("secrets: no test password, admin key or session cookie anywhere in the store", async () => {
    const { store, env, correct } = await setup();
    await submitAndVerify(store, correct(), env);
    const secrets = env.secrets();
    assert.ok(secrets.length >= 2);
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
    for (const f of walk(store.dir)) {
      const txt = readFileSync(f, "utf8");
      for (const s of secrets) assert.ok(!txt.includes(s), `${f} contains a secret`);
    }
  });
});

after(() => { /* portals are closed in afterEach */ });

// ---------------------------------------------------------------- review of PR 7: each gate bypass, reproduced, must stay closed
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { staticCheck } from "../src/handoff/gate.js";
import { shortId } from "../src/handoff/hash.js";
import type { Assertion, Proposal as P7 } from "../src/handoff/types.js";

suite("mapping handoff: review regressions (gate bypasses and store crashes)", () => {
  const stored = (store: MappingStore, portal = F.PORTAL) => store.putEvidence({ ...F.evidence("t1", "after Save Draft on A the page says the changes were stored",
    [{ kind: "message", text: "Your changes were stored." }, { kind: "response_contains", recordId: "A", value: "stored" }]), portalRef: portal });

  test("R1. an impossible, ungrounded assertion does not make Save Draft 'submit form' complete", async () => {
    const { store, env, t } = await setup();
    const ev = stored(store);
    const draftAsSubmit = (assertions: Assertion[]): P7 => F.submitProposal(t, { evidence: [ev], last: t.saveDraft, claim: "accepted",
      lookAlikes: [{ name: "submit", actionId: null, template: t.submit, difference: "the real submit" }],
      ac: F.acceptanceCase({ assertions, source: [ev], contrast: null }) });
    const base: Assertion[] = [{ kind: "message_contains", text: "changes were stored" }];
    const plain = await submitAndVerify(store, draftAsSubmit(base), env);
    assert.equal(plain.h.assessment.status, "partial");
    const trick = await submitAndVerify(store, draftAsSubmit([...base, { kind: "response_status", equals: 999 }]), env);
    assert.notEqual(trick.h.assessment.status, "complete", JSON.stringify(trick.rec.contrast.map((c) => c.passedSameCheck)));
    assert.equal(trick.h.assessment.readyForBuilderTest, false);
    assert.equal(trick.rec.contrast[0].passedSameCheck, true, "Submit produces the only decisive observation too");
    assert.ok(codes(trick.h).includes("contrast_case_passes"));
    assert.ok(codes(trick.h).includes("observation_not_met"), "the candidate failed an expected observation");
  });

  test("R2. a 'read' claim does not run writes where writes are not authorized, and a read that changes state is contradicted", async () => {
    const { store, portal, t } = await setup();
    const ev = stored(store);
    const p: P7 = { ...F.submitProposal(t, { evidence: [ev], lookAlikes: [], ac: F.acceptanceCase({ assertions: [{ kind: "response_contains", input: "recordId", value: "stored" }],
      source: [ev], contrast: null }) }), meaning: { businessAction: "show record", verb: "read", intent: "see the record", effect: { claim: "read", description: "shows A" } } };
    const ro = await submitAndVerify(store, p, F.env(portal, { authorizedForWrites: false }));
    assert.equal(ro.rec.status, "verification_incomplete");
    assert.equal(ro.rec.infraFault?.kind, "not_authorized");
    assert.match(ro.rec.infraFault!.detail, /candidate sends POST/);
    assert.deepEqual(portal.peek("t1").receipts, [], "nothing was sent");
    assert.notEqual(ro.h.assessment.status, "complete");
    const rw = await submitAndVerify(store, p, F.env(portal));
    assert.equal(rw.h.assessment.status, "contradicted");
    assert.ok(codes(rw.h).includes("read_changed_state"));
    // a GET-only read whose look-alike posts: the look-alike is a write too
    const ev2 = store.putEvidence(F.evidence("t1", "the edit form of A", [{ kind: "response_contains", recordId: "A", value: "Edit A" }], "page_load"));
    const getOnly: P7 = { ...p, meaning: { ...p.meaning, businessAction: "open record" }, evidence: { refs: [ev2], acceptanceCase: F.acceptanceCase({
      assertions: [{ kind: "response_contains", input: "recordId", value: "Edit A" }], source: [ev2], contrast: null }) },
      binding: { steps: [{ index: 0, template: t.openForm, purpose: "open" }], variables: F.binding(t.openForm, t.submit).variables.filter((v) => v.destination.startsWith("step[0].")) },
      outcome: { ...p.outcome, lookAlikes: [{ name: "save draft", actionId: null, template: t.saveDraft, difference: "posts" }] } };
    const g = await submitAndVerify(store, getOnly, F.env(portal, { authorizedForWrites: false }));
    assert.equal(g.rec.status, "verification_incomplete");
    assert.match(g.rec.infraFault!.detail, /look-alike "save draft" sends POST/);
  });

  test("R3. verification requests go to the test environment, never to the host baked into the templates", async () => {
    const hits: string[] = [];
    const trap = createServer((req, res) => { hits.push(`${req.method} ${req.url} ${req.headers.cookie ? "with cookie" : ""}`); res.writeHead(404); res.end(); });
    await new Promise<void>((r) => trap.listen(0, "127.0.0.1", () => r()));
    try {
      const { store, env, ev } = await setup();
      const prod = F.putTemplates(store, `http://127.0.0.1:${(trap.address() as any).port}`); // e.g. the real portal a run was mapped on
      const p = F.submitProposal(prod, { evidence: [ev.submitA], ac: F.acceptanceCase({ assertions: F.ASSERT.full, source: [ev.submitA],
        contrast: { name: "save draft", binding: F.binding(prod.openForm, prod.saveDraft) } }) });
      const { h } = await submitAndVerify(store, p, env);
      assert.deepEqual(hits, [], "the template's host received nothing");
      assert.equal(h.assessment.status, "complete", JSON.stringify(h.assessment.reasons));
    } finally {
      trap.close();
    }
  });

  test("R4. a hand-written or copied verification record never makes a revision complete", async () => {
    const { store, env, t, ev } = await setup();
    const weak = F.submitProposal(t, { evidence: [ev.submitA], ac: F.acceptanceCase({ assertions: F.ASSERT.weak, source: [ev.submitA],
      contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } }) });
    const { r, rec, h } = await submitAndVerify(store, weak, env);
    assert.equal(h.assessment.status, "partial");
    if (r.status !== "accepted") return;
    const { id: _id, ...body } = { ...rec, decision: "complete" as const, reasons: [], gaps: [], finishedAt: "2027-01-01T00:00:00.000Z",
      contrast: rec.contrast.map((c) => ({ ...c, passedSameCheck: false })) };
    const forged = { id: shortId("ver_", body), ...body };
    writeFileSync(join(store.dir, F.PORTAL, "verifications", `${forged.id}.json`), JSON.stringify(forged, null, 2));
    const after = store.getMapping(F.PORTAL, r.actionId, r.revision);
    assert.notEqual(after.assessment.status, "complete", "an unsigned record is ignored");
    assert.equal(after.assessment.readyForBuilderTest, false);
  });

  test("R5. effect levels: a read needs a grounded read, 'accepted' needs an acknowledgement, whatever the order of assertions", async () => {
    const { store, t } = await setup();
    const ev = stored(store);
    const mk = (claim: "read" | "accepted", assertions: Assertion[]) => {
      const p = F.submitProposal(t, { evidence: [ev], lookAlikes: [], ac: F.acceptanceCase({ assertions, source: [ev], contrast: null }) });
      const r = store.submit({ ...p, meaning: { ...p.meaning, businessAction: `${claim} ${assertions.map((a) => a.kind).join(" ")}`, effect: { claim, description: "x" } } }, "direct");
      assert.equal(r.status, "accepted");
      return r.status === "accepted" ? staticCheck(store, store.revision(F.PORTAL, r.actionId, r.revision)!).reasons.map((x) => x.code) : [];
    };
    const msg: Assertion = { kind: "message_contains", text: "changes were stored" };
    const val: Assertion = { kind: "response_contains", input: "recordId", value: "stored" };
    assert.ok(!mk("read", [msg, val]).includes("read_not_distinguishing"));
    assert.ok(!mk("read", [val, msg]).includes("read_not_distinguishing"));
    assert.ok(mk("accepted", [val]).includes("effect_overstated"), "a value shown back is not an acknowledgement");
    assert.ok(!mk("accepted", [msg]).includes("effect_overstated"));
  });

  test("R6. answering a gap of an action published without an acceptance case asks for one instead of crashing", async () => {
    const { store, env, t, ev } = await setup();
    const sd = store.submit(F.saveDraftProposal(t, [ev.lookAlike]), "pipeline");
    assert.equal(sd.status, "accepted");
    if (sd.status !== "accepted") return;
    const gap = store.getMapping(F.PORTAL, sd.actionId, 1).assessment.gaps.find((g) => g.code === "acceptance_case_missing")!;
    assert.ok(gap);
    const ask: AskMapping = { gapId: "b-ac-1", portalRef: F.PORTAL, actionId: sd.actionId, sourceRevision: 1, kind: "missing_fact", evidenceRefs: [],
      observed: "no acceptance case", question: gap.question, neededToClose: gap.neededToClose };
    store.askMapping(ask);
    const evDir = join(store.dir, F.PORTAL, "evidence");
    const before = readdirSync(evDir).length;
    const newEv = F.evidence("t1", "draft saved: notes stored, status draft", [{ kind: "message", text: "Your changes were stored." }, { kind: "record_unchanged", recordId: "B" }]);
    const r1 = await store.answerGap(F.PORTAL, "b-ac-1", { evidence: [newEv] }, env);
    assert.equal(r1.revision, null);
    assert.deepEqual((r1 as any).rejected.map((x: any) => x.code), ["acceptance_case_missing"]);
    assert.equal(readdirSync(evDir).length, before, "nothing stored before the answer is complete");
    const ac = F.acceptanceCase({ id: "ac_save_A", assertions: [{ kind: "message_contains", text: "changes were stored" }], source: [], contrast: null });
    const r2 = await store.answerGap(F.PORTAL, "b-ac-1", { evidence: [newEv], acceptanceCase: ac }, null);
    assert.equal(r2.revision, 2, JSON.stringify((r2 as any).rejected));
    const rev2 = store.revision(F.PORTAL, sd.actionId, 2)!;
    assert.equal(rev2.evidence.acceptanceCase!.id, "ac_save_A");
    assert.equal(rev2.evidence.acceptanceCase!.observationSource.evidence.length, 1, "the new evidence is the observation source");
  });

  test("R7. asking again under an aliased gap id is idempotent", async () => {
    const { store, env, t, ev } = await setup();
    const p = F.submitProposal(t, { evidence: [ev.lookAlike], ac: F.acceptanceCase({ assertions: F.ASSERT.lookAlikeOnly, source: [ev.lookAlike],
      contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } }) });
    const { h } = await submitAndVerify(store, p, env);
    const ask: AskMapping = { gapId: "A-1", portalRef: F.PORTAL, actionId: h.identity.actionId, sourceRevision: 1, kind: "disputed_fact", evidenceRefs: [ev.lookAlike],
      observed: "same page", question: "What tells Submit from Save Draft?", neededToClose: { description: "a receipt", assertion: null } };
    const a = store.askMapping(ask);
    const b1 = store.askMapping({ ...ask, gapId: "B-1" });
    const b2 = store.askMapping({ ...ask, gapId: "B-1" });
    assert.deepEqual(b2, b1);
    assert.equal(b2.gapId, "B-1");
    assert.equal(a.disposition, b2.disposition);
  });

  test("R8. the pipeline keeps the registry's id when only the action's label changed, and the store follows the new name", async () => {
    const { store, t, ev } = await setup();
    const reg = { format: "dadi.action_registry/1", next_id: 2, actions: { act_1: { action_id: "act_1", site: F.PORTAL, verb: "submit", name: "Guardar",
      names: ["guardar"], signatures: ["draft_submit_portal__submit_forms_edit_submit"], revision: 1, fingerprint: "x", history: [] } } };
    writeFileSync(store.registryPath!, JSON.stringify(reg));
    const named = (name: string) => { const p = F.submitProposal(t, { evidence: [ev.submitA], ac: null, actionId: "act_1" }); return { ...p, meaning: { ...p.meaning, businessAction: name } }; };
    assert.equal(store.submit(named("Guardar"), "pipeline").status, "accepted");
    reg.actions.act_1.names.push("save"); // run 2: same request, the button now says "Save" (the registry matched by signature)
    writeFileSync(store.registryPath!, JSON.stringify(reg));
    const r = store.submit({ ...named("Save"), binding: F.binding(t.openForm, t.submit, {}) }, "pipeline", { signature: "draft_submit_portal__submit_forms_edit_submit" });
    assert.equal(r.status, "accepted", JSON.stringify(r));
    assert.equal(store.actions(F.PORTAL).act_1.businessAction, "Save");
    assert.equal(store.submit(named("Borrar"), "direct").status, "rejected", "outside the pipeline a new name still needs a new id");
  });

  test("R9. a submission without an id finds the action the mapper registered for the same portal written with its port", async () => {
    const { store, t, ev } = await setup();
    const reg = { format: "dadi.action_registry/1", next_id: 8, actions: { act_7: { action_id: "act_7", site: "Draft-Submit-Portal", verb: "submit", name: "submit form",
      names: ["submit form"], signatures: ["x"], revision: 1, fingerprint: "x", history: [] } } };
    writeFileSync(store.registryPath!, JSON.stringify(reg));
    const r = store.submit(F.submitProposal(t, { evidence: [ev.submitA], ac: null }), "agent");
    assert.equal(r.status === "accepted" && r.actionId, "act_7");
  });
});
