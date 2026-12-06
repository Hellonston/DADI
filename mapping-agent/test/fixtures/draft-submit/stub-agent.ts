// A stub of the mapping agent for the deterministic suite: it proposes mappings with high confidence, including confidently
// WRONG ones (Save Draft labeled as Submit), so the tests exercise the gate even when a real model would guess right.
import type { Proposal } from "../../../src/handoff/types.js";
import { binding, submitProposal, type Tpl } from "./mapping.js";

export function stubAgentPropose(t: Tpl, base: Parameters<typeof submitProposal>[1], o: { wrong: boolean }): Proposal {
  const p = submitProposal(t, { ...base, proposedBy: { kind: "agent", model: "stub-mapper", confidence: 0.99,
    note: o.wrong ? "I am sure this is Submit: same URL, HTTP 200, echoes the record id" : "Submit" } });
  if (o.wrong) p.binding = binding(t.openForm, t.saveDraft);
  (p as any).assessment = { status: "complete", reasons: [], gaps: [], verificationRecord: null, readyForBuilderTest: true }; // the agent claims complete
  return p;
}
