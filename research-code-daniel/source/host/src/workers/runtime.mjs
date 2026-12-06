import { config, invalid, object, text } from "./validation.mjs";
import { canonical } from "../../../protocol/src/canonical.mjs";
import { continuationContext, failureDecision } from "./continuation.mjs";

function validateResult(result) {
  const snapshot = JSON.parse(canonical(result));
  object(snapshot, ["content", "resultId", "references"]);
  if (typeof snapshot.content !== "string")
    throw invalid("Executor result requires content");
  if (snapshot.resultId !== undefined) text(snapshot.resultId, "result id");
  return snapshot;
}

function validateParentGrants(value) {
  if (
    value !== undefined &&
    (!Array.isArray(value) ||
      value.some((v) => typeof v !== "string" || !v.trim()))
  )
    throw invalid("Invalid parent grants");
  return value === undefined ? undefined : [...new Set(value)];
}

export const workerDiscovery = Object.freeze({
  create: {
    required: ["userId", "requestId", "config"],
    effect: "Create one worker and return its stable id",
  },
  configure: {
    required: ["userId", "requestId", "workerId", "config"],
    effect: "Replace worker configuration",
  },
  remove: {
    required: ["userId", "requestId", "workerId"],
    effect: "Remove one agent from Inbox and cancel its runs while preserving history",
  },
  submit: {
    required: ["userId", "requestId", "workerId", "content"],
    effect: "Accept one message and queue one run",
  },
  retry: {
    required: ["userId", "requestId", "workerId", "runId"],
    effect: "Queue a failed or interrupted run",
  },
  cancel: {
    required: ["userId", "workerId", "runId"],
    effect: "Cancel a queued or running run",
  },
  pause: {
    required: ["userId", "workerId", "paused"],
    effect: "Control whether queued runs start",
  },
  view: {
    required: ["userId", "workerId"],
    effect: "Read worker conversation and run history",
  },
});

// The account and grant adapters must check current ownership and current revocations.
export class WorkerRuntime {
  constructor({
    store,
    executor,
    authorizeAccount,
    resolveGrants,
    listAccounts = () => [],
    prepareWorkspace = () => {},
    maxConcurrent = Infinity,
    now = Date.now,
  }) {
    if (
      !store ||
      typeof executor !== "function" ||
      typeof authorizeAccount !== "function" ||
      typeof resolveGrants !== "function"
    )
      throw invalid("Worker runtime adapters are required");
    Object.assign(this, {
      store,
      executor,
      authorizeAccount,
      resolveGrants,
      listAccounts,
      prepareWorkspace,
      now,
      maxConcurrent,
    });
    this.active = new Map();
    if (maxConcurrent !== Infinity && (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 100)) throw invalid("Invalid worker concurrency limit");
    this.activeWorkers = new Set();
  }
  recover() {
    return this.store.recover();
  }
  create(input, binding) {
    object(input, ["userId", "requestId", "config"]);
    const userId = text(input.userId, "user id"),
      requestId = text(input.requestId, "request id"),
      cfg = config(input.config);
    this.checkAccount(userId, cfg);
    for (const target of cfg.fallbackTargets) this.checkAccount(userId, target);
    const worker = this.store.create(userId, requestId, cfg, binding);
    try { this.prepareWorkspace({ userId, workerId: worker.id }); }
    catch (error) {
      if (error.code !== "workspace_unavailable") throw error;
      this.store.workspaceNotice(userId, worker.id, error.message);
    }
    return worker;
  }
  configure(input) {
    object(input, ["userId", "requestId", "workerId", "config"]);
    const userId = text(input.userId, "user id"),
      requestId = text(input.requestId, "request id"),
      id = text(input.workerId, "worker id"),
      cfg = config(input.config);
    this.store.worker(userId, id);
    this.checkAccount(userId, cfg);
    for (const target of cfg.fallbackTargets) this.checkAccount(userId, target);
    return this.store.configure(userId, requestId, id, cfg);
  }
  checkAccount(userId, cfg) {
    if (
      this.authorizeAccount({
        userId,
        provider: cfg.provider,
        accountId: cfg.accountId,
      }) !== true
    )
      throw invalid("Provider account is not owned by user", "forbidden");
  }
  list(input) {
    object(input, ["userId"]);
    return this.store.list(text(input.userId, "user id"));
  }
  remove(input) {
    object(input, ["userId", "requestId", "workerId"]);
    const userId = text(input.userId, "user id");
    const workerId = text(input.workerId, "worker id");
    const worker = this.store.remove(userId, text(input.requestId, "request id"), workerId);
    for (const run of this.store.view(userId, workerId).runs) this.active.get(run.id)?.abort();
    return worker;
  }
  view(input) {
    object(input, ["userId", "workerId"]);
    return this.store.view(
      text(input.userId, "user id"),
      text(input.workerId, "worker id"),
    );
  }
  submit(input) {
    object(input, ["userId", "requestId", "workerId", "content", "references", "expectedRevision"]);
    const userId = text(input.userId, "user id"),
      requestId = text(input.requestId, "request id"),
      workerId = text(input.workerId, "worker id"),
      content = text(input.content, "content", 1000000);
    const references = input.references ?? {};
    if (input.expectedRevision !== undefined && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)) throw invalid("Invalid expected revision");
    object(references, [
      "taskId",
      "resultId",
      "conversationId",
      "schedulerOccurrenceId",
      "browserSessionId",
    ]);
    for (const [k, v] of Object.entries(references)) text(v, k);
    return this.store.submit(userId, requestId, workerId, content, references, input.expectedRevision);
  }
  retry(input) {
    object(input, ["userId", "requestId", "workerId", "runId"]);
    return this.store.retry(
      text(input.userId, "user id"),
      text(input.requestId, "request id"),
      text(input.workerId, "worker id"),
      text(input.runId, "run id"),
    );
  }
  pause(input) {
    object(input, ["userId", "workerId", "paused"]);
    if (typeof input.paused !== "boolean") throw invalid("Invalid pause state");
    return this.store.pause(
      text(input.userId, "user id"),
      text(input.workerId, "worker id"),
      input.paused,
    );
  }
  cancel(input) {
    object(input, ["userId", "workerId", "runId"]);
    const userId = text(input.userId, "user id"),
      workerId = text(input.workerId, "worker id"),
      runId = text(input.runId, "run id");
    const result = this.store.cancel(userId, workerId, runId);
    this.active.get(runId)?.abort();
    return result;
  }
  interrupt(input) {
    object(input, ["userId", "workerId", "runId"]);
    const userId = text(input.userId, "user id"),
      workerId = text(input.workerId, "worker id"),
      runId = text(input.runId, "run id");
    const result = this.store.interrupt(userId, workerId, runId);
    this.active.get(runId)?.abort();
    return result;
  }
  grants(userId, worker, parentGrants) {
    const allowed = this.resolveGrants({
      userId,
      workerId: worker.id,
      integrations: worker.integrations,
    });
    if (!Array.isArray(allowed) || allowed.some((v) => typeof v !== "string"))
      throw invalid("Grant adapter returned invalid grants");
    return [...new Set(allowed)].filter(
      (v) => parentGrants === undefined || parentGrants.includes(v),
    );
  }
  nextAccount(userId, worker, attempted = new Set()) {
    return [
      worker,
      ...this.listAccounts({ userId, provider: worker.provider }),
      ...(worker.fallbackTargets ?? []),
    ].find(
      (item) =>
        item.provider === worker.provider &&
        (item.model === undefined || item.model === worker.model) &&
        !attempted.has(`${item.provider}:${item.accountId}`) &&
        !this.store.accountCoolingDown(
          userId,
          item.provider,
          item.accountId,
          this.now(),
        ) &&
        this.authorizeAccount({
          userId,
          provider: item.provider,
          accountId: item.accountId,
        }) === true,
    );
  }
  async runNext(input) {
    object(input, ["userId", "workerId", "parentGrants"]);
    const userId = text(input.userId, "user id"),
      workerId = text(input.workerId, "worker id");
    const parentGrants = validateParentGrants(input.parentGrants);
    if (this.activeWorkers.has(workerId) || this.activeWorkers.size >= this.maxConcurrent) return null;
    const worker = this.store.worker(userId, workerId);
    const available = this.nextAccount(userId, worker);
    const claim = this.store.claim(
      userId,
      workerId,
      this.now(),
      available ? { ...worker, accountId: available.accountId } : undefined,
    );
    if (!claim) return null;
    this.activeWorkers.add(workerId);
    const controller = new AbortController();
    this.active.set(claim.run.id, controller);
    try {
      this.checkAccount(userId, claim.worker);
      this.prepareWorkspace({ userId, workerId });
      const grants = Object.freeze(
        this.grants(userId, claim.worker, parentGrants),
      );
      const checkGrant = (grant) => {
        if (
          controller.signal.aborted ||
          this.active.get(claim.run.id) !== controller ||
          !this.store.attemptActive(claim.run.id, claim.attempt.id) ||
          !grants.includes(grant)
        )
          return false;
        const current = this.store.worker(userId, workerId);
        if (
          current.paused ||
          current.provider !== claim.worker.provider ||
          current.model !== claim.worker.model
        )
          return false;
        return this.grants(userId, current, parentGrants).includes(grant);
      };
      const prior = this.store.continuation(claim.run.id);
      const deliveries = this.store.deliveries(claim.run.id);
      if (
        deliveries.some((item) =>
          ["pending", "delivered", "ambiguous"].includes(item.state),
        ) ||
        prior.some((item) =>
          ["pending", "delivered", "ambiguous"].includes(item.state),
        )
      ) {
        this.store.finish(claim.run.id, claim.attempt.id, "blocked", {
          error: "Previous continuation delivery is ambiguous",
        });
      } else {
        let target = claim.worker,
          history = [];
        let continuationId = null;
        while (true) {
          let deliveryId = null;
          try {
            this.checkAccount(userId, target);
            deliveryId = this.store.reserveDelivery(
              claim.run.id,
              claim.attempt.id,
              {
                provider: target.provider,
                accountId: target.accountId,
                model: target.model,
              },
            );
            if (deliveryId === null) break;
            const scopedCheck = (grant) =>
              checkGrant(grant) &&
              this.authorizeAccount({
                userId,
                provider: target.provider,
                accountId: target.accountId,
              }) === true;
            const result = validateResult(
              await this.executor({
                ...claim,
                attempt: {
                  ...claim.attempt,
                  id: `${claim.attempt.id}-${deliveryId}`,
                },
                worker: target,
                history,
                grants,
                signal: controller.signal,
                checkGrant: scopedCheck,
                onText: (text) =>
                  this.store.appendProgress(
                    workerId,
                    claim.run.id,
                    claim.attempt.id,
                    text,
                  ),
              }),
            );
            this.store.settleDelivery(deliveryId, "delivered");
            if (continuationId !== null)
              this.store.settleContinuation(continuationId, "delivered", {
                target: {
                  provider: target.provider,
                  accountId: target.accountId,
                  model: target.model,
                },
                coverage: history.map((item) => ({
                  id: item.id,
                  partial: item.partial,
                })),
              });
            this.store.finish(
              claim.run.id,
              claim.attempt.id,
              "succeeded",
              result,
            );
            break;
          } catch (error) {
            const decision = failureDecision(target.provider, error);
            if (deliveryId !== null)
              this.store.settleDelivery(
                deliveryId,
                decision?.delivery === "not_delivered"
                  ? "not_delivered"
                  : "ambiguous",
                { error: String(error.message ?? error) },
              );
            if (
              controller.signal.aborted ||
              !this.store.attemptActive(claim.run.id, claim.attempt.id)
            )
              break;
            if (
              decision?.classification.kind === "limit" &&
              Number.isSafeInteger(error.resetAt) &&
              error.resetAt > this.now()
            ) {
              this.store.cooldown(
                userId,
                target.provider,
                target.accountId,
                error.resetAt,
              );
            }
            if (continuationId !== null)
              this.store.settleContinuation(
                continuationId,
                decision?.delivery === "not_delivered" ? "failed" : "ambiguous",
                {
                  reason: String(error.message ?? error),
                  target: {
                    provider: target.provider,
                    accountId: target.accountId,
                    model: target.model,
                  },
                },
              );
            if (!decision) {
              this.store.finish(claim.run.id, claim.attempt.id, "blocked", {
                error: "Provider delivery is ambiguous",
                reason: String(error.message ?? error),
              });
              break;
            }
            const current = this.store.worker(userId, workerId);
            const attempted = new Set(
              this.store
                .deliveries(claim.run.id)
                .map(
                  (item) => `${item.target.provider}:${item.target.accountId}`,
                ),
            );
            const next = this.nextAccount(userId, claim.worker, attempted);
            const approved = Boolean(next);
            if (
              !approved &&
              decision.delivery === "not_delivered" &&
              decision.classification.kind === "limit" &&
              Number.isSafeInteger(error.resetAt) &&
              error.resetAt > this.now() &&
              target === claim.worker &&
              !current.paused
            ) {
              this.store.defer(claim.run.id, claim.attempt.id, error.resetAt);
              break;
            }
            if (
              decision.delivery !== "not_delivered" ||
              current.paused ||
              !approved ||
              this.authorizeAccount({
                userId,
                provider: next.provider,
                accountId: next.accountId,
              }) !== true
            ) {
              this.store.finish(claim.run.id, claim.attempt.id, "blocked", {
                error:
                  decision.delivery !== "not_delivered"
                    ? "Provider delivery is ambiguous"
                    : current.paused
                      ? "Worker is paused"
                      : "No authorized continuation target",
                failure: decision,
              });
              break;
            }
            history = continuationContext(
              this.store.view(userId, workerId).messages,
              claim.message.id,
            );
            continuationId = this.store.reserveContinuation(
              claim.run.id,
              claim.attempt.id,
              {
                attemptId: claim.attempt.id,
                reservedAt: this.now(),
                failure: decision,
                target: { ...next, model: claim.worker.model },
                coverage: history.map((item) => ({
                  id: item.id,
                  partial: item.partial,
                })),
              },
              2,
            );
            if (continuationId === null) {
              this.store.finish(claim.run.id, claim.attempt.id, "blocked", {
                error: "Continuation budget exhausted",
              });
              break;
            }
            target = { ...claim.worker, accountId: next.accountId };
          }
        }
      }
    } catch (error) {
      const workspaceBlocked = error.code === "workspace_unavailable";
      this.store.finish(claim.run.id, claim.attempt.id, workspaceBlocked ? "blocked" : "failed", {
        error: String(error?.message ?? error),
        ...(workspaceBlocked ? { code: error.code, content: error.message } : {}),
      });
    } finally {
      this.active.delete(claim.run.id);
      this.activeWorkers.delete(workerId);
    }
    return this.view({ userId, workerId }).runs.find(
      (r) => r.id === claim.run.id,
    );
  }
}
