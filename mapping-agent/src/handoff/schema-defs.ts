// The producer-consumer contract as JSON Schema (draft 2020-12). `npm run schemas` writes them to schemas/*.v1.schema.json;
// the committed files are the contract the builder validates against (test 12 checks the exports, a drift test checks the files).
const BASE = "https://dadi.dev/schemas/";
const str = { type: "string" } as const;
const nstr = { type: ["string", "null"] } as const;
const int = { type: "integer" } as const;
const obj = (properties: Record<string, unknown>, required = Object.keys(properties), extra = false) =>
  ({ type: "object", properties, required, additionalProperties: extra });
const arr = (items: unknown) => ({ type: "array", items });
const constOf = (v: string) => ({ const: v });

const ref = obj({ id: str, version: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } });
const assertion = {
  oneOf: [
    obj({ kind: constOf("response_status"), equals: int }),
    obj({ kind: constOf("response_echo"), input: str }),
    obj({ kind: constOf("message_contains"), text: str }),
    obj({ kind: constOf("response_contains"), input: str, value: str }),
    obj({ kind: constOf("response_lacks"), value: str }),
    obj({ kind: constOf("receipt_exists"), input: str, receiptType: str, stage: { enum: ["accepted", "completed"] } }),
    obj({ kind: constOf("record_state"), input: str, field: str, equals: str }),
    obj({ kind: constOf("record_unchanged"), recordId: str }),
  ],
};
const fact = {
  oneOf: [
    obj({ kind: constOf("response_status"), value: int }),
    obj({ kind: constOf("response_echo"), recordId: str }),
    obj({ kind: constOf("message"), text: str }),
    obj({ kind: constOf("response_contains"), recordId: str, value: str }),
    obj({ kind: constOf("receipt"), recordId: str, receiptType: str, stage: { enum: ["accepted", "completed"] } }),
    obj({ kind: constOf("record_state"), recordId: str, field: str, value: str }),
    obj({ kind: constOf("record_unchanged"), recordId: str }),
    obj({ kind: constOf("form_opened"), recordId: str, form: str }, ["kind", "form"]),
  ],
};
const variable = obj({
  name: str, required: { type: "boolean" }, destination: { type: "string", pattern: "^step\\[\\d+\\]\\.(query|body|header|path|url)\\.?.*$" },
  source: {
    oneOf: [
      obj({ kind: constOf("caller_input"), input: str }),
      obj({ kind: constOf("authenticated_context"), key: { enum: ["csrf", "tenant", "account"] } }),
      obj({ kind: constOf("previous_step"), step: int, extract: obj({ from: { enum: ["json", "header", "html_input", "regex"] }, path: str }) }),
      obj({ kind: constOf("constant"), value: str, rationale: str }),
    ],
  },
});
const binding = obj({ steps: arr(obj({ index: int, template: { $ref: "#/$defs/ref" }, purpose: str })), variables: arr(variable) });
const reason = obj({ code: str, detail: str, expected: {}, observed: {}, refs: arr({ $ref: "#/$defs/ref" }) }, ["code", "detail"]);
const neededToClose = obj({ description: str, assertion: { oneOf: [{ type: "null" }, { $ref: "#/$defs/assertion" }] } });
const gap = obj({
  gapId: str, kind: { enum: ["missing_fact", "disputed_fact"] }, code: str, question: str, neededToClose,
  evidenceRefs: arr({ $ref: "#/$defs/ref" }),
});
const acceptanceCase = obj({
  id: str,
  initialState: obj({ fixture: obj({ id: str, version: str }), seed: str, description: str }),
  actorAndTarget: obj({ actor: obj({ account: str, role: str, tenant: str }), target: obj({ recordType: str, recordInput: str, tenant: str }) }),
  input: { type: "object", additionalProperties: str },
  expectedObservation: obj({ assertions: arr({ $ref: "#/$defs/assertion" }) }),
  observationSource: obj({ kind: { enum: ["worker_ui_recording", "authoritative_receipt", "authoritative_readback", "fixture_provenance", "page_load"] },
    evidence: arr({ $ref: "#/$defs/ref" }), note: str }),
  contrastCase: { oneOf: [{ type: "null" }, obj({ name: str, actionId: nstr, binding: { $ref: "#/$defs/binding" }, why: str })] },
  resetOrIsolationMethod: obj({ kind: { enum: ["fixture_reset", "fresh_record", "read_only"] }, detail: str }),
});
const observation = obj({ assertion: { $ref: "#/$defs/assertion" }, grounded: { type: "boolean" }, passed: { type: "boolean" }, expected: {}, observed: {} });
const defs = { ref, assertion, fact, binding, reason, gap, acceptanceCase, observation };

export const SCHEMAS: Record<string, any> = {
  "mapping-handoff.v1": {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: BASE + "mapping-handoff.v1.schema.json",
    title: "DADI mapping handoff (one immutable revision of one business action)",
    ...obj({
      schema: constOf("dadi.mapping-handoff/1"),
      identity: obj({ portalRef: str, actionId: { type: "string", pattern: "^act_[0-9]+$" }, revision: { type: "integer", minimum: 1 },
        previousRevision: { type: ["integer", "null"] }, contentHash: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" }, createdAt: str,
        submittedVia: { enum: ["direct", "import", "edit", "agent", "pipeline", "clarification"] } }),
      meaning: obj({ businessAction: str, verb: str, intent: str, effect: obj({ claim: { enum: ["read", "accepted", "completed"] }, description: str }) }),
      binding: { $ref: "#/$defs/binding" },
      authority: obj({ accountContext: str, role: str, tenantScope: { enum: ["actor_tenant", "none"] },
        dependencies: obj({ browser: nstr, device: nstr, network: nstr }) }),
      outcome: obj({ observable: str, targetRecord: obj({ type: str, keyInput: str }),
        lookAlikes: arr(obj({ name: str, actionId: nstr, template: { oneOf: [{ type: "null" }, { $ref: "#/$defs/ref" }] }, difference: str })),
        afterLostResponse: obj({ verifiable: { type: "boolean" }, how: str }) }),
      evidence: obj({ refs: arr({ $ref: "#/$defs/ref" }), acceptanceCase: { oneOf: [{ type: "null" }, { $ref: "#/$defs/acceptanceCase" }] } }),
      proposedBy: obj({ kind: str, model: nstr, confidence: { type: ["number", "null"] }, note: nstr }),
      assessment: obj({ status: { enum: ["complete", "partial", "contradicted", "unverified"] }, reasons: arr({ $ref: "#/$defs/reason" }),
        gaps: arr({ $ref: "#/$defs/gap" }), verificationRecord: nstr, readyForBuilderTest: { type: "boolean" } }),
    }),
    $defs: defs,
  },
  "verification-record.v1": {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: BASE + "verification-record.v1.schema.json",
    title: "DADI verification record (bound to one exact mapping revision, evidence, fixture and check version)",
    ...obj({
      schema: constOf("dadi.verification-record/1"), id: str, portalRef: str, actionId: str, revision: int,
      boundTo: obj({ contentHash: str, evidenceVersions: { type: "object", additionalProperties: str },
        templateVersions: { type: "object", additionalProperties: str }, acceptanceCaseVersion: nstr,
        fixture: { oneOf: [{ type: "null" }, obj({ id: str, version: str })] }, checkVersion: str }),
      environment: { oneOf: [{ type: "null" }, obj({ id: str, fixtureVersion: nstr, authorizedForWrites: { type: "boolean" } })] },
      startedAt: str, finishedAt: str, status: { enum: ["decided", "verification_incomplete"] },
      decision: { enum: ["complete", "partial", "contradicted", null] }, reasons: arr({ $ref: "#/$defs/reason" }),
      candidate: obj({ executed: { type: "boolean" }, observations: arr({ $ref: "#/$defs/observation" }) }),
      contrast: arr(obj({ name: str, actionId: nstr, executed: { type: "boolean" }, passedSameCheck: { type: ["boolean", "null"] },
        observations: arr({ $ref: "#/$defs/observation" }) })),
      gaps: arr({ $ref: "#/$defs/gap" }), routedTo: { enum: ["test-owner", null] },
      infraFault: { oneOf: [{ type: "null" }, obj({ kind: str, detail: str })] },
    }),
    $defs: defs,
  },
  "ask-mapping.v1": {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: BASE + "ask-mapping.v1.schema.json",
    title: "ask_mapping: the builder asks about one missing or disputed portal fact",
    ...obj({
      schema: constOf("dadi.ask-mapping/1"), gapId: { type: "string", minLength: 1 }, portalRef: str, actionId: str, sourceRevision: { type: "integer", minimum: 1 },
      kind: { enum: ["missing_fact", "disputed_fact"] }, evidenceRefs: arr({ $ref: "#/$defs/ref" }), observed: str, question: str, neededToClose,
    }, ["gapId", "portalRef", "actionId", "sourceRevision", "kind", "evidenceRefs", "observed", "question", "neededToClose"]),
    $defs: defs,
  },
  "ask-mapping-reply.v1": {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: BASE + "ask-mapping-reply.v1.schema.json",
    title: "ask_mapping reply: same identifiers and one disposition",
    ...obj({
      schema: constOf("dadi.ask-mapping-reply/1"), gapId: str, portalRef: str, actionId: str, sourceRevision: int,
      disposition: { enum: ["resolved", "mapping_confirmed", "unresolved"] },
      resolved: { oneOf: [{ type: "null" }, obj({ decisiveEvidence: arr({ $ref: "#/$defs/ref" }), changedFields: arr(str), newRevision: int,
        checkToRerun: obj({ acceptanceCaseId: str, acceptanceCaseVersion: str, verificationRecord: nstr }) })] },
      mappingConfirmed: { oneOf: [{ type: "null" }, obj({ evidence: arr({ $ref: "#/$defs/ref" }), facts: arr({ $ref: "#/$defs/fact" }), reproduce: str })] },
      unresolved: { oneOf: [{ type: "null" }, obj({ unknown: str, smallestObservation: str })] },
      gapStatus: { enum: ["open", "awaiting_builder_retest", "closed"] },
    }),
    allOf: [
      { if: { properties: { disposition: constOf("resolved") } }, then: { properties: { resolved: { type: "object" } } } },
      { if: { properties: { disposition: constOf("mapping_confirmed") } }, then: { properties: { mappingConfirmed: { type: "object" } } } },
      { if: { properties: { disposition: constOf("unresolved") } }, then: { properties: { unresolved: { type: "object" } } } },
    ],
    $defs: defs,
  },
  "evidence.v1": {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: BASE + "evidence.v1.schema.json",
    title: "DADI evidence item (redacted, content-addressed, portal- and tenant-scoped)",
    ...obj({ schema: constOf("dadi.evidence/1"), portalRef: str, tenant: nstr,
      kind: { enum: ["worker_ui_recording", "authoritative_receipt", "authoritative_readback", "fixture_provenance", "page_load"] },
      description: str, provenance: str, capturedAt: str, facts: arr({ $ref: "#/$defs/fact" }), redacted: { const: true } }),
    $defs: defs,
  },
  "request-template.v1": {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: BASE + "request-template.v1.schema.json",
    title: "DADI cleaned request template ({{name}} placeholders; no cookies or credentials)",
    ...obj({ schema: constOf("dadi.request-template/1"), portalRef: str, method: str, url: str,
      headers: { type: "object", additionalProperties: str }, bodyKind: { enum: ["none", "form", "json"] },
      body: { type: "object", additionalProperties: str },
      source: { oneOf: [{ type: "null" }, obj({ artifact: str, version: nstr, pointer: str })] }, redacted: { const: true } }),
    $defs: defs,
  },
};
