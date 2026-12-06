import { requireWorkspaceDevice } from "./mobile-workspace.mjs";
import { TextDecoder } from "node:util";
import { ulid } from "../../protocol/src/ulid.mjs";
import { ERROR_CODES, METHODS } from "../../protocol/src/methods.mjs";
import { validateParams } from "../../protocol/src/envelope.mjs";
import { publicDevice, scopeIncludes } from "./devices.mjs";
import { changesSummary, fileDiff } from "./changes.mjs";
import { publicAsset } from "./assets.mjs";
import { projectAppearance } from "./appearance.mjs";
import { referenceRejected, validateHostResult } from "./generation-submit.mjs";
import { readResponse } from "./read-response.mjs";

const CAPABILITIES = Object.freeze([
  "link.events.v1",
  "link.streams.v1",
  "project.create.v1",
  "session.send.v1",
  "session.options.permissions-only.v1",
  "worker.control.v1",
  "usage.summary.v1",
  "push.apns.v1",
  "device.scope.v1",
  "device.self.v1",
  "mission.v1",
  "asset.upload.v1",
  "changes.v1",
  "automation.v1",
  "appearance.v1",
]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const STABLE_ERROR_MESSAGES = Object.freeze({
  options_locked: "Model, engine, and reasoning are managed by Harness on your computer.",
  permissions_locked: "That permission mode is unavailable for this session.",
  app_not_running: "Open Harness on your Mac to send messages",
  session_unavailable: "This session is unavailable. Try again when Harness is open on your Mac.",
  internal: "The computer could not complete this request.",
});
const GENERATION_ERROR_MESSAGES = Object.freeze({
  desktop_not_running: "The desktop app is not running.",
  connector_unavailable: "Generation is not available for this project yet.",
  confirmation_required: "Prepare and confirm this request before starting it.",
  preparation_expired: "This generation preparation expired. Prepare and confirm the request again.",
  account_changed: "The connected generation account changed. Prepare and confirm again.",
  estimate_changed: "The generation estimate changed. Prepare and confirm again.",
  reference_rejected: "A reference is missing, outside this project, or unsupported by the selected model.",
  reference_changed: "A reference changed after preparation. Prepare and confirm again.",
  estimate_unknown: "The configured credit allowance cannot be checked because the estimate is unknown.",
  credit_allowance_exceeded: "The generation estimate exceeds the configured project allowance.",
  model_unavailable: "The selected model is not in the current discovered catalog.",
  preparation_mismatch: "The request changed after preparation. Prepare and confirm again.",
  idempotency_mismatch: "This idempotency key was used for a different request.",
  capability_unavailable: "Not available on this computer yet.",
  native_response_invalid: "The desktop returned an invalid generation response.",
});
const GENERATION_REASON_FIELDS = Object.freeze({
  preparation_expired: ["expiresAt"],
  estimate_changed: ["preparedEstimate", "currentEstimate"],
  reference_rejected: ["assetId"],
  reference_changed: ["assetId"],
  credit_allowance_exceeded: ["remaining"],
});

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

export function errorResponse(error) {
  const rawMessage = error instanceof Error ? error.message : String(error ?? "host request failed");
  if (error?.detail !== undefined) {
    console.error("Harness Link provider request failed:", error.detail);
  }
  if (/orca|process_(?:failed|timeout|start_failed)|exited with status/i.test(rawMessage)) {
    if (error?.detail === undefined) {
      console.error("Harness Link provider request failed:", rawMessage);
    }
    return { code: "session_unavailable", message: STABLE_ERROR_MESSAGES.session_unavailable };
  }
  const code = ERROR_CODES.includes(error?.code) ? error.code : "session_unavailable";
  if (!ERROR_CODES.includes(error?.code) && error?.detail === undefined) {
    console.error("Harness Link request failed:", error?.detail ?? rawMessage);
  }
  const reason = typeof error?.data?.reason === "string" ? error.data.reason : null;
  const data = reason && GENERATION_ERROR_MESSAGES[reason]
    ? publicGenerationErrorData(reason, error.data)
    : error?.data;
  return {
    code,
    message: GENERATION_ERROR_MESSAGES[reason] ?? STABLE_ERROR_MESSAGES[code] ?? rawMessage,
    ...(data === undefined ? {} : { data }),
  };
}

function publicGenerationErrorData(reason, data) {
  const fields = GENERATION_REASON_FIELDS[reason] ?? [];
  const safe = { reason };
  for (const field of fields) {
    const value = data[field];
    if (field === "assetId" && typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value)) safe[field] = value;
    if (field === "expiresAt" && Number.isSafeInteger(value) && value >= 0) safe[field] = value;
    if (field === "remaining" && typeof value === "number" && Number.isFinite(value) && value >= 0) safe[field] = value;
    if (["preparedEstimate", "currentEstimate"].includes(field) && value && typeof value === "object") {
      const estimate = {};
      if (value.credits === null || (typeof value.credits === "number" && Number.isFinite(value.credits) && value.credits >= 0)) estimate.credits = value.credits;
      if (Number.isSafeInteger(value.durationMs) && value.durationMs >= 0) estimate.durationMs = value.durationMs;
      if ("credits" in estimate) safe[field] = estimate;
    }
  }
  return safe;
}

function fail(code, message, data) {
  throw new RpcError(code, message, data);
}

async function refreshAfterCancellation(context) {
  try {
    await context.refresh?.();
  } catch (error) {
    console.error("Harness session refresh failed:", error?.detail ?? error?.message ?? error);
  }
}

function deviceCanSee(device, projectId) {
  return scopeIncludes(device.scope, projectId);
}

function requireProjectScope(device, projectId) {
  if (!deviceCanSee(device, projectId)) fail("forbidden_project", "project is outside this device's scope");
}

function scoped(records, device) {
  return records.filter((record) => deviceCanSee(device, record.projectId ?? record.id));
}

function responseEnvelope(id, response) {
  return response.ok
    ? { v: 1, id, type: "response", ok: true, result: response.result }
    : { v: 1, id, type: "response", ok: false, error: response.error };
}

function unsupported(method) {
  fail("unavailable", `${method} is not available on this host`, { reason: "capability_unavailable" });
}

// Uploaded assets first, then generated takes from the desktop asset store.
async function resolveAsset(context, assetId, device) {
  try {
    const asset = context.assets.get(assetId);
    requireProjectScope(device, asset.projectId);
    return { asset: publicAsset(asset), filePath: context.assets.files.get(assetId) };
  } catch (error) {
    if (error.code !== "not_found" || !context.generations) throw error;
  }
  const found = await context.generations.asset(assetId);
  if (!found) fail("not_found", "asset was not found");
  requireProjectScope(device, found.asset.projectId);
  return found;
}

async function resolveGenerationReference(context, project, assetId, device) {
  let found;
  try {
    found = await resolveAsset(context, assetId, device);
  } catch (error) {
    if (error.code === "not_found") throw referenceRejected(assetId);
    throw error;
  }
  if (found.asset.projectId !== project.id) throw referenceRejected(assetId);
  const resolved = context.assets.has?.(assetId)
    ? await context.assets.generationReference(assetId)
    : await context.generations.reference(assetId, (projectId) => deviceCanSee(device, projectId));
  if (!resolved || resolved.projectId !== project.id) throw referenceRejected(assetId);
  return resolved;
}

function findGenerationProject(context, projectId, device, { needsPath = false } = {}) {
  const project = context.state.projects.find((entry) => entry.id === projectId);
  if (!project) fail("not_found", "project was not found");
  requireProjectScope(device, projectId);
  if (needsPath && !project.path) fail("unavailable", "Generation is not available for this project yet.", { reason: "connector_unavailable" });
  return project;
}

function assetForMethod(context, assetId, device) {
  const asset = context.assets.get(assetId);
  requireProjectScope(device, asset.projectId);
  return asset;
}

function findSession(context, sessionId, device) {
  const session = context.state.sessions.find((entry) => entry.id === sessionId);
  if (!session) fail("not_found", "session was not found");
  requireProjectScope(device, session.projectId);
  return session;
}

function findWorker(context, workerId, device) {
  const worker = context.state.workers.find((entry) => entry.id === workerId);
  if (!worker) fail("not_found", "worker was not found");
  requireProjectScope(device, worker.projectId);
  return worker;
}

function findAutomation(context, automationId, device) {
  const automation = context.state.automations.find((entry) => entry.id === automationId);
  if (!automation) fail("not_found", "automation was not found");
  requireProjectScope(device, automation.projectId);
  return automation;
}

async function changePermissionMode(context, session, permissionMode) {
  if (!session.permissionModes?.includes(permissionMode)) {
    fail("permissions_locked", "That permission mode is unavailable for this session.");
  }
  if (!context.monocode?.owns(session.id)) {
    if (context.durableWorkers?.owns(session.id)) return;
    fail("app_not_running", STABLE_ERROR_MESSAGES.app_not_running);
  }
  await context.monocode.setPermissionMode(session.id, permissionMode);
  void context.boostApp?.();
  await context.publish("sessions", "session.changed", {
    ...session,
    permissionMode,
    appAvailable: true,
    revision: session.revision + 1,
    updatedAt: context.now(),
  });
}

function eventFilter(context, device, event) {
  if (["usage.changed", "device.paired", "device.revoked"].includes(event.topic)) return true;
  const projectId = event.topic === "project.changed"
    ? event.data.id
    : event.data.projectId ?? context.state.sessions.find((session) => session.id === event.data.sessionId)?.projectId;
  return Boolean(projectId) && deviceCanSee(device, projectId);
}

function streamSender(peer, streamId) {
  return async ({ offset, data, truncated = false }) => {
    try {
      const bytes = Buffer.from(data);
      const text = utf8Decoder.decode(bytes);
      await peer.session.send({
        v: 1,
        type: "stream",
        streamId,
        offset,
        data: text,
        eof: false,
        ...(truncated ? { truncated: true } : {}),
      });
    } catch (error) {
      await peer.relay.closePeer(peer.connId, 4408, "stream delivery failed");
      throw error;
    }
  };
}

async function dispatch(context, peer, method, params, request) {
  const { identity, state, eventLog, devices, projects, workers, monocode, dataProvider, usage, approvals, assets, streams, history, publish, now } = context;
  const device = devices.get(peer.deviceId);
  if (!device || device.revokedAt) fail("unauthorized", "device is not paired with this host");

  switch (method) {
    case "host.read":
    case "host.command":
      if (device.access !== "owner" || device.scope?.projects !== "all") fail("forbidden_method", "This device does not have host owner access.");
      if (!context.hostCommands) unsupported(method);
      {
        const result = await context.hostCommands(params, { mutating: method === "host.command", requestKey: `link:${peer.deviceId}:${request.idem}` });
        return method === "host.read" ? readResponse(result.value, peer) : { result };
      }
    case "host.hello": {
      if (params.protocol !== 1) fail("unavailable", "client protocol is not supported", { reason: "client_too_old" });
      await context.syncApprovals?.();
      const position = eventLog.getSnapshotPosition();
      // approval.respond.v1 exists only while a real prompt source does.
      const supported = context.orcaEnabled
        ? CAPABILITIES
        : CAPABILITIES.filter((capability) => !["worker.control.v1", "automation.v1"].includes(capability));
      const capabilities = approvals.available ? [...supported, "approval.respond.v1"] : [...supported];
      if (context.mobileWorkspace) {
        try { requireWorkspaceDevice(device); capabilities.push(...await context.mobileWorkspace.capabilities()); } catch {}
      }
      if (context.hostCommands && device.access === "owner" && device.scope?.projects === "all") capabilities.push("host.commands.v1");
      if (context.durableWorkers?.available() && !capabilities.includes("worker.control.v1")) capabilities.push("worker.control.v1");
      if (context.generations?.available()) capabilities.push("generation.v1");
      if (await context.generationSubmit?.probe(device, (projectId) => deviceCanSee(device, projectId))) {
        capabilities.push("generation.submit.v1");
      }
      const presentation = context.presentation && params.capabilities.includes("host.presentation.v1") ? context.presentation.get() : undefined;
      if (presentation) capabilities.push("host.presentation.v1");
      return { result: { hostId: identity.hostId, hostName: identity.hostName, protocol: 1, minClientProtocol: 1, capabilities, ...position, time: now(), ...(presentation ? { presentation } : {}) } };
    }
    case "workspace.read":
    case "workspace.mutate": {
      requireWorkspaceDevice(device);
      if (!context.mobileWorkspace) unsupported(method);
      return { result: await context.mobileWorkspace.request(params.action, params.input, request.idem) };
    }
    case "snapshot.get":
      return { result: {
        ...eventLog.getSnapshotPosition(),
        projects: scoped(state.projects, device),
        sessions: scoped(state.sessions, device),
        workers: scoped(state.workers, device),
        runs: scoped(state.runs, device),
        approvals: scoped(state.approvals, device),
        missions: scoped(state.missions, device),
        usage: { providers: state.usage.providers },
      } };
    case "events.subscribe": {
      peer.eventSubscription?.close();
      const subscription = eventLog.subscribe({
        epoch: params.epoch,
        afterSeq: params.afterSeq,
        filter: (event) => eventFilter(context, device, event),
        send: async (event) => {
          try {
            await peer.session.send(event);
          } catch (error) {
            await peer.relay.closePeer(peer.connId, 4408, "event delivery failed");
            throw error;
          }
        },
      });
      peer.eventSubscription = subscription;
      return { result: { epoch: subscription.epoch, replayed: subscription.replayed, snapshotRequired: subscription.snapshotRequired }, afterResponse: subscription.activate };
    }
    case "events.unsubscribe":
      peer.eventSubscription?.close();
      peer.eventSubscription = null;
      return { result: {} };
    case "project.list":
      return { result: { projects: scoped(state.projects, device) } };
    case "project.create": {
      if (device.scope?.projects !== "all") fail("forbidden_project", "a scoped device cannot create projects");
      const project = await projects.create(params);
      await publish("projects", "project.changed", project);
      return { result: { project } };
    }
    case "session.list":
      requireProjectScope(device, params.projectId);
      return { result: { sessions: state.sessions.filter((session) => session.projectId === params.projectId) } };
    case "session.history": {
      const session = findSession(context, params.sessionId, device);
      const limit = Math.min(params.limit ?? 100, 1000);
      if (monocode?.owns(session.id)) {
        if (session.appAvailable === false || !monocode.appAvailable) {
          return { result: history.list(session.id, { before: params.before, limit }) };
        }
        try {
          return { result: await monocode.history(session.id, { before: params.before, limit }) };
        } catch (error) {
          if (error.code !== "app_not_running") throw error;
          return { result: history.list(session.id, { before: params.before, limit }) };
        }
      }
      const saved = history.list(session.id, { before: params.before, limit });
      let terminal = { messages: [], hasMore: false };
      try {
        terminal = await workers.history(session.id, { before: params.before, limit });
      } catch (error) {
        if (error.code !== "not_found") throw error;
      }
      const messages = [...saved.messages, ...terminal.messages].sort((left, right) => left.at - right.at).slice(-limit);
      return { result: { messages, hasMore: saved.hasMore || terminal.hasMore || saved.messages.length + terminal.messages.length > messages.length } };
    }
    case "session.create": {
      requireProjectScope(device, params.projectId);
      if (!workers) fail("app_not_running", STABLE_ERROR_MESSAGES.app_not_running);
      const project = state.projects.find((entry) => entry.id === params.projectId);
      if (!project?.path) fail("unavailable", "project has no local folder");
      const title = params.title ?? (params.mode === "creative" ? "Creative session" : "Action session");
      const session = await workers.createSession(project, { mode: params.mode, title, requestId: `link:${peer.deviceId}:session.create:${request.idem}` });
      const worker = workers.terminalFor(session.id)?.worker;
      if (worker) await publish("workers", "worker.changed", worker);
      await publish("sessions", "session.changed", session);
      return { result: { session } };
    }
    case "session.send": {
      const session = findSession(context, params.sessionId, device);
      const options = params.options ?? {};
      if (["model", "engine", "effort", "reasoning"].some((key) => options[key] !== undefined)) {
        fail("options_locked", STABLE_ERROR_MESSAGES.options_locked);
      }
      const paths = [];
      for (const assetId of params.attachments ?? []) {
        const asset = assetForMethod(context, assetId, device);
        if (asset.projectId !== session.projectId) fail("forbidden_project", "attachment belongs to a different project");
        paths.push(assets.filePath(assetId));
      }
      const requestId = `link:${peer.deviceId}:session.send:${request.idem}`;
      if (context.durableWorkers?.owns(session.id)) {
        const replay = context.durableWorkers.replay(session.id, requestId, params.text, paths, params.revision);
        if (replay) return { result: { accepted: true, messageId: replay.messageId } };
      }
      if (params.revision !== session.revision) fail("stale_revision", "session changed before this message was sent", { revision: session.revision });
      const nativeSession = monocode?.owns(session.id);
      if (Object.keys(options).some((key) => !["access", "permissionMode"].includes(key))) fail("options_locked", STABLE_ERROR_MESSAGES.options_locked);
      const requestedPermission = options.permissionMode ?? options.access;
      if (requestedPermission && nativeSession) await changePermissionMode(context, session, requestedPermission);
      if (requestedPermission && !nativeSession && !(context.durableWorkers?.owns(session.id) && requestedPermission === "full-access")) fail("permissions_locked", "That permission mode is unavailable for this session.");
      if (nativeSession) {
        // MonoCode owns this turn's history and status; its next snapshot publishes both.
        const accepted = await monocode.send(session.id, params.text, request.idem);
        void context.boostApp?.();
        return { result: { accepted: true, messageId: accepted.messageId } };
      }
      if (!workers) fail("session_unavailable", STABLE_ERROR_MESSAGES.session_unavailable);
      const accepted = await workers.send(session.id, params.text, { attachments: paths, requestId, revision: params.revision });
      if (accepted?.messageId) return { result: { accepted: true, messageId: accepted.messageId } };
      const message = await history.append(session.id, "user", params.text, { projectId: session.projectId });
      const updated = { ...session, revision: session.revision + 1, status: "working", updatedAt: now() };
      await publish("sessions", "session.changed", updated);
      await publish(null, "session.message", message);
      return { result: { accepted: true, messageId: message.id } };
    }
    case "session.permissions.set": {
      const session = findSession(context, params.sessionId, device);
      await changePermissionMode(context, session, params.permissionMode);
      return { result: { permissionMode: params.permissionMode } };
    }
    case "session.cancel": {
      const session = findSession(context, params.sessionId, device);
      if (monocode?.owns(session.id)) {
        await monocode.cancel(session.id);
        await refreshAfterCancellation(context);
        return { result: { cancelled: true } };
      }
      await workers.cancelSession(session.id);
      await refreshAfterCancellation(context);
      return { result: { cancelled: true } };
    }
    case "worker.list": {
      if (params.projectId) requireProjectScope(device, params.projectId);
      return { result: { workers: state.workers.filter((worker) => (!params.projectId || worker.projectId === params.projectId) && deviceCanSee(device, worker.projectId)) } };
    }
    case "worker.message": {
      const worker = findWorker(context, params.workerId, device);
      const accepted = await workers.send(worker.id, params.text, { requestId: `link:${peer.deviceId}:worker.message:${request.idem}` });
      if (!accepted?.messageId && state.sessions.some((session) => session.id === worker.id)) {
        const message = await history.append(worker.id, "user", params.text, { projectId: worker.projectId });
        await publish(null, "session.message", message);
      }
      return { result: { accepted: true } };
    }
    case "worker.stop": {
      const worker = findWorker(context, params.workerId, device);
      await workers.stop(worker.id);
      return { result: { stopped: true } };
    }
    case "run.list": {
      if (params.projectId) requireProjectScope(device, params.projectId);
      return { result: { runs: state.runs.filter((run) => (!params.projectId || run.projectId === params.projectId) && deviceCanSee(device, run.projectId)) } };
    }
    case "run.cancel": {
      const run = state.runs.find((entry) => entry.id === params.runId);
      if (run) {
        requireProjectScope(device, run.projectId);
        if (context.durableWorkers?.cancelRun(run.id)) return { result: { cancelled: true } };
        fail("unavailable", "This run cannot be cancelled from Harness Link.");
      }
      fail("not_found", "run was not found");
    }
    case "approval.list": {
      if (params.projectId) requireProjectScope(device, params.projectId);
      await context.syncApprovals?.();
      return { result: { approvals: state.approvals.filter((approval) => (!params.projectId || approval.projectId === params.projectId) && deviceCanSee(device, approval.projectId)) } };
    }
    case "approval.respond": {
      if (!approvals.available) unsupported(method);
      let approval = state.approvals.find((entry) => entry.id === params.approvalId);
      if (!approval) {
        await context.syncApprovals?.();
        approval = state.approvals.find((entry) => entry.id === params.approvalId);
      }
      if (!approval) fail("not_found", "approval was not found");
      requireProjectScope(device, approval.projectId);
      const result = await approvals.respond(params);
      await context.syncApprovals?.();
      void context.boostApp?.();
      return { result };
    }
    case "usage.summary":
      return { result: { providers: state.usage.providers } };
    case "stream.subscribe": {
      const worker = state.workers.find((entry) => entry.streamId === params.streamId);
      if (!worker) fail("not_found", "worker stream was not found");
      requireProjectScope(device, worker.projectId);
      peer.streamSubscriptions ??= new Map();
      peer.streamSubscriptions.get(params.streamId)?.close();
      const subscription = streams.subscribe({ streamId: params.streamId, fromOffset: params.fromOffset, send: streamSender(peer, params.streamId) });
      peer.streamSubscriptions.set(params.streamId, subscription);
      return { result: subscription.result, afterResponse: subscription.activate };
    }
    case "stream.unsubscribe":
      peer.streamSubscriptions?.get(params.streamId)?.close();
      peer.streamSubscriptions?.delete(params.streamId);
      return { result: {} };
    case "device.list":
      return { result: { devices: devices.list() } };
    case "device.self":
      return { result: { device: publicDevice(device) } };
    case "device.rename":
      return { result: { device: publicDevice(await devices.rename(peer.deviceId, params.name)) } };
    case "notifications.register":
      await devices.registerApns(peer.deviceId, params.apnsToken, params.environment, params.categories);
      return { result: { ok: true } };
    case "asset.uploadBegin":
      requireProjectScope(device, params.projectId);
      if (!state.projects.some((project) => project.id === params.projectId)) fail("not_found", "project was not found");
      return { result: await assets.begin({ deviceId: peer.deviceId, ...params }) };
    case "asset.uploadChunk":
      requireProjectScope(device, assets.uploadProject(peer.deviceId, params.uploadId));
      return { result: await assets.chunk(peer.deviceId, params.uploadId, params.offset, params.data) };
    case "asset.uploadFinish": {
      requireProjectScope(device, assets.uploadProject(peer.deviceId, params.uploadId));
      const result = await assets.finish(peer.deviceId, params.uploadId);
      const asset = assets.get(result.asset.id);
      if (!state.assets.some((entry) => entry.id === asset.id)) await publish("assets", "asset.changed", publicAsset(asset));
      return { result };
    }
    case "asset.list":
      requireProjectScope(device, params.projectId);
      return { result: { assets: assets.list(params.projectId, params.kind) } };
    case "asset.get": {
      const { asset } = await resolveAsset(context, params.assetId, device);
      return { result: { asset } };
    }
    case "asset.read": {
      const { asset, filePath } = await resolveAsset(context, params.assetId, device);
      return { result: await assets.readFile(filePath, asset.size, params.offset, params.length) };
    }
    case "generation.list": {
      const generations = context.generations;
      const project = findGenerationProject(context, params.projectId, device);
      if (!generations?.available()) unsupported(method);
      return { result: { generations: await generations.list(project) } };
    }
    case "generation.catalog": {
      const project = findGenerationProject(context, params.projectId, device, { needsPath: true });
      if (!context.generationSubmit) unsupported(method);
      const result = await context.generationSubmit.catalog(project, peer.deviceId);
      validateHostResult(method, result);
      return { result };
    }
    case "generation.prepare": {
      const project = findGenerationProject(context, params.projectId, device, { needsPath: true });
      if (!context.generationSubmit) unsupported(method);
      const references = await context.generationSubmit.references(project, params.referenceAssetIds,
        (assetId) => resolveGenerationReference(context, project, assetId, device));
      return { result: await context.generationSubmit.prepare(project, peer.deviceId, request.idem, params, references) };
    }
    case "generation.start": {
      const project = findGenerationProject(context, params.projectId, device, { needsPath: true });
      if (!params.preparationId) fail("unavailable", GENERATION_ERROR_MESSAGES.confirmation_required, { reason: "confirmation_required" });
      if (!context.generationSubmit) unsupported(method);
      const references = await context.generationSubmit.references(project, params.referenceAssetIds,
        (assetId) => resolveGenerationReference(context, project, assetId, device));
      const generation = await context.generationSubmit.start(project, peer.deviceId, request.idem, params, references);
      await context.publish("generations", "generation.changed", generation);
      return { result: { generation } };
    }
    case "generation.select": {
      const generations = context.generations;
      if (!generations?.available()) unsupported(method);
      const found = await generations.find(params.generationId, (projectId) => deviceCanSee(device, projectId));
      if (!found) fail("not_found", "generation was not found");
      const updated = await generations.select(found.project, found.record, params.takeId);
      await context.publish("generations", "generation.changed", updated);
      return { result: { generation: updated } };
    }
    case "timeline.get":
    case "timeline.place":
    case "timeline.captionEdit":
    case "export.start":
      unsupported(method);
    case "changes.summary": {
      requireProjectScope(device, params.projectId);
      const project = state.projects.find((entry) => entry.id === params.projectId);
      if (!project?.path) fail("unavailable", "project has no local folder");
      return { result: await changesSummary(project) };
    }
    case "changes.fileDiff": {
      requireProjectScope(device, params.projectId);
      const project = state.projects.find((entry) => entry.id === params.projectId);
      if (!project?.path) fail("unavailable", "project has no local folder");
      return { result: await fileDiff(project, params.path) };
    }
    case "automation.list": {
      if (params.projectId) requireProjectScope(device, params.projectId);
      return { result: { automations: state.automations.filter((automation) => (!params.projectId || automation.projectId === params.projectId) && deviceCanSee(device, automation.projectId)) } };
    }
    case "automation.setEnabled": {
      const automation = findAutomation(context, params.automationId, device);
      const updated = await dataProvider.setEnabled(automation.id, params.enabled, state.projects);
      await publish("automations", null, updated);
      return { result: { automation: updated } };
    }
    case "appearance.get": {
      requireProjectScope(device, params.projectId);
      const project = state.projects.find((entry) => entry.id === params.projectId);
      if (!project) fail("not_found", "project was not found");
      return { result: { appearance: projectAppearance(project) } };
    }
    default:
      fail("forbidden_method", `${method} is not supported`);
  }
}

export function createRpcDispatcher(context) {
  return async function handleRequest(peer, request) {
    const activity = context.noteActivity?.();
    if (activity && typeof activity.catch === "function") {
      void activity.catch((error) => console.error("Harness provider refresh failed:", error?.detail ?? error?.message ?? error));
    }
    const method = request.method;
    const definition = METHODS[method];
    let afterResponse;
    try {
      if (!definition || !definition.mobile) fail("forbidden_method", `${method} is not available to mobile clients`);
      validateParams(method, request.params);
      const currentDevice = context.devices.get(peer.deviceId);
      if (!currentDevice || currentDevice.revokedAt) fail("unauthorized", "device is not paired with this host");
      if (method.startsWith("workspace.")) requireWorkspaceDevice(currentDevice);
      if (method.startsWith("generation.") && request.params.projectId) findGenerationProject(context, request.params.projectId, currentDevice);
      if (method === "generation.select") {
        if (!context.generations?.available()) unsupported(method);
        const found = await context.generations.find(request.params.generationId, (projectId) => deviceCanSee(currentDevice, projectId));
        if (!found) fail("not_found", "generation was not found");
      }
      const run = async () => {
        try {
          const outcome = await dispatch(context, peer, method, request.params, request);
          afterResponse = outcome.afterResponse;
          validateHostResult(method, outcome.result);
          return { ok: true, result: outcome.result };
        } catch (error) {
          if (error?.retryableIdempotency) persistIdempotency = false;
          return { ok: false, error: errorResponse(error) };
        }
      };
      let persistIdempotency = true;
      const stored = definition.mutating
        ? await context.idempotency.execute(peer.deviceId, request.idem, request.params, run, { shouldStore: () => persistIdempotency })
        : await run();
      await peer.session.send(responseEnvelope(request.id, stored));
      if (stored.ok && afterResponse) {
        try {
          await afterResponse();
        } catch {
          await peer.relay.closePeer(peer.connId, 4408, "replay delivery failed");
        }
      }
    } catch (error) {
      const response = { ok: false, error: errorResponse(error) };
      await peer.session.send(responseEnvelope(request.id, response));
    }
  };
}

export { CAPABILITIES, STABLE_ERROR_MESSAGES, requireProjectScope, scoped };
