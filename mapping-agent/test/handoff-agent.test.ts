// Integration: the Mastra agent's own output path. A scripted model (no network) calls submit-mapping with a confidently
// wrong proposal that claims "complete"; the stored revision starts unverified, and the test owner's acceptance run in the
// fixture environment contradicts it. The agent's final words have no effect on the handoff.
//   npm run test:handoff
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RequestContext } from "@mastra/core/request-context";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { MappingStore } from "../src/handoff/store.js";
import { createMappingAgent } from "../src/mastra/agent.js";
import * as F from "./fixtures/draft-submit/mapping.js";
import { startPortal } from "./fixtures/draft-submit/portal.js";
import { stubAgentPropose } from "./fixtures/draft-submit/stub-agent.js";

function scripted(plan: [string, unknown][], final: string) {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const next = (opts: any) => {
    const done = opts.prompt.filter((m: any) => m.role === "tool").reduce((n: number, m: any) => n + m.content.length, 0);
    if (done < plan.length) return { content: [{ type: "tool-call", toolCallId: `c${done}`, toolName: plan[done][0], input: JSON.stringify(plan[done][1]) }], finishReason: "tool-calls" };
    return { content: [{ type: "text", text: final }], finishReason: "stop" };
  };
  return new MastraLanguageModelV2Mock({
    doGenerate: async (opts: any) => ({ ...next(opts), usage, warnings: [], request: {}, response: { id: "r", modelId: "stub", timestamp: new Date(0) } }) as any,
    doStream: async (opts: any) => {
      const n: any = next(opts);
      const body = n.content[0].type === "text" ? [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: n.content[0].text }, { type: "text-end", id: "t" }] : n.content;
      const parts = [{ type: "stream-start", warnings: [] }, ...body, { type: "finish", finishReason: n.finishReason, usage }];
      return { stream: new ReadableStream({ start(c) { parts.forEach((p) => c.enqueue(p)); c.close(); } }) };
    },
  });
}

test("agent output path: submit-mapping from the Mastra agent cannot mark a wrong mapping complete", async () => {
  const portal = await startPortal();
  const dir = mkdtempSync(join(tmpdir(), "dadi-handoff-agent-"));
  try {
    const store = new MappingStore(join(dir, "store"), join(dir, "registry.json"));
    const t = F.putTemplates(store, portal.baseUrl);
    const ev = store.putEvidence(F.evidence("t1", "a clerk submits record A", F.FACTS.submitA));
    const ac = F.acceptanceCase({ assertions: F.ASSERT.full, source: [ev], contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } });
    const wrong = stubAgentPropose(t, { evidence: [ev], ac, actionId: null }, { wrong: true });
    const rc = new RequestContext();
    rc.set("store", join(dir, "store"));
    rc.set("registry", join(dir, "registry.json"));
    const out = await createMappingAgent(scripted([["submit-mapping", { proposal: wrong }]], "submit form is complete (confidence 0.99)"))
      .generate("Map the submit action", { maxSteps: 4, requestContext: rc });
    const res: any = out.steps.flatMap((s: any) => (s.toolResults || []).map((r: any) => r.payload || r))[0];
    const result = (res.result ?? res.output).result;
    assert.equal(result.status, "accepted");
    assert.ok(result.notes.some((n: string) => n.startsWith("caller_assessment_ignored")));
    assert.ok(result.notes.some((n: string) => n.startsWith("model_confidence_ignored")));
    assert.equal(store.revision(F.PORTAL, result.actionId, result.revision)!.identity.submittedVia, "agent");
    assert.equal(store.getMapping(F.PORTAL, result.actionId, result.revision).assessment.status, "unverified", "the agent's 'complete' has no effect");
    await store.verify(F.PORTAL, result.actionId, result.revision, F.env(portal)); // the test owner's acceptance run
    const h = store.getMapping(F.PORTAL, result.actionId, result.revision);
    assert.equal(h.assessment.status, "contradicted");
    assert.ok(h.assessment.reasons.some((r) => r.code === "observation_conflicts"));
  } finally {
    await portal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
