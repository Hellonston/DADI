// The versioned mapping handoff (producer: mapping, consumer: the catalog builder). JSON Schemas in schemas/*.v1.schema.json.
// A revision's content is immutable; its assessment is derived from verification records bound to that exact content.

export const HANDOFF_SCHEMA = "dadi.mapping-handoff/1";
export const VERIFICATION_SCHEMA = "dadi.verification-record/1";
export const ASK_SCHEMA = "dadi.ask-mapping/1";
export const REPLY_SCHEMA = "dadi.ask-mapping-reply/1";
export const EVIDENCE_SCHEMA = "dadi.evidence/1";
export const TEMPLATE_SCHEMA = "dadi.request-template/1";
/** Version of the acceptance check implemented in gate.ts. Bump it when the check changes: older records go stale. */
export const CHECK_VERSION = "dadi-acceptance-check/1.0.0";

/** A content-addressed reference: id plus the sha256 of the canonical content it points to. */
export type Ref = { id: string; version: string };

// ---------------------------------------------------------------- evidence
export type Fact =
  | { kind: "response_status"; value: number }
  | { kind: "response_echo"; recordId: string }
  | { kind: "message"; text: string }
  | { kind: "response_contains"; recordId: string; value: string }
  | { kind: "receipt"; recordId: string; receiptType: string; stage: "accepted" | "completed" }
  | { kind: "record_state"; recordId: string; field: string; value: string }
  | { kind: "record_unchanged"; recordId: string }
  | { kind: "form_opened"; recordId?: string; form: string };

export type EvidenceKind = "worker_ui_recording" | "authoritative_receipt" | "authoritative_readback" | "fixture_provenance" | "page_load";
export type Evidence = {
  schema: typeof EVIDENCE_SCHEMA;
  portalRef: string;
  tenant: string | null;
  kind: EvidenceKind;
  description: string;
  provenance: string; // where it came from: run + HAR index, fixture spec, receipt id...
  capturedAt: string;
  facts: Fact[];
  redacted: true;
};

// ---------------------------------------------------------------- request templates and binding
export type RequestTemplate = {
  schema: typeof TEMPLATE_SCHEMA;
  portalRef: string;
  method: string;
  url: string; // absolute; {{name}} placeholders in path or query
  headers: Record<string, string>; // {{name}} placeholders allowed; never cookies or credentials
  bodyKind: "none" | "form" | "json";
  body: Record<string, string>; // field -> literal or {{name}}
  source: { artifact: string; version: string | null; pointer: string } | null; // the run artifact it was cleaned from
  redacted: true;
};

export type VariableSource =
  | { kind: "caller_input"; input: string }
  | { kind: "authenticated_context"; key: "csrf" | "tenant" | "account" }
  | { kind: "previous_step"; step: number; extract: { from: "json" | "header" | "html_input" | "regex"; path: string } }
  | { kind: "constant"; value: string; rationale: string };
export type Variable = { name: string; required: boolean; destination: string; source: VariableSource };
export type BindingStep = { index: number; template: Ref; purpose: string };
export type Binding = { steps: BindingStep[]; variables: Variable[] };

// ---------------------------------------------------------------- acceptance case
export type Assertion =
  | { kind: "response_status"; equals: number }
  | { kind: "response_echo"; input: string }
  | { kind: "message_contains"; text: string }
  | { kind: "response_contains"; input: string; value: string }
  | { kind: "response_lacks"; value: string }
  | { kind: "receipt_exists"; input: string; receiptType: string; stage: "accepted" | "completed" }
  | { kind: "record_state"; input: string; field: string; equals: string }
  | { kind: "record_unchanged"; recordId: string };

export type AcceptanceCase = {
  id: string;
  initialState: { fixture: { id: string; version: string }; seed: string; description: string };
  actorAndTarget: {
    actor: { account: string; role: string; tenant: string }; // an account label; the credential lives in the test environment
    target: { recordType: string; recordInput: string; tenant: string };
  };
  input: Record<string, string>;
  expectedObservation: { assertions: Assertion[] };
  observationSource: { kind: Exclude<EvidenceKind, "page_load"> | "page_load"; evidence: Ref[]; note: string };
  contrastCase: { name: string; actionId: string | null; binding: Binding; why: string } | null;
  resetOrIsolationMethod: { kind: "fixture_reset" | "fresh_record" | "read_only"; detail: string };
};

// ---------------------------------------------------------------- the handoff
export type EffectClaim = "read" | "accepted" | "completed";
export type Meaning = {
  businessAction: string;
  verb: string;
  intent: string;
  effect: { claim: EffectClaim; description: string };
};
export type Authority = {
  accountContext: string;
  role: string;
  tenantScope: "actor_tenant" | "none";
  dependencies: { browser: string | null; device: string | null; network: string | null };
};
export type Outcome = {
  observable: string;
  targetRecord: { type: string; keyInput: string };
  lookAlikes: { name: string; actionId: string | null; template: Ref | null; difference: string }[];
  afterLostResponse: { verifiable: boolean; how: string };
};
export type Proposal = {
  portalRef: string;
  actionId?: string | null;
  meaning: Meaning;
  binding: Binding;
  authority: Authority;
  outcome: Outcome;
  evidence: { refs: Ref[]; acceptanceCase: AcceptanceCase | null };
  proposedBy?: { kind: "agent" | "person" | "pipeline" | "import"; model?: string | null; confidence?: number | null; note?: string | null };
  /** Ignored: only the gate decides. Kept in the type so a caller who sends it can see it had no effect. */
  assessment?: unknown;
};

export type Decision = "complete" | "partial" | "contradicted";
export type AssessmentStatus = Decision | "unverified";
export type Reason = { code: string; detail: string; expected?: unknown; observed?: unknown; refs?: Ref[] };
export type Gap = {
  gapId: string;
  kind: "missing_fact" | "disputed_fact";
  code: string;
  question: string;
  neededToClose: { description: string; assertion: Assertion | null };
  evidenceRefs: Ref[];
};
export type Assessment = {
  status: AssessmentStatus;
  reasons: Reason[];
  gaps: Gap[];
  verificationRecord: string | null; // id of the record this status comes from
  readyForBuilderTest: boolean; // complete = ready for the builder to test; the builder owns publication
};

export type SubmittedVia = "direct" | "import" | "edit" | "agent" | "pipeline" | "clarification";
export type MappingHandoff = {
  schema: typeof HANDOFF_SCHEMA;
  identity: {
    portalRef: string;
    actionId: string;
    revision: number;
    previousRevision: number | null;
    contentHash: string;
    createdAt: string;
    submittedVia: SubmittedVia;
  };
  meaning: Meaning;
  binding: Binding;
  authority: Authority;
  outcome: Outcome;
  evidence: { refs: Ref[]; acceptanceCase: AcceptanceCase | null };
  proposedBy: { kind: string; model: string | null; confidence: number | null; note: string | null };
  assessment: Assessment;
};

// ---------------------------------------------------------------- verification record
export type Observation = { assertion: Assertion; grounded: boolean; passed: boolean; expected: unknown; observed: unknown };
export type VerificationRecord = {
  schema: typeof VERIFICATION_SCHEMA;
  id: string;
  portalRef: string;
  actionId: string;
  revision: number;
  boundTo: {
    contentHash: string;
    evidenceVersions: Record<string, string>;
    templateVersions: Record<string, string>;
    acceptanceCaseVersion: string | null;
    fixture: { id: string; version: string } | null;
    checkVersion: string;
  };
  environment: { id: string; fixtureVersion: string | null; authorizedForWrites: boolean } | null;
  startedAt: string;
  finishedAt: string;
  status: "decided" | "verification_incomplete";
  decision: Decision | null;
  reasons: Reason[];
  candidate: { executed: boolean; observations: Observation[] };
  contrast: { name: string; actionId: string | null; executed: boolean; passedSameCheck: boolean | null; observations: Observation[] }[];
  gaps: Gap[];
  routedTo: "test-owner" | null;
  infraFault: { kind: string; detail: string } | null;
};

// ---------------------------------------------------------------- clarification exchange
export type AskMapping = {
  schema?: typeof ASK_SCHEMA;
  gapId: string;
  portalRef: string;
  actionId: string;
  sourceRevision: number;
  kind: "missing_fact" | "disputed_fact";
  evidenceRefs: Ref[];
  observed: string;
  question: string;
  neededToClose: { description: string; assertion: Assertion | null };
};
export type AskMappingReply = {
  schema: typeof REPLY_SCHEMA;
  gapId: string;
  portalRef: string;
  actionId: string;
  sourceRevision: number;
  disposition: "resolved" | "mapping_confirmed" | "unresolved";
  resolved: {
    decisiveEvidence: Ref[];
    changedFields: string[];
    newRevision: number;
    checkToRerun: { acceptanceCaseId: string; acceptanceCaseVersion: string; verificationRecord: string | null };
  } | null;
  mappingConfirmed: { evidence: Ref[]; facts: Fact[]; reproduce: string } | null;
  unresolved: { unknown: string; smallestObservation: string } | null;
  gapStatus: "open" | "awaiting_builder_retest" | "closed";
};
