import { checkSnapshot } from '../../src/verification/evidence.mjs';
import { proposal } from '../../src/build/agent.mjs';
import { assessDraft, evidenceGap } from '../../src/build/readiness.mjs';
import { verify } from '../application/oracle.mjs';

function provenanceGap(portal, mapping) {
  if (!portal?.reviewEvidence) return 'Which verifier-owned evidence registry covers this action?';
  return checkSnapshot(mapping, portal.sourceSnapshot?.(mapping)) || portal.reviewEvidence(mapping);
}

export async function build(mapping, designer, portal, browser, verifier = verify) {
  const gap = evidenceGap(mapping) || provenanceGap(portal, mapping);
  if (gap) return { decision: 'insufficient_evidence', question: gap };
  const candidate = await designer(structuredClone(mapping));
  return evaluateProposal(mapping, candidate, portal, browser, verifier);
}

// Evaluation can observe the raw model even when the production precheck would skip it.
export async function evaluateProposal(mapping, candidate, portal, browser, verifier = verify) {
  const draft = proposal.parse(candidate);
  const gap = evidenceGap(mapping) || provenanceGap(portal, mapping);
  if (gap) return { decision: 'insufficient_evidence', draft, question: gap };
  if (draft.decision === 'ask_mapping') {
    // Only isolated fixture verifiers may diagnose the binding. This probe cannot be published.
    const probe = { ...draft, decision:'candidate', name:'verify_binding', description:mapping.intent, requestRef:mapping.requestRef };
    const result = await verifier(portal, browser, { mapping, draft:probe });
    if (result.decision !== 'verified') return { ...result, draft };
    return { decision:'insufficient_evidence', draft, question:draft.question };
  }
  const hold = assessDraft(mapping, draft);
  if (hold) return hold;
  const entry = { mapping, draft };
  const report = await verifier(portal, browser, entry);
  return { ...report, draft, ...(report.decision === 'verified' ? { entry } : {}) };
}
