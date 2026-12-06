// Regenerates the redacted examples in examples/handoff/ from the real code paths (store, gate, fixture portal on a fixed
// port and a fixed clock, so the files are stable). Fails if any test credential, admin key or session cookie would be written.
//   npm run examples:handoff
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/core/envfile.js";
import { runPipeline } from "../src/core/pipeline.js";
import { InfraError, type TestEnvironment } from "../src/handoff/env.js";
import { publishRun } from "../src/handoff/from-run.js";
import { MappingStore } from "../src/handoff/store.js";
import type { AskMapping } from "../src/handoff/types.js";
import * as F from "../test/fixtures/draft-submit/mapping.js";
import { startPortal } from "../test/fixtures/draft-submit/portal.js";
import { stubAgentPropose } from "../test/fixtures/draft-submit/stub-agent.js";

const OUT = join(ROOT, "examples", "handoff");
mkdirSync(OUT, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "dadi-examples-"));
let tick = 0;
const now = () => new Date(Date.UTC(2026, 11, 6, 12, 0, 0, 0) + 1000 * ++tick).toISOString();
const portal = await startPortal({ port: 47801 });
const secrets: string[] = [];
const files: Record<string, unknown> = {};
const put = (name: string, v: unknown) => { files[name] = v; };
try {
  const mk = (n: string) => new MappingStore(join(tmp, n, "store"), join(tmp, n, "registry.json"), { now });
  const env = F.env(portal);
  secrets.push(...env.secrets());
  // complete, then the agent's confidently wrong Save Draft under the same id (contradicted)
  const s = mk("a");
  const t = F.putTemplates(s, portal.baseUrl);
  const ev = s.putEvidence(F.evidence("t1", "a clerk submits record A", F.FACTS.submitA));
  const ac = F.acceptanceCase({ assertions: F.ASSERT.full, source: [ev], contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } });
  const c = s.submit(F.submitProposal(t, { evidence: [ev], ac }), "direct");
  if (c.status !== "accepted") throw new Error(JSON.stringify(c));
  const rc = await s.verify(F.PORTAL, c.actionId, c.revision, env);
  put("complete.handoff.json", s.getMapping(F.PORTAL, c.actionId, c.revision));
  put("verification-record.complete.json", rc);
  put("acceptance-case.submit.json", ac);
  put("evidence.submit-A.json", s.evidence(F.PORTAL, ev));
  put("request-template.submit.json", s.template(F.PORTAL, t.submit));
  const w = s.submit(stubAgentPropose(t, { evidence: [ev], ac, actionId: c.actionId }, { wrong: true }), "agent");
  if (w.status !== "accepted") throw new Error(JSON.stringify(w));
  put("submit-result.agent-wrong.json", w);
  const rw = await s.verify(F.PORTAL, w.actionId, w.revision, env);
  put("contradicted.handoff.json", s.getMapping(F.PORTAL, w.actionId, w.revision));
  put("verification-record.contradicted.json", rw);
  // infrastructure fault: verification_incomplete, routed to the test owner
  const flaky: TestEnvironment = { ...env, id: env.id, fixture: env.fixture, authorizedForWrites: true, secrets: () => env.secrets(), reset: (x) => env.reset(x),
    login: (a) => env.login(a), observe: (tn) => env.observe(tn), send: async () => { throw new InfraError("timeout", "POST /forms/edit timed out after 3000 ms"); } };
  const s3 = mk("c");
  const t3 = F.putTemplates(s3, portal.baseUrl);
  const ev3 = s3.putEvidence(F.evidence("t1", "a clerk submits record A", F.FACTS.submitA));
  const i = s3.submit(F.submitProposal(t3, { evidence: [ev3], ac: F.acceptanceCase({ assertions: F.ASSERT.full, source: [ev3], contrast: { name: "save draft", binding: F.binding(t3.openForm, t3.saveDraft) } }) }), "direct");
  if (i.status !== "accepted") throw new Error(JSON.stringify(i));
  put("verification-record.incomplete.json", await s3.verify(F.PORTAL, i.actionId, i.revision, flaky));
  put("unverified.handoff.json", s3.getMapping(F.PORTAL, i.actionId, i.revision));
  put("test-owner-queue.json", s3.testOwnerQueue(F.PORTAL));
  // partial: the evidence cannot tell Submit from Save Draft -> a precise question; then ask_mapping, a bare assertion, evidence
  const s2 = mk("b");
  const t2 = F.putTemplates(s2, portal.baseUrl);
  const la = s2.putEvidence(F.evidence("t1", "after the click: HTTP 200, the page names A, B untouched", F.FACTS.lookAlikeOnly));
  const p = s2.submit(F.submitProposal(t2, { evidence: [la], ac: F.acceptanceCase({ assertions: F.ASSERT.lookAlikeOnly, source: [la],
    contrast: { name: "save draft", binding: F.binding(t2.openForm, t2.saveDraft) } }) }), "direct");
  if (p.status !== "accepted") throw new Error(JSON.stringify(p));
  put("verification-record.partial.json", await s2.verify(F.PORTAL, p.actionId, p.revision, env));
  put("partial.handoff.json", s2.getMapping(F.PORTAL, p.actionId, p.revision));
  const ask: AskMapping = { schema: "dadi.ask-mapping/1", gapId: "builder-gap-17", portalRef: F.PORTAL, actionId: p.actionId, sourceRevision: p.revision, kind: "disputed_fact",
    evidenceRefs: [la], observed: "Save Draft also returns HTTP 200 and names A", question: "What tells Submit apart from Save Draft for record A?",
    neededToClose: { description: "a submission receipt for A after Submit", assertion: { kind: "receipt_exists", input: "recordId", receiptType: "submission", stage: "completed" } } };
  put("ask-mapping.json", ask);
  put("ask-mapping-reply.unresolved.json", s2.askMapping(ask));
  put("ask-mapping-reply.after-bare-assertion.json", (await s2.answerGap(F.PORTAL, ask.gapId, { assertion: "yes, that is Submit" }, env)).reply);
  const ans = await s2.answerGap(F.PORTAL, ask.gapId, { evidence: [F.evidence("t1", "worker submits A: submission receipt issued", F.FACTS.submitA, "worker_ui_recording")] }, env);
  put("ask-mapping-reply.resolved.json", ans.reply);
  put("resolved.handoff.json", s2.getMapping(F.PORTAL, p.actionId, ans.revision!));
  const conf: AskMapping = { ...ask, gapId: "builder-gap-18", actionId: c.actionId, sourceRevision: c.revision, kind: "missing_fact", evidenceRefs: [],
    observed: "HTTP 200 and the id", question: "Does Submit leave a receipt?" };
  put("ask-mapping-reply.mapping_confirmed.json", s.askMapping(conf));
  // a mapping run published through the gate (pipeline producer): partial, with the questions that stand before complete
  const run = join(tmp, "run");
  mkdirSync(run, { recursive: true });
  for (const f of ["network.har", "forms.json"]) copyFileSync(join(ROOT, "..", "connector", "catalog", "portal_php", f), join(run, f));
  await runPipeline({ captureDir: run, decider: "rules", quiet: true, registry: join(tmp, "run-registry.json"), log: () => {} });
  const ps = new MappingStore(join(tmp, "pub", "store"), join(tmp, "run-registry.json"), { now });
  const pub = publishRun(ps, run);
  const first = pub.actions.find((a) => a.result.status === "accepted")!;
  if (first.result.status === "accepted") put("pipeline.partial.handoff.json", ps.getMapping(pub.portalRef, first.result.actionId, first.result.revision));
  put("pipeline.publish-summary.json", pub.actions.map((a) => ({ actionId: a.actionId, name: a.name, status: a.result.status === "accepted"
    ? ps.getMapping(pub.portalRef, a.result.actionId, a.result.revision).assessment.status : "rejected",
    questions: a.result.status === "accepted" ? ps.getMapping(pub.portalRef, a.result.actionId, a.result.revision).assessment.gaps.map((g) => g.question) : [], notes: a.notes })));
} finally {
  await portal.close();
  rmSync(tmp, { recursive: true, force: true });
}
for (const [name, v] of Object.entries(files)) {
  const txt = JSON.stringify(v, null, 2) + "\n";
  for (const sct of secrets) if (sct && txt.includes(sct)) throw new Error(`${name} would contain a test secret: not written`);
  if (/set-cookie|sid=[0-9a-f]{8,}/i.test(txt)) throw new Error(`${name} would contain a session cookie: not written`);
  writeFileSync(join(OUT, name), txt);
}
console.log(`wrote ${Object.keys(files).length} files to examples/handoff/`);
void readFileSync;
