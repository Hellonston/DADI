import { createHash } from "node:crypto";
import { canonical } from "../../protocol/src/canonical.mjs";
import { validateResult } from "../../protocol/src/envelope.mjs";
import { mapJob } from "./generations.mjs";

const READINESS_TIMEOUT_MS = 1_500;
const STRUCTURED_REASONS = new Set([
  "desktop_not_running", "connector_unavailable", "confirmation_required", "preparation_expired", "account_changed",
  "estimate_changed", "reference_rejected", "reference_changed", "estimate_unknown", "credit_allowance_exceeded",
  "model_unavailable", "preparation_mismatch", "idempotency_mismatch", "capability_unavailable",
]);
const SENSITIVE_PARAMETER = /client[_-]?ref|folder[_-]?id|api[_-]?key|access[_-]?token|refresh[_-]?token|password|credential|authorization|secret/i;
const WINDOWS_PATH = /^[A-Za-z]:[\\/]/;
const TOKEN_VALUE = /^(?:sk|key|token|bearer)[_-][A-Za-z0-9_-]{16,}$/i;

function unavailable(message, reason, extra = {}) {
  return Object.assign(new Error(message), { code: "unavailable", data: { reason }, ...extra });
}

function referenceRejected(assetId) {
  return Object.assign(new Error("A reference is missing, outside this project, or unsupported by the selected model."), {
    code: "invalid_params",
    data: { reason: "reference_rejected", assetId },
  });
}

function malformedNativeReply() {
  return unavailable("The desktop returned an invalid generation response.", "native_response_invalid");
}

function isUnsupported(error) {
  return error?.code === "unknown_action" || /unknown|unsupported|unrecognized|not supported/i.test(error?.message ?? "");
}

function requestFrom(params) {
  return {
    kind: params.kind,
    prompt: params.prompt,
    model: params.model,
    ...(params.referenceAssetIds ? { referenceAssetIds: [...params.referenceAssetIds] } : {}),
    ...(params.handoffId ? { handoffId: params.handoffId } : {}),
    ...(params.params ? { params: params.params } : {}),
  };
}

function requestHash(projectId, params, references) {
  const request = requestFrom(params);
  return createHash("sha256").update(canonical({
    projectId,
    kind: request.kind,
    prompt: request.prompt,
    model: request.model,
    params: request.params ?? {},
    references: references.map(({ assetId, sha256 }) => ({ assetId, sha256 })),
    ...(params.handoffId ? { handoffId: params.handoffId } : {}),
  })).digest("hex");
}

function isPrivateValue(value, key = "") {
  if (SENSITIVE_PARAMETER.test(key)) return true;
  if (typeof value === "string") {
    return value.startsWith("/") || value.startsWith("~/") || WINDOWS_PATH.test(value) || TOKEN_VALUE.test(value);
  }
  if (Array.isArray(value)) return value.some((item) => isPrivateValue(item));
  if (value && typeof value === "object") return Object.entries(value).some(([name, item]) => isPrivateValue(item, name));
  return false;
}

function assertPublicCatalog(catalog) {
  for (const model of catalog.models) {
    if (isPrivateValue(model.id)) throw new Error("catalog contains a filesystem path");
    for (const parameter of model.params) {
      if (SENSITIVE_PARAMETER.test(parameter.name)) throw new Error("catalog contains a private parameter");
      if ((parameter.values ?? []).some((value) => isPrivateValue(value)) || isPrivateValue(parameter.default)) {
        throw new Error("catalog contains private data");
      }
    }
  }
}

function publicGeneration(generation) {
  return {
    ...generation,
    takes: generation.takes.map((take) => ({
      ...take,
      ...(take.error ? { error: "Generation output failed." } : {}),
    })),
  };
}

export function validateHostResult(method, result) {
  validateResult(method, result);
}

export class GenerationSubmission {
  constructor({ control, generations, projects }) {
    this.control = control;
    this.generations = generations;
    this.projects = projects;
  }

  async probe(device, canSee) {
    if (!this.control) return false;
    const project = this.projects().find((entry) => entry.path && canSee(entry.id));
    if (!project) return false;
    try {
      const { catalog } = await this.catalog(project, device.id, { timeoutMs: READINESS_TIMEOUT_MS });
      return catalog.fresh && catalog.models.length > 0;
    } catch {
      return false;
    }
  }

  async catalog(project, deviceId, { timeoutMs } = {}) {
    const result = await this.#call("generation.catalog", {
      deviceId,
      projectId: project.id,
      projectPath: project.path,
    }, { timeoutMs });
    try {
      validateHostResult("generation.catalog", result);
      assertPublicCatalog(result.catalog);
    } catch {
      throw malformedNativeReply();
    }
    if (!result.catalog.models.length) {
      throw unavailable("Generation is not available for this project yet.", "connector_unavailable");
    }
    return result;
  }

  async prepare(project, deviceId, idem, params, references) {
    const result = await this.#call("generation.prepare", {
      deviceId,
      idem,
      projectId: project.id,
      projectPath: project.path,
      request: requestFrom(params),
      references,
    }, { retryableIdempotency: true });
    try {
      validateHostResult("generation.prepare", result);
      if (result.preparation.projectId !== project.id) throw new Error("native preparation project differs");
      if (result.preparation.requestHash !== requestHash(project.id, params, references)) throw new Error("native preparation request differs");
    } catch {
      throw malformedNativeReply();
    }
    return result;
  }

  async start(project, deviceId, idem, params, references) {
    const result = await this.#call("generation.start", {
      deviceId,
      idem,
      projectId: project.id,
      projectPath: project.path,
      request: requestFrom(params),
      preparationId: params.preparationId,
      ...(params.submissionId ? { submissionId: params.submissionId } : {}),
      references,
    }, { retryableIdempotency: true });
    const generation = this.#generation(result, project, params);
    this.generations.seen.set(generation.id, generation.updatedAt);
    return generation;
  }

  async references(project, assetIds, resolveReference) {
    const references = [];
    for (const assetId of assetIds ?? []) {
      try {
        const resolved = await resolveReference(assetId);
        if (resolved.projectId !== project.id) throw referenceRejected(assetId);
        references.push(resolved.reference);
      } catch (error) {
        if (error?.code === "not_found") throw referenceRejected(assetId);
        throw error;
      }
    }
    return references;
  }

  async #call(action, input, { timeoutMs, retryableIdempotency = false } = {}) {
    if (!this.control) throw unavailable("The desktop app is not running.", "desktop_not_running", { retryableIdempotency });
    try {
      return await this.control(action, input, timeoutMs === undefined ? undefined : { timeoutMs });
    } catch (error) {
      if (error?.transport === true || ["ECONNREFUSED", "ENOENT", "ETIMEDOUT", "ECONNRESET"].includes(error?.code)) {
        throw unavailable("The desktop app is not running.", "desktop_not_running", { retryableIdempotency });
      }
      if (isUnsupported(error)) throw unavailable("Generation is not available on this computer yet.", "capability_unavailable");
      if (!STRUCTURED_REASONS.has(error?.data?.reason)) throw malformedNativeReply();
      throw error;
    }
  }

  #generation(result, project, params) {
    try {
      let generation;
      if (result?.generation) {
        validateHostResult("generation.start", { generation: result.generation });
        generation = publicGeneration(result.generation);
      } else {
        const job = result?.job;
        if (!job || typeof job.id !== "string" || typeof job.kind !== "string" || typeof job.prompt !== "string" ||
          typeof job.model !== "string" || typeof job.state !== "string" || !Array.isArray(job.outputs) ||
          !Number.isSafeInteger(job.createdAt) || !Number.isSafeInteger(job.updatedAt)) {
          throw new Error("native start reply has no job");
        }
        generation = mapJob({ ...job, projectId: project.id });
      }
      if (generation.projectId !== project.id || generation.kind !== params.kind || generation.prompt !== params.prompt || generation.model !== params.model) {
        throw new Error("native generation does not match its request");
      }
      generation = publicGeneration(generation);
      validateHostResult("generation.start", { generation });
      return generation;
    } catch {
      throw malformedNativeReply();
    }
  }
}

export { referenceRejected };
