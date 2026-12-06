import { compileOperation } from './compiler.mjs';
import { checkReference, referenceGap } from '../verification/reference-check.mjs';
import { checkSnapshot, documentDigest } from '../verification/evidence.mjs';
import { proposal } from './agent.mjs';
import { invalidDescriptor } from './readiness.mjs';
export { build, evaluateProposal } from '../../fixtures/legacy/fixture-build.mjs';

const verifiedEntries = new WeakSet();
export const isVerifiedEntry = entry => verifiedEntries.has(entry);

export function assertRevisionKey(key) {
  if (typeof key?.portalRef !== 'string' || !key.portalRef.trim() ||
      typeof key.actionId !== 'string' || !key.actionId.trim() ||
      !(typeof key.revision === 'string' && key.revision.trim() || Number.isSafeInteger(key.revision))) {
    throw Error('An exact portal, action and revision are required');
  }
}

function immutable(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) immutable(child);
  }
  return value;
}

export async function buildRevision(key, {loadMapping, designer, sourceSnapshot, reviewEvidence, loadReference}) {
  assertRevisionKey(key);
  const {portalRef, actionId, revision} = key;
  const identity = Object.freeze({portalRef, actionId, revision});
  const matches = value => value?.portalRef === portalRef && value.actionId === actionId && value.revision === revision;
  const source = await loadMapping(identity);
  if (!matches(source)) return {decision:'insufficient_evidence', question:'Where is the exact mapped revision?'};
  const mapping = immutable(structuredClone(source));
  if (mapping.question) return {decision:'insufficient_evidence', question:mapping.question};
  if (typeof mapping.intent !== 'string' || !mapping.intent.trim() ||
      typeof mapping.requestRef !== 'string' || !mapping.requestRef.trim())
    return {decision:'insufficient_evidence', question:'Which mapped intent and request reference define this action?'};
  const snapshot = await sourceSnapshot(identity);
  const gap = checkSnapshot(mapping,snapshot) || await reviewEvidence(mapping);
  if (gap) return {decision:'insufficient_evidence', question:gap};
  let operation;
  try { operation = Object.freeze(compileOperation(mapping.request)); }
  catch (error) { return {decision:'insufficient_evidence', question:'Which supported binding defines this action?', detail:error.message}; }

  const reference = await loadReference(identity);
  if (!matches(reference) || typeof reference.open !== 'function')
    return {decision:'insufficient_evidence', question:'Which independent reference covers this exact revision?'};
  const acceptance = {cases:structuredClone(reference.cases), effect:reference.effect, open:reference.open.bind(reference)};
  const missing = referenceGap(acceptance,mapping.request,mapping.effect);
  if (missing) return {decision:'insufficient_evidence',question:missing};
  const parsed = proposal.safeParse(await designer(structuredClone(mapping)));
  if (!parsed.success) return {decision:'invalid_proposal', issues:parsed.error.issues.map(issue => issue.path)};
  const draft = immutable(parsed.data);
  if (draft.decision === 'ask_mapping') {
    if (!draft.question.trim()) return {decision:'invalid_proposal', draft};
    return {decision:'insufficient_evidence', draft, question:draft.question};
  }
  if (invalidDescriptor(mapping,draft)) return {decision:'invalid_proposal', draft};
  const entry = Object.freeze({mapping, draft, operation, effect:acceptance.effect});
  const report = await checkReference(entry,acceptance);
  const evidence = {mappingDigest:snapshot.mappingDigest,
    referenceDigest:documentDigest({identity,effect:acceptance.effect,cases:acceptance.cases})};
  if (report.decision === 'verified') verifiedEntries.add(entry);
  return {...report, draft, evidence, ...(report.decision === 'verified' ? {entry} : {})};
}
