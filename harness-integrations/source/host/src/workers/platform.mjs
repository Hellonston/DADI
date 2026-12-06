import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SchedulerOwnerLock } from "../scheduler/owner-lock.mjs";
import { WorkerStore } from "./store.mjs";
import { WorkerRuntime } from "./runtime.mjs";
import { TeamRuntime } from "./teams.mjs";

export async function createWorkerPlatform({
  home,
  executor,
  authorizeAccount,
  listAccounts,
  prepareWorkspace,
  resolveGrants,
  broker,
  pollIntervalMs = 1000,
  start = true,
  now = Date.now,
  maxConcurrent = 3,
}) {
  if (!home) throw new TypeError("Host home is required");
  const root = resolve(home);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const store = new WorkerStore(join(root, "workers.db")).open();
  const lock = new SchedulerOwnerLock(join(root, "workers.lock"), store.db);
  if (!(await lock.acquire())) {
    store.close();
    throw Object.assign(new Error("Worker owner is already running"), {
      code: "conflict",
    });
  }
  const scopedExecutor = broker
    ? async (context) => {
        const token = randomBytes(32).toString("base64url");
        broker.register(token, context);
        let cleanup;
        const revoke = () =>
          (cleanup ??= Promise.resolve(broker.revoke(token)));
        const abort = () => {
          void revoke().catch(() => {});
        };
        context.signal.addEventListener("abort", abort, { once: true });
        if (context.signal.aborted) abort();
        try {
          return await executor({ ...context, brokerToken: token });
        } finally {
          context.signal.removeEventListener("abort", abort);
          await revoke();
        }
      }
    : executor;
  const runtime = new WorkerRuntime({
    store,
    executor: scopedExecutor,
    authorizeAccount,
    listAccounts,
    prepareWorkspace,
    resolveGrants,
    now,
    maxConcurrent,
  });
  runtime.recover();
  const teams = new TeamRuntime({ workers: runtime, now });
  teams.recover();
  let closed = false;
  const pumps = new Map();
  function wake(userId, workerId) {
    if (closed) return Promise.resolve();
    const key = JSON.stringify([userId, workerId]);
    if (pumps.has(key))
      return pumps
        .get(key)
        .then(() => (closed ? undefined : wake(userId, workerId)));
    const pump = (async () => {
      while (!closed) {
        const result = await runtime.runNext({ userId, workerId });
        if (!result) break;
      }
    })().finally(() => pumps.delete(key));
    pumps.set(key, pump);
    return pump;
  }
  async function drain() {
    if (closed) return;
    const rows = store.db
      .prepare("SELECT user_id,id FROM workers WHERE paused=0")
      .all();
    await Promise.all(rows.map(({ user_id, id }) => wake(user_id, id)));
  }
  async function waitRun(identity, runId, signal) {
    void wake(identity.userId, identity.workerId).catch(() => {});
    while (true) {
      const run = runtime.view(identity).runs.find((item) => item.id === runId);
      if (!run) throw new Error("Worker run was not found");
      if (
        !["queued", "running", "deferred"].includes(run.state) ||
        signal.aborted ||
        closed
      )
        return run;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  let timer = null,
    started = false;
  function startDraining() {
    if (started || closed) return;
    started = true;
    timer =
      pollIntervalMs > 0
        ? setInterval(() => {
            void drain().catch(() => {});
          }, pollIntervalMs)
        : null;
    timer?.unref?.();
    void drain().catch(() => {});
  }
  if (start) startDraining();
  return {
    runtime,
    teams,
    drain,
    wake,
    waitRun,
    start: startDraining,
    async close() {
      closed = true;
      clearInterval(timer);
      for (const runId of runtime.active.keys()) {
        const row = store.db
          .prepare(
            "SELECT w.user_id,r.worker_id FROM runs r JOIN workers w ON w.id=r.worker_id WHERE r.id=?",
          )
          .get(runId);
        if (row)
          runtime.interrupt({
            userId: row.user_id,
            workerId: row.worker_id,
            runId,
          });
      }
      await Promise.allSettled([...pumps.values()]);
      await lock.release();
      store.close();
    },
  };
}

export function createWorkerSchedulerExecutor({ getPlatform, fallback }) {
  return {
    kind: "worker",
    maxConcurrent: fallback?.maxConcurrent,
    validateSchedule(schedule) {
      if (!schedule.workerId) return fallback?.validateSchedule?.(schedule);
      const platform = getPlatform();
      if (!platform)
        throw Object.assign(new Error("Worker platform is unavailable"), {
          code: "unavailable",
        });
      platform.runtime.view({
        userId: schedule.userId,
        workerId: schedule.workerId,
      });
    },
    async execute(occurrence, lease, signal, context) {
      const schedule = occurrence.schedule;
      if (!schedule.workerId) {
        if (!fallback) throw new Error("Scheduler executor unavailable");
        return fallback.execute(occurrence, lease, signal, context);
      }
      const platform = getPlatform();
      if (!platform) throw new Error("Worker platform unavailable");
      const identity = { userId: schedule.userId, workerId: schedule.workerId };
      const accepted = platform.runtime.submit({
        ...identity,
        requestId: `scheduler:${occurrence.id}`,
        content: schedule.prompt,
        references: { schedulerOccurrenceId: occurrence.id },
      });
      let run = platform.runtime
        .view(identity)
        .runs.find((item) => item.id === accepted.runId);
      if (["failed", "interrupted"].includes(run.state))
        platform.runtime.retry({
          ...identity,
          requestId: `scheduler-retry:${context.attemptId}`,
          runId: run.id,
        });
      const abort = () => {
        const recoverable = ["scheduler_shutdown", "stale_lease"].includes(
          signal.reason?.code,
        );
        platform.runtime[recoverable ? "interrupt" : "cancel"]({
          ...identity,
          runId: accepted.runId,
        });
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      try {
        run = await platform.waitRun(identity, accepted.runId, signal);
        if (run.state !== "succeeded")
          throw new Error(`Worker run ${run.state}`);
        return [
          {
            type: "worker.completed",
            workerId: schedule.workerId,
            runId: run.id,
            messageId: accepted.messageId,
          },
        ];
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
