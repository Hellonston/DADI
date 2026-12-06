import { RECORD_SCHEMAS } from "./records.mjs";
import { deepFreeze } from "./schema.mjs";
import { WORKSPACE_METHODS } from "./workspace.mjs";
import { hostRequestSchema } from "./host-commands.mjs";

const string = { type: "string" };
const nonEmpty = { type: "string", minLength: 1 };
const timestamp = { type: "integer", minimum: 0 };
const sequence = { type: "integer", minimum: 0 };
const id = nonEmpty;
const b64u = { type: "string", pattern: "^(?:[A-Za-z0-9_-]{4})*(?:(?:[A-Za-z0-9_-][AQgw])|(?:[A-Za-z0-9_-]{2}[AEIMQUYcgkosw048]))?$" };
const sha256 = { type: "string", pattern: "^[a-f0-9]{64}$" };
const ulid = { type: "string", pattern: "^[0-7][0-9A-HJKMNP-TV-Z]{25}$" };
const generationAssetId = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_-]+$" };
const assetKind = { enum: ["image", "video", "audio", "document", "export"] };
const recordList = (name) => ({ type: "array", items: RECORD_SCHEMAS[name] });

function object(properties = {}, required = Object.keys(properties), additionalProperties = false) {
  return { type: "object", required, properties, additionalProperties };
}

function array(items = string, options = {}) {
  return { type: "array", items, ...options };
}

const empty = object();
const projects = recordList("project");
const sessions = recordList("session");
const workers = recordList("worker");
const runs = recordList("run");
const approvals = recordList("approval");
const missions = recordList("mission");
const usage = object({ providers: recordList("usageProvider") });
const assets = recordList("asset");
const generations = recordList("generation");
const timeline = RECORD_SCHEMAS.timeline;
const exportRecord = RECORD_SCHEMAS.export;
const automations = recordList("automation");
const changesFile = object({
  path: nonEmpty,
  status: { enum: ["added", "modified", "deleted", "renamed", "copied", "type_changed", "unmerged"] },
  additions: sequence,
  deletions: sequence,
});
const generationParamName = { type: "string", minLength: 1, maxLength: 128, pattern: "^(?!(?:client_ref|folder_id|api_key|access_token|refresh_token|password|credential|credentials|authorization|token|secret)$).+$" };
const generationParams = {
  type: "object",
  maxProperties: 64,
  propertyNames: generationParamName,
  additionalProperties: true,
};
const generationRequest = {
  projectId: id,
  kind: { enum: ["image", "video"] },
  prompt: { type: "string", minLength: 1, maxLength: 20000, pattern: "\\S" },
  model: { type: "string", minLength: 1, maxLength: 128, pattern: "\\S" },
  referenceAssetIds: array(generationAssetId, { maxItems: 16, uniqueItems: true }),
  handoffId: generationAssetId,
  params: generationParams,
};
const generationRequestRequired = ["projectId", "kind", "prompt", "model"];
const generationEstimate = {
  type: "object",
  required: ["credits"],
  properties: {
    credits: { anyOf: [{ type: "number", minimum: 0 }, { type: "null" }] },
    durationMs: { type: "integer", minimum: 0 },
  },
  additionalProperties: false,
};
const generationParameter = {
  type: "object",
  required: ["name", "kind", "required"],
  properties: {
    name: generationParamName,
    kind: { type: "string", maxLength: 32 },
    values: array({ type: "string" }, { maxItems: 256 }),
    required: { type: "boolean" },
    default: true,
  },
  additionalProperties: false,
};
const generationCatalogResult = object({
  catalog: object({
    fetchedAt: timestamp,
    fresh: { type: "boolean" },
    sample: { const: true },
    models: array(object({
      id: { type: "string", minLength: 1, maxLength: 128 },
      kind: { enum: ["image", "video"] },
      params: array(generationParameter, { maxItems: 64 }),
    }), { maxItems: 256 }),
  }, ["fetchedAt", "fresh", "models"]),
});
const generationPreparationResult = object({
  preparation: object({
    id: ulid,
    projectId: id,
    requestHash: sha256,
    estimate: generationEstimate,
    preparedAt: timestamp,
    expiresAt: timestamp,
    sample: { const: true },
  }, ["id", "projectId", "requestHash", "estimate", "preparedAt", "expiresAt"]),
});

export const METHODS = deepFreeze({
  ...WORKSPACE_METHODS,
  "host.read": { mutating: false, mobile: true, capability: "host.commands.v1", params: hostRequestSchema(false), result: { oneOf: [object({ value: true }), object({ transfer: object({ streamId: id, byteLength: { type: "integer", minimum: 1, maximum: 8388608 }, sha256 }) })] } },
  "host.command": { mutating: true, mobile: true, capability: "host.commands.v1", params: hostRequestSchema(true), result: object({ value: true }) },
  "host.hello": {
    mutating: false,
    mobile: true,
    params: object({
      client: object({ app: nonEmpty, version: nonEmpty, platform: nonEmpty }),
      protocol: { const: 1 },
      capabilities: array(),
    }),
    result: object({
      hostId: { type: "string", minLength: 16, maxLength: 16, pattern: "^[A-Za-z0-9_-]{16}$" },
      hostName: string,
      protocol: { const: 1 },
      minClientProtocol: { type: "integer", minimum: 1 },
      capabilities: array(),
      epoch: { type: "string", format: "uuid" },
      seq: sequence,
      time: timestamp,
      presentation: object({ name: { type: "string", minLength: 1, maxLength: 256 }, kind: { enum: ["cloud", "personal", "unknown"] }, revision: { type: "integer", minimum: 1 } }),
    }, ["hostId", "hostName", "protocol", "minClientProtocol", "capabilities", "epoch", "seq", "time"]),
  },
  "snapshot.get": {
    mutating: false,
    mobile: true,
    params: empty,
    result: object({ epoch: { type: "string", format: "uuid" }, seq: sequence, projects, sessions, workers, runs, approvals, missions, usage: { type: "object" } }),
  },
  "events.subscribe": {
    mutating: false,
    mobile: true,
    params: object({ epoch: { type: "string", format: "uuid" }, afterSeq: sequence }),
    result: object({ epoch: { type: "string", format: "uuid" }, replayed: sequence, snapshotRequired: { type: "boolean" } }),
  },
  "events.unsubscribe": { mutating: false, mobile: true, params: empty, result: empty },
  "project.list": { mutating: false, mobile: true, params: empty, result: object({ projects }) },
  "project.create": {
    mutating: true,
    mobile: true,
    params: object({
      name: { type: "string", minLength: 1, maxLength: 256 },
      source: {
        oneOf: [
          object({ kind: { const: "empty" } }),
          object({ kind: { const: "folder" }, path: nonEmpty }),
          object({ kind: { const: "clone" }, url: nonEmpty }),
        ],
      },
    }),
    result: object({ project: RECORD_SCHEMAS.project }),
  },
  "session.list": { mutating: false, mobile: true, params: object({ projectId: id }), result: object({ sessions }) },
  "session.history": {
    mutating: false,
    mobile: true,
    params: object({ sessionId: id, before: nonEmpty, limit: { type: "integer", minimum: 1 } }, ["sessionId"]),
    result: object({ messages: recordList("message"), hasMore: { type: "boolean" } }),
  },
  "session.create": {
    mutating: true,
    mobile: true,
    params: object({ projectId: id, mode: { enum: ["action", "creative"] }, title: string }, ["projectId", "mode"]),
    result: object({ session: RECORD_SCHEMAS.session }),
  },
  "session.send": {
    mutating: true,
    mobile: true,
    params: object({
      sessionId: id,
      text: { type: "string", minLength: 1 },
      revision: sequence,
      attachments: array(id),
      options: object({ model: nonEmpty, engine: nonEmpty, effort: nonEmpty, reasoning: nonEmpty, access: nonEmpty, permissionMode: nonEmpty }, []),
    }, ["sessionId", "text", "revision"]),
    result: object({ accepted: { const: true }, messageId: id }),
  },
  "session.permissions.set": {
    mutating: true,
    mobile: true,
    params: object({ sessionId: id, permissionMode: nonEmpty }),
    result: object({ permissionMode: nonEmpty }),
  },
  "session.cancel": { mutating: true, mobile: true, params: object({ sessionId: id }), result: object({ cancelled: { type: "boolean" } }) },
  "worker.list": { mutating: false, mobile: true, params: object({ projectId: id }, []), result: object({ workers }) },
  "worker.message": {
    mutating: true,
    mobile: true,
    params: object({ workerId: id, text: { type: "string", minLength: 1 } }),
    result: object({ accepted: { type: "boolean" } }),
  },
  "worker.stop": { mutating: true, mobile: true, params: object({ workerId: id }), result: object({ stopped: { type: "boolean" } }) },
  "run.list": { mutating: false, mobile: true, params: object({ projectId: id }, []), result: object({ runs }) },
  "run.cancel": { mutating: true, mobile: true, params: object({ runId: id }), result: object({ cancelled: { type: "boolean" } }) },
  "approval.list": { mutating: false, mobile: true, params: object({ projectId: id }, []), result: object({ approvals }) },
  "approval.respond": {
    mutating: true,
    mobile: true,
    params: object({
      approvalId: id,
      actionHash: nonEmpty,
      revision: sequence,
      nonce: nonEmpty,
      decision: { enum: ["approve", "deny"] },
      note: string,
    }, ["approvalId", "actionHash", "revision", "nonce", "decision"]),
    result: object({ resolved: { type: "boolean" } }),
  },
  "usage.summary": { mutating: false, mobile: true, params: empty, result: usage },
  "stream.subscribe": {
    mutating: false,
    mobile: true,
    params: object({ streamId: id, fromOffset: sequence }),
    result: object({ streamId: id, offset: sequence, truncated: { type: "boolean" } }, ["streamId", "offset"]),
  },
  "stream.unsubscribe": { mutating: false, mobile: true, params: object({ streamId: id }), result: empty },
  "device.list": { mutating: false, mobile: false, params: empty, result: object({ devices: recordList("device") }) },
  "device.self": { mutating: false, mobile: true, params: empty, result: object({ device: RECORD_SCHEMAS.device }) },
  "device.rename": {
    mutating: true,
    mobile: true,
    params: object({ name: { type: "string", minLength: 1, maxLength: 80 } }),
    result: object({ device: RECORD_SCHEMAS.device }),
  },
  "notifications.register": {
    mutating: true,
    mobile: true,
    params: object({ apnsToken: nonEmpty, environment: { enum: ["sandbox", "production"] }, categories: object({ sessions: { type: "boolean" }, missions: { type: "boolean" } }, []) }, ["apnsToken", "environment"]),
    result: object({ ok: { type: "boolean" } }),
  },
  "asset.uploadBegin": {
    mutating: true,
    mobile: true,
    params: object({ projectId: id, name: nonEmpty, mime: nonEmpty, size: sequence, sha256 }),
    result: object({ uploadId: id, chunkSize: { type: "integer", minimum: 1, maximum: 524288 }, receivedBytes: sequence }),
  },
  "asset.uploadChunk": {
    mutating: true,
    mobile: true,
    params: object({ uploadId: id, offset: sequence, data: { ...b64u, minLength: 1, maxLength: 699051 } }),
    result: object({ receivedBytes: sequence }),
  },
  "asset.uploadFinish": {
    mutating: true,
    mobile: true,
    params: object({ uploadId: id }),
    result: object({ asset: RECORD_SCHEMAS.asset }),
  },
  "asset.list": {
    mutating: false,
    mobile: true,
    params: object({ projectId: id, kind: assetKind }, ["projectId"]),
    result: object({ assets }),
  },
  "asset.get": { mutating: false, mobile: true, params: object({ assetId: id }), result: object({ asset: RECORD_SCHEMAS.asset }) },
  "asset.read": {
    mutating: false,
    mobile: true,
    params: object({ assetId: id, offset: sequence, length: { type: "integer", minimum: 1, maximum: 524288 } }),
    result: object({ data: b64u, eof: { type: "boolean" } }),
  },
  "generation.list": { mutating: false, mobile: true, capability: "generation.v1", params: object({ projectId: id }), result: object({ generations }) },
  "generation.catalog": {
    mutating: false,
    mobile: true,
    capability: "generation.submit.v1",
    params: object({ projectId: id }),
    result: generationCatalogResult,
  },
  "generation.prepare": {
    mutating: true,
    mobile: true,
    capability: "generation.submit.v1",
    params: object(generationRequest, generationRequestRequired),
    result: generationPreparationResult,
  },
  "generation.start": {
    mutating: true,
    mobile: true,
    capability: "generation.submit.v1",
    params: object({ ...generationRequest, preparationId: ulid, submissionId: ulid }, generationRequestRequired),
    result: object({ generation: RECORD_SCHEMAS.generation }),
  },
  "generation.select": {
    mutating: true,
    mobile: true,
    capability: "generation.v1",
    params: object({ generationId: id, takeId: id }),
    result: object({ generation: RECORD_SCHEMAS.generation }),
  },
  "timeline.get": { mutating: false, mobile: true, params: object({ projectId: id }), result: object({ timeline }) },
  "timeline.place": {
    mutating: true,
    mobile: true,
    params: object({ timelineId: id, revision: sequence, assetId: id, trackId: id, startMs: sequence }),
    result: object({ timeline }),
  },
  "timeline.captionEdit": {
    mutating: true,
    mobile: true,
    params: {
      ...object({
        timelineId: id,
        revision: sequence,
        captionId: id,
        text: string,
        startMs: sequence,
        endMs: sequence,
        styleId: id,
      }, ["timelineId", "revision", "captionId"]),
      minProperties: 4,
    },
    result: object({ timeline }),
  },
  "export.start": {
    mutating: true,
    mobile: true,
    params: object({ timelineId: id, revision: sequence, preset: nonEmpty }),
    result: object({ export: RECORD_SCHEMAS.export }),
  },
  "changes.summary": {
    mutating: false,
    mobile: true,
    params: object({ projectId: id, sessionId: id }, ["projectId"]),
    result: object({ base: nonEmpty, head: nonEmpty, files: array(changesFile) }),
  },
  "changes.fileDiff": {
    mutating: false,
    mobile: true,
    params: object({ projectId: id, path: nonEmpty, sessionId: id }, ["projectId", "path"]),
    result: object({
      path: nonEmpty,
      hunks: array(object({
        header: nonEmpty,
        lines: array(object({ kind: { enum: ["+", "-", " "] }, text: string })),
      })),
      truncated: { type: "boolean" },
    }),
  },
  "automation.list": {
    mutating: false,
    mobile: true,
    params: object({ projectId: id }, []),
    result: object({ automations }),
  },
  "automation.setEnabled": {
    mutating: true,
    mobile: true,
    params: object({ automationId: id, enabled: { type: "boolean" } }),
    result: object({ automation: RECORD_SCHEMAS.automation }),
  },
  "appearance.get": {
    mutating: false,
    mobile: true,
    params: object({ projectId: id }),
    result: object({ appearance: RECORD_SCHEMAS.appearance }),
  },
});

export const METHOD_NAMES = Object.freeze(Object.keys(METHODS));
export const MOBILE_METHODS = Object.freeze(METHOD_NAMES.filter((name) => METHODS[name].mobile));
export const MUTATING_METHODS = Object.freeze(METHOD_NAMES.filter((name) => METHODS[name].mutating));
export const METHOD_CAPABILITIES = Object.freeze(Object.fromEntries(
  METHOD_NAMES.filter((name) => METHODS[name].capability).map((name) => [name, METHODS[name].capability]),
));

export const ERROR_CODES = Object.freeze([
  "unauthorized",
  "forbidden_method",
  "forbidden_project",
  "invalid_params",
  "not_found",
  "stale_revision",
  "conflict",
  "expired",
  "idempotency_mismatch",
  "unavailable",
  "rate_limited",
  "internal",
  "options_locked",
  "permissions_locked",
  "app_not_running",
  "session_unavailable",
]);

export const EVENT_TOPICS = Object.freeze([
  "project.changed",
  "session.changed",
  "session.message",
  "worker.changed",
  "run.changed",
  "approval.requested",
  "approval.resolved",
  "usage.changed",
  "device.paired",
  "device.revoked",
  "mission.changed",
  "asset.changed",
  "generation.changed",
  "timeline.changed",
  "export.changed",
  "appearance.changed",
]);

export const CAPABILITIES = Object.freeze([
  "personal.models.v1",
  "personal.inbox.v1",
  "creator.workspace.v1",
  "host.commands.v1",
  "link.events.v1",
  "link.streams.v1",
  "project.create.v1",
  "session.send.v1",
  "session.options.permissions-only.v1",
  "worker.control.v1",
  "approval.respond.v1",
  "usage.summary.v1",
  "push.apns.v1",
  "device.scope.v1",
  "device.self.v1",
  "mission.v1",
  "asset.upload.v1",
  "generation.v1",
  "generation.submit.v1",
  "timeline.v1",
  "export.v1",
  "changes.v1",
  "automation.v1",
  "appearance.v1",
]);
