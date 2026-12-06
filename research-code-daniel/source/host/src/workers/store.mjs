import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { invalid } from "./validation.mjs";
import { canonical } from "../../../protocol/src/canonical.mjs";

const decode = (row) => row && JSON.parse(row.data);
export class WorkerStore {
  constructor(path) {
    this.path = path;
    this.db = null;
  }
  open() {
    if (this.db) return this;
    this.db = new DatabaseSync(this.path);
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, data TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, worker_id TEXT NOT NULL REFERENCES workers(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, worker_id TEXT NOT NULL REFERENCES workers(id), message_id TEXT NOT NULL REFERENCES messages(id), state TEXT NOT NULL, data TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS one_running_worker ON runs(worker_id) WHERE state='running';
      CREATE TABLE IF NOT EXISTS attempts(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id), state TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS worker_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, worker_id TEXT NOT NULL, run_id TEXT, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS worker_deliveries(seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), state TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS worker_cooldowns(user_id TEXT NOT NULL, provider TEXT NOT NULL, account_id TEXT NOT NULL, reset_at INTEGER NOT NULL, PRIMARY KEY(user_id,provider,account_id));
      CREATE TABLE IF NOT EXISTS worker_continuations(seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id), state TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(user_id TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, payload TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(user_id,request_id));`);
    return this;
  }
  close() {
    this.db?.close();
    this.db = null;
  }
  tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    let result;
    try {
      result = fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    this.onChange?.();
    return result;
  }
  receipt(userId, requestId, operation, payload, fn) {
    return this.tx(() => {
      const encoded = canonical(payload);
      const old = this.db
        .prepare("SELECT * FROM receipts WHERE user_id=? AND request_id=?")
        .get(userId, requestId);
      if (old) {
        if (
          old.operation !== operation ||
          canonical(JSON.parse(old.payload)) !== encoded
        )
          throw invalid("Request id collision", "conflict");
        return JSON.parse(old.result);
      }
      const result = fn();
      this.db
        .prepare("INSERT INTO receipts VALUES(?,?,?,?,?)")
        .run(userId, requestId, operation, encoded, JSON.stringify(result));
      return result;
    });
  }
  worker(userId, id, includeRemoved = false) {
    const row = this.db
      .prepare("SELECT * FROM workers WHERE user_id=? AND id=?")
      .get(userId, id);
    if (!row) throw invalid("Worker was not found", "not_found");
    const worker = { ...decode(row), paused: !!row.paused };
    if (worker.removedAt && !includeRemoved) throw invalid("This agent was removed. Create another agent to continue.", "conflict");
    return worker;
  }
  list(userId) {
    return this.db
      .prepare("SELECT * FROM workers WHERE user_id=? ORDER BY rowid")
      .all(userId)
      .map((row) => ({ ...decode(row), paused: !!row.paused }))
      .filter((worker) => !worker.removedAt);
  }
  remove(userId, requestId, id) {
    return this.receipt(userId, requestId, "remove", { id }, () => {
      const worker = this.worker(userId, id, true);
      const removed = { ...worker, paused: true, removedAt: worker.removedAt ?? Date.now() };
      this.db.prepare("UPDATE workers SET data=?,paused=1 WHERE id=?").run(JSON.stringify(removed), id);
      this.db.prepare("UPDATE attempts SET state='cancelled' WHERE state='running' AND run_id IN (SELECT id FROM runs WHERE worker_id=?)").run(id);
      this.db.prepare("UPDATE runs SET state='cancelled' WHERE worker_id=? AND state IN ('queued','running','deferred')").run(id);
      this.event(id, null, "removed");
      return removed;
    });
  }
  workspaceNotice(userId, id, content) {
    return this.tx(() => {
      this.worker(userId, id);
      const last = decode(this.db.prepare("SELECT data FROM messages WHERE worker_id=? ORDER BY seq DESC LIMIT 1").get(id));
      if (last?.kind === "workspace_setup" && last.content === content) return;
      const message = { id: randomUUID(), workerId: id, role: "assistant", kind: "workspace_setup", content, createdAt: Date.now() };
      this.db.prepare("INSERT INTO messages(id,worker_id,data) VALUES(?,?,?)").run(message.id, id, JSON.stringify(message));
      this.event(id, null, "workspace_unavailable");
    });
  }
  create(userId, requestId, cfg, binding) {
    return this.receipt(userId, requestId, "create", binding ? { ...cfg, binding } : cfg, () => {
      const worker = {
        id: randomUUID(),
        userId,
        ...cfg,
        ...(binding ? { binding } : {}),
        createdAt: Date.now(),
      };
      this.db
        .prepare("INSERT INTO workers(id,user_id,data) VALUES(?,?,?)")
        .run(worker.id, userId, JSON.stringify(worker));
      return { ...worker, paused: false };
    });
  }
  configure(userId, requestId, id, cfg) {
    return this.receipt(userId, requestId, "configure", { id, cfg }, () => {
      const old = this.worker(userId, id);
      const worker = { ...old, ...cfg, updatedAt: Date.now() };
      delete worker.paused;
      this.db
        .prepare("UPDATE workers SET data=? WHERE id=?")
        .run(JSON.stringify(worker), id);
      return this.worker(userId, id);
    });
  }
  event(workerId, runId, type, data = {}) {
    this.db
      .prepare("INSERT INTO worker_events(worker_id,run_id,data) VALUES(?,?,?)")
      .run(workerId, runId, JSON.stringify({ type, at: Date.now(), ...data }));
  }
  submit(userId, requestId, workerId, content, references, expectedRevision) {
    return this.receipt(
      userId,
      requestId,
      "submit",
      { workerId, content, references, ...(expectedRevision === undefined ? {} : { expectedRevision }) },
      () => {
        this.worker(userId, workerId);
        const revision = this.db.prepare("SELECT MAX(seq) AS revision FROM worker_events WHERE worker_id=?").get(workerId).revision ?? 0;
        if (expectedRevision !== undefined && revision !== expectedRevision) throw invalid("Session changed before this message was sent", "stale_revision");
        const message = {
          id: randomUUID(),
          workerId,
          role: "user",
          content,
          references,
          createdAt: Date.now(),
        };
        const run = {
          id: randomUUID(),
          workerId,
          messageId: message.id,
          createdAt: Date.now(),
        };
        this.db
          .prepare("INSERT INTO messages(id,worker_id,data) VALUES(?,?,?)")
          .run(message.id, workerId, JSON.stringify(message));
        this.db
          .prepare(
            "INSERT INTO runs(id,worker_id,message_id,state,data) VALUES(?,?,?,'queued',?)",
          )
          .run(run.id, workerId, message.id, JSON.stringify(run));
        this.event(workerId, run.id, "accepted", { messageId: message.id });
        return { messageId: message.id, runId: run.id };
      },
    );
  }
  view(userId, id) {
    const worker = this.worker(userId, id, true);
    return {
      worker,
      messages: this.db
        .prepare("SELECT data FROM messages WHERE worker_id=? ORDER BY seq")
        .all(id)
        .map(decode),
      runs: this.db
        .prepare("SELECT state,data FROM runs WHERE worker_id=? ORDER BY seq")
        .all(id)
        .map((r) => ({ ...decode(r), state: r.state })),
      continuations: this.db
        .prepare(
          "SELECT c.seq,c.run_id,c.state,c.data FROM worker_continuations c JOIN runs r ON r.id=c.run_id WHERE r.worker_id=? ORDER BY c.seq",
        )
        .all(id)
        .map((r) => ({
          ...decode(r),
          sequence: r.seq,
          runId: r.run_id,
          state: r.state,
        })),
      deliveries: this.db
        .prepare(
          "SELECT d.seq,d.run_id,d.state,d.data FROM worker_deliveries d JOIN runs r ON r.id=d.run_id WHERE r.worker_id=? ORDER BY d.seq",
        )
        .all(id)
        .map((r) => ({
          ...decode(r),
          sequence: r.seq,
          runId: r.run_id,
          state: r.state,
        })),
      attempts: this.db
        .prepare(
          "SELECT a.state,a.data FROM attempts a JOIN runs r ON r.id=a.run_id WHERE r.worker_id=? ORDER BY a.seq",
        )
        .all(id)
        .map((r) => ({ ...decode(r), state: r.state })),
      events: this.db
        .prepare(
          "SELECT seq,run_id,data FROM worker_events WHERE worker_id=? ORDER BY seq",
        )
        .all(id)
        .map((r) => ({ sequence: r.seq, runId: r.run_id, ...decode(r) })),
    };
  }
  pause(userId, id, paused) {
    return this.tx(() => {
      this.worker(userId, id);
      this.db
        .prepare("UPDATE workers SET paused=? WHERE id=?")
        .run(+paused, id);
      this.event(id, null, paused ? "paused" : "resumed");
      return this.worker(userId, id);
    });
  }
  claim(userId, id, now = Date.now(), target) {
    return this.tx(() => {
      this.db
        .prepare(
          "UPDATE runs SET state='queued' WHERE worker_id=? AND state='deferred' AND json_extract(data,'$.retryAt')<=?",
        )
        .run(id, now);
      const worker = this.worker(userId, id);
      if (
        target &&
        (target.provider !== worker.provider || target.model !== worker.model)
      )
        throw invalid(
          "Worker configuration changed before dispatch",
          "conflict",
        );
      const selected = target
        ? { ...worker, accountId: target.accountId }
        : worker;
      if (
        worker.paused ||
        this.db
          .prepare("SELECT 1 FROM runs WHERE worker_id=? AND state='running'")
          .get(id)
      )
        return null;
      const row = this.db
        .prepare(
          "SELECT * FROM runs WHERE worker_id=? AND state='queued' ORDER BY seq LIMIT 1",
        )
        .get(id);
      if (!row) return null;
      const cooldown = this.db
        .prepare(
          "SELECT reset_at FROM worker_cooldowns WHERE user_id=? AND provider=? AND account_id=?",
        )
        .get(userId, selected.provider, selected.accountId);
      if (cooldown && cooldown.reset_at > now) return null;
      const attempt = {
        id: randomUUID(),
        runId: row.id,
        startedAt: Date.now(),
        target: {
          provider: selected.provider,
          accountId: selected.accountId,
          model: selected.model,
        },
      };
      this.db.prepare("UPDATE runs SET state='running' WHERE id=?").run(row.id);
      this.db
        .prepare(
          "INSERT INTO attempts(id,run_id,state,data) VALUES(?,?,'running',?)",
        )
        .run(attempt.id, row.id, JSON.stringify(attempt));
      this.event(id, row.id, "started", { attemptId: attempt.id });
      return {
        worker: selected,
        run: decode(row),
        attempt,
        message: decode(
          this.db
            .prepare("SELECT data FROM messages WHERE id=?")
            .get(row.message_id),
        ),
      };
    });
  }
  continuation(runId) {
    return this.db
      .prepare(
        "SELECT seq,run_id,state,data FROM worker_continuations WHERE run_id=? ORDER BY seq",
      )
      .all(runId)
      .map((row) => ({
        ...decode(row),
        sequence: row.seq,
        runId: row.run_id,
        state: row.state,
      }));
  }
  reserveContinuation(runId, attemptId, data, limit) {
    return this.tx(() => {
      if (!this.attemptActive(runId, attemptId)) return null;
      const count = this.db
        .prepare(
          "SELECT COUNT(*) AS count FROM worker_continuations WHERE run_id=?",
        )
        .get(runId).count;
      if (count >= limit) return null;
      const result = this.db
        .prepare(
          "INSERT INTO worker_continuations(run_id,state,data) VALUES(?,'pending',?)",
        )
        .run(runId, JSON.stringify(data));
      return Number(result.lastInsertRowid);
    });
  }
  settleContinuation(sequence, state, data) {
    const row = this.db
      .prepare(
        "SELECT data FROM worker_continuations WHERE seq=? AND state='pending'",
      )
      .get(sequence);
    if (row)
      this.db
        .prepare(
          "UPDATE worker_continuations SET state=?,data=? WHERE seq=? AND state='pending'",
        )
        .run(
          state,
          JSON.stringify({ ...decode(row), ...data, settledAt: Date.now() }),
          sequence,
        );
  }
  deliveries(runId) {
    return this.db
      .prepare(
        "SELECT seq,state,data FROM worker_deliveries WHERE run_id=? ORDER BY seq",
      )
      .all(runId)
      .map((row) => ({
        ...decode(row),
        sequence: row.seq,
        runId,
        state: row.state,
      }));
  }
  reserveDelivery(runId, attemptId, target) {
    return this.tx(() => {
      if (!this.attemptActive(runId, attemptId)) return null;
      const data = { attemptId, target, reservedAt: Date.now() };
      const result = this.db
        .prepare(
          "INSERT INTO worker_deliveries(run_id,state,data) VALUES(?,'pending',?)",
        )
        .run(runId, JSON.stringify(data));
      return Number(result.lastInsertRowid);
    });
  }
  settleDelivery(sequence, state, data = {}) {
    const row = this.db
      .prepare(
        "SELECT data FROM worker_deliveries WHERE seq=? AND state='pending'",
      )
      .get(sequence);
    if (row)
      this.db
        .prepare(
          "UPDATE worker_deliveries SET state=?,data=? WHERE seq=? AND state='pending'",
        )
        .run(
          state,
          JSON.stringify({ ...decode(row), ...data, settledAt: Date.now() }),
          sequence,
        );
  }
  accountCoolingDown(userId, provider, accountId, now) {
    const row = this.db
      .prepare(
        "SELECT reset_at FROM worker_cooldowns WHERE user_id=? AND provider=? AND account_id=?",
      )
      .get(userId, provider, accountId);
    return Boolean(row && row.reset_at > now);
  }
  cooldown(userId, provider, accountId, resetAt) {
    this.db
      .prepare(
        "INSERT INTO worker_cooldowns VALUES(?,?,?,?) ON CONFLICT(user_id,provider,account_id) DO UPDATE SET reset_at=MAX(reset_at,excluded.reset_at)",
      )
      .run(userId, provider, accountId, resetAt);
  }
  appendProgress(workerId, runId, attemptId, text) {
    if (typeof text !== "string" || !text || Buffer.byteLength(text) > 65536)
      return false;
    return this.tx(() => {
      if (!this.attemptActive(runId, attemptId)) return false;
      this.event(workerId, runId, "provider.text", { attemptId, text });
      return true;
    });
  }
  attemptActive(runId, attemptId) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM runs r JOIN attempts a ON a.run_id=r.id WHERE r.id=? AND a.id=? AND r.state='running' AND a.state='running'",
      )
      .get(runId, attemptId);
  }
  finish(runId, attemptId, state, result) {
    return this.tx(() => {
      const row = this.db
        .prepare("SELECT * FROM runs WHERE id=? AND state='running'")
        .get(runId);
      const attempt = this.db
        .prepare(
          "SELECT * FROM attempts WHERE id=? AND run_id=? AND state='running'",
        )
        .get(attemptId, runId);
      if (!row || !attempt) return false;
      this.db.prepare("UPDATE attempts SET state=?,data=? WHERE id=?").run(
        state,
        JSON.stringify({
          ...decode(attempt),
          finishedAt: Date.now(),
          result,
        }),
        attemptId,
      );
      this.db
        .prepare("UPDATE runs SET state=?,data=? WHERE id=?")
        .run(state, JSON.stringify({ ...decode(row), result }), runId);
      if ((state === "succeeded" || (state === "blocked" && result?.code === "workspace_unavailable")) && typeof result?.content === "string") {
        const id = randomUUID();
        this.db
          .prepare("INSERT INTO messages(id,worker_id,data) VALUES(?,?,?)")
          .run(
            id,
            row.worker_id,
            JSON.stringify({
              id,
              workerId: row.worker_id,
              role: "assistant",
              content: result.content,
              runId,
              createdAt: Date.now(),
            }),
          );
      }
      this.event(row.worker_id, runId, state, { attemptId });
      return true;
    });
  }
  cancel(userId, workerId, runId) {
    return this.tx(() => {
      this.worker(userId, workerId, true);
      const row = this.db
        .prepare("SELECT * FROM runs WHERE id=? AND worker_id=?")
        .get(runId, workerId);
      if (!row) throw invalid("Run was not found", "not_found");
      if (["queued", "running", "deferred"].includes(row.state)) {
        this.db
          .prepare("UPDATE runs SET state='cancelled' WHERE id=?")
          .run(runId);
        this.db
          .prepare(
            "UPDATE attempts SET state='cancelled' WHERE run_id=? AND state='running'",
          )
          .run(runId);
        this.event(workerId, runId, "cancelled");
      }
      return this.view(userId, workerId).runs.find((r) => r.id === runId);
    });
  }
  defer(runId, attemptId, retryAt) {
    return this.tx(() => {
      const row = this.db
        .prepare("SELECT * FROM runs WHERE id=? AND state='running'")
        .get(runId);
      if (!row || !this.attemptActive(runId, attemptId)) return false;
      this.db
        .prepare("UPDATE runs SET state='deferred',data=? WHERE id=?")
        .run(JSON.stringify({ ...decode(row), retryAt }), runId);
      this.db
        .prepare(
          "UPDATE attempts SET state='deferred' WHERE id=? AND state='running'",
        )
        .run(attemptId);
      this.event(row.worker_id, runId, "deferred", { retryAt });
      return true;
    });
  }
  interrupt(userId, workerId, runId) {
    return this.tx(() => {
      this.worker(userId, workerId, true);
      const row = this.db
        .prepare("SELECT * FROM runs WHERE id=? AND worker_id=?")
        .get(runId, workerId);
      if (!row) throw invalid("Run was not found", "not_found");
      if (["queued", "running", "deferred"].includes(row.state)) {
        this.db
          .prepare(
            "UPDATE attempts SET state='interrupted' WHERE run_id=? AND state='running'",
          )
          .run(runId);
        this.db
          .prepare("UPDATE runs SET state='interrupted' WHERE id=?")
          .run(runId);
        this.event(workerId, runId, "interrupted");
      }
      return this.view(userId, workerId).runs.find((run) => run.id === runId);
    });
  }
  recover() {
    return this.tx(() => {
      const rows = this.db
        .prepare("SELECT * FROM runs WHERE state='running'")
        .all();
      for (const r of rows) {
        this.db
          .prepare(
            "UPDATE attempts SET state='interrupted' WHERE run_id=? AND state='running'",
          )
          .run(r.id);
        this.db
          .prepare("UPDATE runs SET state='interrupted' WHERE id=?")
          .run(r.id);
        this.event(r.worker_id, r.id, "interrupted");
      }
      return rows.length;
    });
  }
  retry(userId, requestId, workerId, runId) {
    return this.receipt(userId, requestId, "retry", { workerId, runId }, () => {
      this.worker(userId, workerId);
      const row = this.db
        .prepare("SELECT * FROM runs WHERE id=? AND worker_id=?")
        .get(runId, workerId);
      if (!row) throw invalid("Run was not found", "not_found");
      if (!["failed", "interrupted"].includes(row.state) && !(row.state === "blocked" && decode(row).result?.code === "workspace_unavailable"))
        throw invalid("Run cannot be retried", "conflict");
      this.db.prepare("UPDATE runs SET state='queued' WHERE id=?").run(runId);
      this.event(workerId, runId, "retried");
      return { runId };
    });
  }
}
