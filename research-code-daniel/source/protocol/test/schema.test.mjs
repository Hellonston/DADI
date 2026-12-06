import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { canonical } from "../src/canonical.mjs";
import { createSchemaFiles } from "../scripts/gen-schemas.mjs";
import { CAPABILITIES, METHODS, METHOD_CAPABILITIES, MOBILE_METHODS, MUTATING_METHODS } from "../src/methods.mjs";
import { validateEnvelope, validateParams, validateResult } from "../src/envelope.mjs";
import { RECORD_SCHEMAS, RECORD_NAMES, validateRecord } from "../src/records.mjs";
import { validateJsonSchema } from "../src/schema.mjs";
import { fixture } from "../test-support/fixtures.mjs";

const schemaPath = (name) => fileURLToPath(new URL(`../schema/${name}`, import.meta.url));
const generationVector = JSON.parse(await readFile(fileURLToPath(new URL("../vectors/generation-submission.json", import.meta.url)), "utf8"));

function requestHash(request, referenceHashes) {
  return createHash("sha256").update(canonical({
    projectId: request.projectId,
    kind: request.kind,
    prompt: request.prompt,
    model: request.model,
    params: request.params ?? {},
    references: (request.referenceAssetIds ?? []).map((assetId, index) => ({ assetId, sha256: referenceHashes[index] })),
  })).digest("hex");
}

function assertPreparationWindow(preparation) {
  const lifetime = preparation.expiresAt - preparation.preparedAt;
  assert.ok(lifetime > 0, "preparation expires after it is issued");
  assert.ok(lifetime <= 600_000, "preparation lifetime is at most ten minutes");
}

test("checked-in JSON Schemas match the method and record contracts", async () => {
  const generated = createSchemaFiles();
  assert.equal(generated.size, 2 + RECORD_NAMES.length + 2 * Object.keys(METHODS).length);
  for (const [name, contents] of generated) assert.equal(await readFile(schemaPath(name), "utf8"), contents, name);

  for (const record of RECORD_NAMES) {
    const schema = JSON.parse(await readFile(schemaPath(`records/${record}.schema.json`), "utf8"));
    assert.deepEqual(validateJsonSchema(fixture(RECORD_SCHEMAS[record]), schema), [], `${record} record`);
  }
  for (const [method, definition] of Object.entries(METHODS)) {
    const params = JSON.parse(await readFile(schemaPath(`methods/${method}.params.schema.json`), "utf8"));
    const result = JSON.parse(await readFile(schemaPath(`methods/${method}.result.schema.json`), "utf8"));
    assert.deepEqual(validateJsonSchema(fixture(definition.params), params), [], `${method} params`);
    assert.deepEqual(validateJsonSchema(fixture(definition.result), result), [], `${method} result`);
    assert.doesNotThrow(() => validateParams(method, fixture(definition.params)), `${method} params validator`);
    assert.doesNotThrow(() => validateResult(method, fixture(definition.result)), `${method} result validator`);
  }
  assert.equal(Object.hasOwn(RECORD_SCHEMAS.project.properties, "mode"), false);
  assert.ok(RECORD_NAMES.includes("deviceScope"));
  assert.ok(RECORD_NAMES.includes("mission"));
  assert.ok(RECORD_NAMES.includes("asset"));
  assert.ok(RECORD_NAMES.includes("generation"));
  assert.ok(RECORD_NAMES.includes("timeline"));
  assert.ok(RECORD_NAMES.includes("export"));
  assert.ok(RECORD_NAMES.includes("automation"));
  assert.ok(RECORD_NAMES.includes("appearance"));
  assert.deepEqual(MOBILE_METHODS, Object.keys(METHODS).filter((method) => method !== "device.list"));
  assert.equal(METHODS["device.self"].mobile, true);
  assert.equal(METHODS["device.rename"].mobile, true);
  assert.deepEqual(validateRecord("mission", {
    id: "rev06",
    projectId: "project-1",
    name: "Revision 06",
    status: "running",
    tasks: [{ id: "host", title: "Host daemon", status: "working", round: 2, engine: "codex", deps: [], backlog: ["M19.3"] }],
    updatedAt: 100,
  }), []);
  assert.ok(validateRecord("mission", {
    id: "rev06",
    name: "Revision 06",
    status: "running",
    tasks: [],
    updatedAt: 100,
  }).length > 0);
  assert.ok(validateRecord("mission", {
    id: "rev06",
    name: "Revision 06",
    status: "complete",
    tasks: [],
    updatedAt: 100,
  }).length > 0);
  const snapshot = fixture(METHODS["snapshot.get"].result);
  snapshot.missions = [{ id: "rev06", projectId: "project-1", name: "Revision 06", status: "idle", tasks: [], updatedAt: 100 }];
  assert.doesNotThrow(() => validateResult("snapshot.get", snapshot));
  assert.deepEqual(validateRecord("deviceScope", { projects: ["project-1"] }), []);
  assert.ok(validateRecord("deviceScope", { projects: [""], extra: true }).length > 0);

  const uploadChunk = fixture(METHODS["asset.uploadChunk"].params);
  const invalidB64u = { ...uploadChunk, data: "AB" };
  const uploadChunkSchema = JSON.parse(await readFile(schemaPath("methods/asset.uploadChunk.params.schema.json"), "utf8"));
  assert.throws(() => validateParams("asset.uploadChunk", invalidB64u));
  assert.notDeepEqual(validateJsonSchema(invalidB64u, uploadChunkSchema), []);
});

test("new event topics validate their full §12 records", () => {
  const records = [
    ["mission.changed", "mission"],
    ["asset.changed", "asset"],
    ["generation.changed", "generation"],
    ["timeline.changed", "timeline"],
    ["export.changed", "export"],
    ["appearance.changed", "appearance"],
  ];
  for (const [topic, record] of records) {
    assert.doesNotThrow(() => validateEnvelope({
      v: 1,
      type: "event",
      epoch: "11111111-1111-4111-8111-111111111111",
      seq: 1,
      topic,
      at: 100,
      data: fixture(RECORD_SCHEMAS[record]),
    }), topic);
  }
});

test("generation catalog, preparation, confirmed start, and history fixtures validate", () => {
  assert.doesNotThrow(() => validateResult("generation.catalog", generationVector.catalog));
  assert.doesNotThrow(() => validateParams("generation.prepare", generationVector.imageRequest));
  assert.doesNotThrow(() => validateParams("generation.prepare", generationVector.videoRequest));
  assert.doesNotThrow(() => validateResult("generation.prepare", generationVector.imagePreparation));
  assert.doesNotThrow(() => validateResult("generation.prepare", generationVector.videoPreparation));
  assert.doesNotThrow(() => validateParams("generation.start", generationVector.imageStart));
  assert.doesNotThrow(() => validateParams("generation.start", generationVector.videoStart));
  assert.doesNotThrow(() => validateResult("generation.start", { generation: generationVector.imageGeneration }));
  assert.doesNotThrow(() => validateResult("generation.start", { generation: generationVector.videoGeneration }));
  assert.deepEqual(validateRecord("generation", generationVector.legacyGeneration), []);
  const cachedCatalog = structuredClone(generationVector.catalog);
  cachedCatalog.catalog.fresh = false;
  assert.doesNotThrow(() => validateResult("generation.catalog", cachedCatalog));

  assert.deepEqual(METHOD_CAPABILITIES, {
    "workspace.read": "personal.inbox.v1",
    "workspace.mutate": "personal.inbox.v1",
    "host.read": "host.commands.v1",
    "host.command": "host.commands.v1",
    "generation.list": "generation.v1",
    "generation.catalog": "generation.submit.v1",
    "generation.prepare": "generation.submit.v1",
    "generation.start": "generation.submit.v1",
    "generation.select": "generation.v1",
  });
  assert.ok(CAPABILITIES.includes("generation.v1"));
  assert.ok(CAPABILITIES.includes("generation.submit.v1"));
  assert.equal(generationVector.capabilityPresentation.missingGenerationSubmit, "Not available on this computer yet");
  for (const method of ["generation.prepare", "generation.start", "generation.select"]) {
    assert.ok(MUTATING_METHODS.includes(method), `${method} requires envelope idem`);
  }
  for (const method of ["generation.catalog", "generation.prepare", "generation.start"]) {
    assert.ok(MOBILE_METHODS.includes(method), `${method} is in the mobile method allowlist`);
  }

  const imagePreparation = generationVector.imagePreparation.preparation;
  const videoPreparation = generationVector.videoPreparation.preparation;
  assertPreparationWindow(imagePreparation);
  assertPreparationWindow(videoPreparation);
  assert.equal(imagePreparation.requestHash, requestHash(generationVector.imageRequest, ["a".repeat(64)]));
  assert.equal(videoPreparation.requestHash, requestHash(generationVector.videoRequest, []));
  assert.equal(imagePreparation.projectId, generationVector.imageRequest.projectId);
  assert.equal(videoPreparation.projectId, generationVector.videoRequest.projectId);
  assert.equal(imagePreparation.estimate.credits, 12);
  assert.equal(videoPreparation.estimate.credits, null, "unknown credits stay unknown");
  assert.equal(imagePreparation.sample, true);
  assert.equal(videoPreparation.sample, true, "Magnific-backed fixtures retain sample provenance");
  assert.equal(generationVector.catalog.catalog.sample, true, "fixture catalogs are marked as samples");
  assert.equal(generationVector.videoGeneration.sample, true);
  assert.deepEqual(generationVector.videoStart, { ...generationVector.videoRequest, preparationId: videoPreparation.id });
  assert.deepEqual(generationVector.imageStart, { ...generationVector.imageRequest, preparationId: imagePreparation.id });

  for (const error of Object.values(generationVector.errors)) assert.doesNotThrow(() => validateEnvelope(error));
  assert.deepEqual(Object.fromEntries(Object.entries(generationVector.errors).map(([key, response]) => [key, response.error.data.reason])), {
    desktopNotRunning: "desktop_not_running",
    connectorUnavailable: "connector_unavailable",
    confirmationRequired: "confirmation_required",
    preparationExpired: "preparation_expired",
    accountChanged: "account_changed",
    estimateChanged: "estimate_changed",
    referenceRejected: "reference_rejected",
    referenceChanged: "reference_changed",
    unknownEstimateWithAllowance: "estimate_unknown",
    creditAllowanceExceeded: "credit_allowance_exceeded",
    modelUnavailable: "model_unavailable",
    preparationMismatch: "preparation_mismatch",
    idempotencyMismatch: "idempotency_mismatch",
  });
  const prepareEnvelope = {
    v: 1,
    id: "00000000000000000000000073",
    type: "request",
    method: "generation.prepare",
    params: generationVector.imageRequest,
    idem: "00000000000000000000000074",
  };
  assert.doesNotThrow(() => validateEnvelope(prepareEnvelope));
  const prepareWithoutIdem = { ...prepareEnvelope };
  delete prepareWithoutIdem.idem;
  assert.throws(() => validateEnvelope(prepareWithoutIdem));
  const startEnvelope = {
    ...prepareEnvelope,
    id: "00000000000000000000000076",
    method: "generation.start",
    params: generationVector.imageStart,
    idem: "00000000000000000000000077",
  };
  assert.doesNotThrow(() => validateEnvelope(startEnvelope));
  const startWithoutIdem = { ...startEnvelope };
  delete startWithoutIdem.idem;
  assert.throws(() => validateEnvelope(startWithoutIdem));
  const catalogEnvelope = {
    v: 1,
    id: "00000000000000000000000075",
    type: "request",
    method: "generation.catalog",
    params: { projectId: "project-1" },
  };
  assert.doesNotThrow(() => validateEnvelope(catalogEnvelope));

  assert.deepEqual(generationVector.retryContract.identity, ["deviceId", "idem"]);
  assert.equal(generationVector.retryContract.committedReplayAfterPreparationExpiry, "same_generation");
  assert.equal(generationVector.retryContract.sameKeyDifferentParams, "idempotencyMismatch");
  const nativeKeyHash = createHash("sha256").update(canonical({
    deviceId: generationVector.retryContract.deviceId,
    idem: generationVector.retryContract.startIdem,
  })).digest("hex");
  assert.equal(generationVector.retryContract.nativeJobKey, `link:${nativeKeyHash}`);
  assert.ok(generationVector.retryContract.replayAt > generationVector.retryContract.expiresAt);
  assert.equal(generationVector.retryContract.expectedGenerationId, generationVector.imageGeneration.id);
  assert.deepEqual(generationVector.retryContract.uncertainAcceptanceStates, ["reconciling", "acceptance_unknown"]);
  assert.equal(generationVector.retryContract.uncertainAcceptanceSubmitsAgain, false);

  const referenceSources = generationVector.controlInputs.prepare.references.map((reference) => reference.source);
  assert.deepEqual(referenceSources, ["desktop_asset", "finalized_host_upload"]);
  assert.equal(typeof generationVector.controlInputs.prepare.references[1].path, "string");
  for (const request of [generationVector.imageRequest, generationVector.videoRequest]) {
    assert.equal(Object.hasOwn(request, "path"), false);
    assert.equal(Object.hasOwn(request, "projectPath"), false);
  }
});

test("legacy generation.start without preparation reaches the structured confirmation error", () => {
  const request = generationVector.legacyStartRequest;
  const response = generationVector.errors.confirmationRequired;
  assert.doesNotThrow(() => validateEnvelope(request));
  assert.doesNotThrow(() => validateParams("generation.start", request.params));
  assert.doesNotThrow(() => validateEnvelope(response));
  assert.equal(response.id, request.id);
  assert.equal(response.error.code, "unavailable");
  assert.equal(response.error.data.reason, "confirmation_required");
});

test("generation methods reject malformed and unsafe inputs", () => {
  const badRequests = [
    { ...generationVector.imageRequest, kind: "audio" },
    { ...generationVector.imageRequest, prompt: "" },
    { ...generationVector.imageRequest, prompt: "   " },
    { ...generationVector.imageRequest, prompt: "x".repeat(20_001) },
    { ...generationVector.imageRequest, model: "  " },
    { ...generationVector.imageRequest, model: "m".repeat(129) },
    { ...generationVector.imageRequest, referenceAssetIds: Array.from({ length: 17 }, (_, index) => `asset-${index}`) },
    { ...generationVector.imageRequest, referenceAssetIds: ["asset-1", "asset-1"] },
    { ...generationVector.imageRequest, referenceAssetIds: ["/tmp/reference.png"] },
    { ...generationVector.imageRequest, params: { client_ref: "caller-controlled" } },
    { ...generationVector.imageRequest, params: { folder_id: "caller-controlled" } },
    { ...generationVector.imageRequest, params: { api_key: "secret" } },
    { ...generationVector.imageRequest, projectPath: "/private/path" },
    { ...generationVector.imageRequest, sample: true },
  ];
  for (const request of badRequests) assert.throws(() => validateParams("generation.prepare", request));

  const badStart = { ...generationVector.imageStart, preparationId: "prepare/../../job" };
  assert.throws(() => validateParams("generation.start", badStart));

  const malformedPreparation = structuredClone(generationVector.imagePreparation);
  malformedPreparation.preparation.id = "not-a-ulid";
  assert.throws(() => validateResult("generation.prepare", malformedPreparation));
  const malformedHash = structuredClone(generationVector.imagePreparation);
  malformedHash.preparation.requestHash = "A".repeat(64);
  assert.throws(() => validateResult("generation.prepare", malformedHash));
  const negativeEstimate = structuredClone(generationVector.imagePreparation);
  negativeEstimate.preparation.estimate.credits = -1;
  assert.throws(() => validateResult("generation.prepare", negativeEstimate));
  const missingEstimate = structuredClone(generationVector.videoPreparation);
  delete missingEstimate.preparation.estimate.credits;
  assert.throws(() => validateResult("generation.prepare", missingEstimate));
  const overlongPreparation = structuredClone(generationVector.imagePreparation);
  overlongPreparation.preparation.expiresAt = overlongPreparation.preparation.preparedAt + 600_001;
  assert.throws(() => assertPreparationWindow(overlongPreparation.preparation));

  const unsafeCatalog = structuredClone(generationVector.catalog);
  unsafeCatalog.catalog.models[0].params.push({ name: "client_ref", kind: "string", required: false });
  assert.throws(() => validateResult("generation.catalog", unsafeCatalog));
  const credentialCatalog = structuredClone(generationVector.catalog);
  credentialCatalog.catalog.models[0].credentials = { token: "not-for-mobile" };
  assert.throws(() => validateResult("generation.catalog", credentialCatalog));
  const credentialParameter = structuredClone(generationVector.catalog);
  credentialParameter.catalog.models[0].params.push({ name: "api_key", kind: "string", required: false });
  assert.throws(() => validateResult("generation.catalog", credentialParameter));
  const unsupportedCatalogKind = structuredClone(generationVector.catalog);
  unsupportedCatalogKind.catalog.models[0].kind = "audio";
  assert.throws(() => validateResult("generation.catalog", unsupportedCatalogKind));
  const malformedGeneration = structuredClone(generationVector.imageGeneration);
  malformedGeneration.sample = false;
  assert.ok(validateRecord("generation", malformedGeneration).length > 0);
  const mismatch = generationVector.errors.preparationMismatch;
  assert.doesNotThrow(() => validateEnvelope(mismatch));
  assert.equal(mismatch.error.data.reason, "preparation_mismatch");
  const overfullParams = { ...generationVector.imageRequest, params: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`p${index}`, index])) };
  assert.throws(() => validateParams("generation.prepare", overfullParams));
  const longParameterName = { ...generationVector.imageRequest, params: { ["p".repeat(129)]: 1 } };
  assert.throws(() => validateParams("generation.prepare", longParameterName));
  const overfullCatalog = structuredClone(generationVector.catalog);
  overfullCatalog.catalog.models = Array.from({ length: 257 }, (_, index) => ({ id: `model-${index}`, kind: "image", params: [] }));
  assert.throws(() => validateResult("generation.catalog", overfullCatalog));
  const overfullModelParams = structuredClone(generationVector.catalog);
  overfullModelParams.catalog.models[0].params = Array.from({ length: 65 }, (_, index) => ({ name: `p${index}`, kind: "string", required: false }));
  assert.throws(() => validateResult("generation.catalog", overfullModelParams));
  const overfullValues = structuredClone(generationVector.catalog);
  overfullValues.catalog.models[0].params[0].values = Array.from({ length: 257 }, (_, index) => `value-${index}`);
  assert.throws(() => validateResult("generation.catalog", overfullValues));
  assert.ok(validateJsonSchema([{ a: 1, b: 2 }, { b: 2, a: 1 }], { type: "array", uniqueItems: true }).length > 0);
});

test("validateEnvelope and the checked-in envelope schema reject malformed requests", async () => {
  const envelopeSchema = JSON.parse(await readFile(schemaPath("envelope.schema.json"), "utf8"));
  const valid = {
    v: 1,
    id: "00000000000000000000000001",
    type: "request",
    method: "session.cancel",
    params: { sessionId: "session-1" },
    idem: "00000000000000000000000002",
  };
  const missingIdem = { ...valid };
  delete missingIdem.idem;
  const invalid = [missingIdem, { ...valid, trace: "extra field" }, { ...valid, id: "not-a-ulid" }];
  assert.deepEqual(validateJsonSchema(valid, envelopeSchema), []);
  assert.doesNotThrow(() => validateEnvelope(valid));
  for (const envelope of invalid) {
    assert.throws(() => validateEnvelope(envelope));
    assert.notDeepEqual(validateJsonSchema(envelope, envelopeSchema), []);
  }
});


test("host presentation is optional in hello and typed when present", () => {
  const hello = fixture(METHODS["host.hello"].result);
  delete hello.presentation;
  assert.doesNotThrow(() => validateResult("host.hello", hello));
  hello.presentation = { name: "Studio", kind: "cloud", revision: 1 };
  assert.doesNotThrow(() => validateResult("host.hello", hello));
  hello.presentation.kind = "linux";
  assert.throws(() => validateResult("host.hello", hello));
  assert.doesNotThrow(() => validateParams("host.command", { domain: "presentation", action: "update", input: { name: "Studio", kind: "personal", expectedRevision: 1, requestId: "one" } }));
});
