import { realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { invalid } from "../workers/validation.mjs";

const USER = "local";
const prefix = "durable:";
const identity = id => ({ userId: USER, workerId: id.slice(prefix.length) });

export class DurableWorkersProvider {
  constructor({ platform, authority, onOutput }) {
    Object.assign(this, { platform, authority, onOutput });
    this.outputSequences = new Map();
  }

  get runtime() { return this.platform.runtime; }
  available() { return this.authority.accounts().length > 0; }
  owns(id) { return typeof id === "string" && id.startsWith(prefix); }
  terminalFor(id) {
    if (!this.owns(id)) return null;
    const record = this.records(this.runtime.view(identity(id)));
    return record ? { worker: record.worker } : null;
  }

  records(view) {
    const source = view.worker;
    const projectId = this.authority.projectForWorker({ userId: USER, workerId: source.id });
    if (!projectId) return null;
    const id = `${prefix}${source.id}`;
    const run = view.runs.at(-1);
    const working = ["queued", "running", "deferred"].includes(run?.state);
    const failed = ["failed", "interrupted"].includes(run?.state);
    const updatedAt = Math.max(source.updatedAt ?? source.createdAt, view.events.at(-1)?.at ?? 0, view.messages.at(-1)?.createdAt ?? 0);
    const worker = { id, projectId, title: source.name, engine: source.provider, status: working ? "working" : failed ? "failed" : "idle", streamId: `${id}:output`, updatedAt };
    const session = { id, projectId, mode: "action", title: source.name, status: working ? "working" : failed ? "failed" : "idle", engine: source.provider, model: source.model, permissionMode: "full-access", permissionModes: ["full-access"], appAvailable: true, revision: view.events.at(-1)?.sequence ?? 0, updatedAt };
    const messages = view.messages.map(message => ({ id: message.id, sessionId: id, projectId, role: message.role, text: message.content, at: message.createdAt }));
    const runs = view.runs.map(run => ({ id: `${prefix}${run.id}`, projectId, title: source.name, status: run.state, startedAt: run.createdAt, ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}) }));
    return { worker, session, messages, runs };
  }

  async read(projects) {
    const result = { workers: [], sessions: [], messages: [], runs: [] };
    const known = new Set(projects.map(project => project.id));
    for (const source of this.runtime.list({ userId: USER })) {
      const view = this.runtime.view({ userId: USER, workerId: source.id });
      const records = this.records(view);
      if (!records || !known.has(records.worker.projectId)) continue;
      result.workers.push(records.worker);
      result.sessions.push(records.session);
      result.messages.push(...records.messages);
      result.runs.push(...records.runs);
      const after = this.outputSequences.get(source.id) ?? 0;
      for (const event of view.events) if (event.sequence > after && event.type === "provider.text") this.onOutput(records.worker.streamId, event.text);
      this.outputSequences.set(source.id, view.events.at(-1)?.sequence ?? after);
    }
    return result;
  }

  async createSession(project, { mode, title, requestId, target }) {
    if (mode !== "action") throw invalid("Create a coding session on this host. Creator requires an available generation adapter.", "unavailable");
    const accounts = this.authority.accounts();
    if (!target && accounts.length !== 1) throw invalid("Choose a provider and model before starting a conversation.", "unavailable");
    const account = target ? accounts.find(account => account.provider === target.provider && account.accountId === target.accountId) : accounts[0];
    if (!account) throw invalid("The selected provider account is not available on this host.", "unavailable");
    const cwd = await realpath(project.path);
    const worker = this.runtime.create({ userId: USER, requestId: requestId ?? randomUUID(), config: { name: title, ...account, model: target?.model ?? "default", instructions: "", filesystemMode: "full" } }, { projectId: project.id, cwd });
    return this.records(this.runtime.view({ userId: USER, workerId: worker.id })).session;
  }

  replay(id, requestId, text, attachments = [], revision) {
    const row = this.runtime.store.db.prepare("SELECT operation,payload,result FROM receipts WHERE user_id=? AND request_id=?").get(USER, requestId);
    if (!row) return null;
    const payload = JSON.parse(row.payload);
    const content = this.content(text, attachments);
    if (row.operation !== "submit" || payload.workerId !== identity(id).workerId || payload.content !== content || payload.expectedRevision !== revision) throw invalid("Idempotency key was used for a different message", "idempotency_mismatch");
    return JSON.parse(row.result);
  }

  content(text, attachments) { return attachments.length ? `${text}\n\nReferenced files:\n${attachments.map(path => `- ${path}`).join("\n")}` : text; }
  async send(id, text, { attachments = [], requestId = randomUUID(), revision } = {}) {
    const result = this.runtime.submit({ ...identity(id), requestId, content: this.content(text, attachments), expectedRevision: revision });
    void this.platform.drain().catch(() => {});
    return result;
  }
  async stop(id) {
    const view = this.runtime.view(identity(id));
    for (const run of view.runs) if (["queued", "running", "deferred"].includes(run.state)) this.runtime.cancel({ ...identity(id), runId: run.id });
  }
  async cancelSession(id) { return this.stop(id); }
  cancelRun(id) {
    if (!this.owns(id)) return false;
    const runId = id.slice(prefix.length);
    const row = this.runtime.store.db.prepare("SELECT r.worker_id FROM runs r JOIN workers w ON w.id=r.worker_id WHERE r.id=? AND w.user_id=?").get(runId, USER);
    if (!row) throw invalid("Run was not found", "not_found");
    this.runtime.cancel({ userId: USER, workerId: row.worker_id, runId });
    return true;
  }
  async history(id, { before, limit = 100 } = {}) {
    const all = this.records(this.runtime.view(identity(id))).messages;
    const index = before ? all.findIndex(message => message.id === before) : -1;
    const preceding = index < 0 ? all : all.slice(0, index);
    return { messages: preceding.slice(-limit), hasMore: preceding.length > limit };
  }
}

export class WorkerSources {
  constructor(sources) { this.sources = sources.filter(Boolean); }
  source(id) {
    const source = this.sources.find(source => source.owns?.(id) || source.terminalFor(id));
    if (!source) throw invalid("Worker was not found", "not_found");
    return source;
  }
  async read(projects) {
    const results = await Promise.all(this.sources.map(source => source.read(projects)));
    return { workers: results.flatMap(result => result.workers), sessions: results.flatMap(result => result.sessions) };
  }
  terminalFor(id) {
    const source = this.sources.find(source => source.owns?.(id) || source.terminalFor(id));
    return source?.terminalFor(id);
  }
  send(id, text, options) { return this.source(id).send(id, text, options); }
  stop(id) { return this.source(id).stop(id); }
  cancelSession(id) { return this.source(id).cancelSession(id); }
  history(id, options) { return this.source(id).history(id, options); }
  createSession(project, options) {
    const source = this.sources.find(source => !source.available || source.available());
    if (!source) throw invalid("Configure a provider account on this host before creating a session.", "app_not_running");
    return source.createSession(project, options);
  }
}
