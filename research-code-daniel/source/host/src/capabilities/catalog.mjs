import { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  link,
  lstat,
  readFile,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { canonical } from "../../../protocol/src/canonical.mjs";
import { invalid, text } from "../workers/validation.mjs";
import { validateValue } from "./validation.mjs";
import { integration } from "../integrations/definition.mjs";
import { executeManaged } from "../integrations/execute.mjs";
import { pinSkill, materializeSkill } from "./skills.mjs";
import { importProjectSkill } from "./project-skill.mjs";
import { executeHttp } from "./transport.mjs";

// Adapters must check live ownership and grants, not cached worker state.
export class CapabilityCatalog {
  constructor({
    path,
    authorizeWorker,
    authorizeAccount,
    authorizeProject,
    secretStore,
    nativeCatalog = async () => [],
    nativeExecute,
    allowOrigin = () => false,
    deadlineMs = 10000,
    captureSkill,
    bindProject,
    installProjectSkill,
  }) {
    if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 10000)
      throw invalid("Invalid integration deadline");
    if (
      !path ||
      typeof authorizeWorker !== "function" ||
      typeof authorizeAccount !== "function" ||
      typeof authorizeProject !== "function" ||
      typeof secretStore?.get !== "function"
    )
      throw invalid("Catalog adapters are required");
    Object.assign(this, {
      path,
      authorizeWorker,
      authorizeAccount,
      authorizeProject,
      secretStore,
      nativeCatalog,
      nativeExecute,
      allowOrigin,
      deadlineMs,
      captureSkill,
      bindProject,
      installProjectSkill,
    });
  }
  open() {
    this.db = new DatabaseSync(this.path);
    this.path = realpathSync(this.path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS project_skill_imports(user_id TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, record TEXT NOT NULL, files TEXT NOT NULL, result TEXT, PRIMARY KEY(user_id,request_id));
      CREATE TABLE IF NOT EXISTS capabilities(user_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(user_id,kind,id,revision));
      CREATE TABLE IF NOT EXISTS capability_assignments(user_id TEXT NOT NULL, worker_id TEXT NOT NULL, skill_id TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(user_id,worker_id,skill_id));
      CREATE TABLE IF NOT EXISTS skill_snapshots(user_id TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL, files TEXT NOT NULL, PRIMARY KEY(user_id,id,revision));
      CREATE TABLE IF NOT EXISTS skill_installations(user_id TEXT NOT NULL, request_id TEXT NOT NULL, payload TEXT NOT NULL, record TEXT NOT NULL, files TEXT NOT NULL, id_revision TEXT NOT NULL, stage TEXT NOT NULL, PRIMARY KEY(user_id,request_id), UNIQUE(user_id,id_revision));
      CREATE TABLE IF NOT EXISTS capability_receipts(user_id TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, payload TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(user_id,request_id));`);
    return this;
  }
  close() {
    this.db?.close();
    this.db = null;
  }
  checkRevision(userId, id, revision, requestId) {
    const owner = this.db
      .prepare(
        "SELECT request_id FROM skill_installations WHERE user_id=? AND id_revision=?",
      )
      .get(userId, canonical([id, revision]));
    if (owner && owner.request_id !== requestId)
      throw invalid("Revision already reserved", "conflict");
  }
  mutation(userId, requestId, operation, encoded, skill) {
    const old = this.db
      .prepare(
        "SELECT * FROM capability_receipts WHERE user_id=? AND request_id=?",
      )
      .get(userId, requestId);
    const pending = this.db
      .prepare(
        "SELECT * FROM skill_installations WHERE user_id=? AND request_id=?",
      )
      .get(userId, requestId);
    if (
      this.db
        .prepare(
          "SELECT 1 FROM project_skill_imports WHERE user_id=? AND request_id=?",
        )
        .get(userId, requestId)
    )
      throw invalid("Request id collision", "conflict");
    if (old && (old.operation !== operation || old.payload !== encoded))
      throw invalid("Request id collision", "conflict");
    if (pending && (operation !== "createSkill" || pending.payload !== encoded))
      throw invalid("Request id collision", "conflict");
    if (skill) this.checkRevision(userId, skill.id, skill.revision, requestId);
    return { old, pending };
  }
  receipt(userId, requestId, operation, payload, fn, skill) {
    text(userId, "user id");
    text(requestId, "request id");
    const encoded = canonical(payload);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const { old } = this.mutation(
        userId,
        requestId,
        operation,
        encoded,
        skill,
      );
      if (old) {
        this.db.exec("COMMIT");
        return JSON.parse(old.result);
      }
      const result = fn();
      this.db
        .prepare("INSERT INTO capability_receipts VALUES(?,?,?,?,?)")
        .run(userId, requestId, operation, encoded, JSON.stringify(result));
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  put(userId, kind, record, requestId) {
    if (kind === "skill")
      this.checkRevision(userId, record.id, record.revision, requestId);
    const data = canonical(record);
    const old = this.db
      .prepare(
        "SELECT data FROM capabilities WHERE user_id=? AND kind=? AND id=? AND revision=?",
      )
      .get(userId, kind, record.id, record.revision);
    if (old && old.data !== data)
      throw invalid("Revision already exists", "conflict");
    if (!old)
      this.db
        .prepare("INSERT INTO capabilities VALUES(?,?,?,?,?)")
        .run(userId, kind, record.id, record.revision, data);
    return record;
  }
  get(userId, kind, id, revision) {
    const row = this.db
      .prepare(
        "SELECT data FROM capabilities WHERE user_id=? AND kind=? AND id=? AND revision=?",
      )
      .get(userId, kind, id, revision);
    if (!row) throw invalid("Capability not found", "not_found");
    return JSON.parse(row.data);
  }
  list({ userId, kind }) {
    text(userId, "user id");
    if (!["skill", "integration"].includes(kind))
      throw invalid("Invalid capability kind");
    return this.db
      .prepare(
        "SELECT data FROM capabilities WHERE user_id=? AND kind=? ORDER BY id,revision",
      )
      .all(userId, kind)
      .map((r) => JSON.parse(r.data));
  }
  async listIntegrations({ userId }) {
    const native = adaptNativeCatalogV1(await this.nativeCatalog({ userId }));
    const executable = this.list({ userId, kind: "integration" }).map(
      (row) => ({ ...row, driver: row.transport?.kind ?? "http", executable: true }),
    );
    return [...native, ...executable];
  }
  async getIntegration(userId, id, revision) {
    const matches = (await this.listIntegrations({ userId })).filter(
      (row) => row.id === id && row.revision === revision && row.executable,
    );
    if (matches.length !== 1)
      throw invalid(
        matches.length
          ? "Integration reference is ambiguous"
          : "Integration is unavailable",
        "not_found",
      );
    return matches[0];
  }
  createIntegration({ userId, requestId, definition }) {
    const record = integration(definition, { allowOrigin: this.allowOrigin });
    return this.receipt(userId, requestId, "integration", record, () =>
      this.put(userId, "integration", record),
    );
  }
  skillExclusions() {
    return [
      this.path,
      `${this.path}-wal`,
      `${this.path}-shm`,
      `${this.path}.skill-snapshots`,
    ];
  }
  validateSkill({ userId, requestId, id, revision, name, projectId, source }) {
    for (const [k, v] of Object.entries({
      userId,
      requestId,
      id,
      revision,
      name,
      projectId,
      source,
    }))
      text(v, k);
  }
  async createSkill(input) {
    const {
      userId,
      requestId,
      id,
      revision,
      name,
      projectId,
      source,
      content,
    } = input;
    this.validateSkill(input);
    if (
      basename(source) !== "SKILL.md" ||
      typeof content !== "string" ||
      !content.trim() ||
      Buffer.byteLength(content) > 1048576
    )
      throw invalid("Invalid skill content or source");
    const root = await realpath(dirname(source));
    const target = join(root, "SKILL.md");
    if (this.authorizeProject({ userId, projectId, source: root }) !== true)
      throw invalid("Skill source is not authorized", "forbidden");
    const payload = canonical({
      id,
      revision,
      name,
      projectId,
      source: target,
      content,
    });
    let install;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const { old, pending } = this.mutation(
        userId,
        requestId,
        "createSkill",
        payload,
        { id, revision },
      );
      if (old) {
        this.db.exec("COMMIT");
        return JSON.parse(old.result);
      }
      install = pending;
      if (
        !install &&
        this.db
          .prepare(
            "SELECT 1 FROM capabilities WHERE user_id=? AND kind='skill' AND id=? AND revision=?",
          )
          .get(userId, id, revision)
      )
        throw invalid("Revision already exists", "conflict");
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    if (!install) {
      const pin = await pinSkill(root, {
        exclude: this.skillExclusions(),
        override: content,
        capture: this.captureSkill,
      });
      const record = {
        id,
        revision,
        name,
        projectId,
        source: target,
        hash: pin.hash,
      };
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const { old, pending } = this.mutation(
          userId,
          requestId,
          "createSkill",
          payload,
          { id, revision },
        );
        if (old) {
          this.db.exec("COMMIT");
          return JSON.parse(old.result);
        }
        install = pending;
        if (!install) {
          if (
            this.db
              .prepare(
                "SELECT 1 FROM capabilities WHERE user_id=? AND kind='skill' AND id=? AND revision=?",
              )
              .get(userId, id, revision) ||
            this.db
              .prepare(
                "SELECT 1 FROM skill_installations WHERE user_id=? AND id_revision=?",
              )
              .get(userId, canonical([id, revision]))
          )
            throw invalid("Revision already exists", "conflict");
          const stage = join(root, `.harness-skill-${randomUUID()}.tmp`);
          this.db
            .prepare("INSERT INTO skill_installations VALUES(?,?,?,?,?,?,?)")
            .run(
              userId,
              requestId,
              payload,
              canonical(record),
              JSON.stringify(pin.files),
              canonical([id, revision]),
              stage,
            );
          install = {
            payload,
            record: canonical(record),
            files: JSON.stringify(pin.files),
            stage,
          };
        }
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
    }
    const stage = install.stage;
    let ownedStage = false;
    try {
      try {
        await writeFile(stage, content, { flag: "wx", mode: 0o600 });
        ownedStage = true;
      } catch (error) {
        if (
          error.code !== "EEXIST" ||
          !(await lstat(stage)).isFile() ||
          (await readFile(stage, "utf8")) !== content
        )
          throw invalid("Skill staging conflict", "conflict");
        ownedStage = true;
      }
      try {
        await link(stage, target);
      } catch (error) {
        if (error.code !== "EEXIST" && error.code !== "ENOENT") throw error;
        if (
          !(await lstat(target)).isFile() ||
          (await readFile(target, "utf8")) !== content
        )
          throw invalid("Skill source already exists", "conflict");
      }
    } finally {
      if (ownedStage)
        await unlink(stage).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
    }
    const record = JSON.parse(install.record);
    const actual = await pinSkill(target, {
      exclude: this.skillExclusions(),
      capture: this.captureSkill,
    });
    if (actual.path !== target || actual.hash !== record.hash)
      throw invalid("Skill source changed during installation", "conflict");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const { old } = this.mutation(userId, requestId, "createSkill", payload, {
        id,
        revision,
      });
      if (old) {
        this.db.exec("COMMIT");
        return JSON.parse(old.result);
      }
      this.put(userId, "skill", record, requestId);
      this.db
        .prepare("INSERT INTO skill_snapshots VALUES(?,?,?,?)")
        .run(userId, id, revision, install.files);
      this.db
        .prepare("INSERT INTO capability_receipts VALUES(?,?,?,?,?)")
        .run(userId, requestId, "createSkill", payload, JSON.stringify(record));
      this.db
        .prepare(
          "DELETE FROM skill_installations WHERE user_id=? AND request_id=?",
        )
        .run(userId, requestId);
      this.db.exec("COMMIT");
      return record;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  async importProjectSkill(input) {
    return importProjectSkill(this, input);
  }
  async importSkill(input) {
    const { userId, requestId, id, revision, name, projectId, source } = input;
    this.validateSkill(input);
    const resolved = await realpath(source);
    const root = (await lstat(resolved)).isDirectory()
      ? resolved
      : dirname(resolved);
    if (this.authorizeProject({ userId, projectId, source: root }) !== true)
      throw invalid("Skill source is not authorized", "forbidden");
    const pin = await pinSkill(resolved, {
      exclude: this.skillExclusions(),
      capture: this.captureSkill,
    });
    if (
      pin.root !== root ||
      this.authorizeProject({ userId, projectId, source: pin.root }) !== true
    )
      throw invalid("Skill source is not authorized", "forbidden");
    const record = {
      id,
      revision,
      name,
      projectId,
      source: pin.path,
      hash: pin.hash,
    };
    return this.receipt(
      userId,
      requestId,
      "skill",
      record,
      () => {
        this.put(userId, "skill", record);
        this.db
          .prepare("INSERT OR IGNORE INTO skill_snapshots VALUES(?,?,?,?)")
          .run(userId, id, revision, JSON.stringify(pin.files));
        return record;
      },
      { id, revision },
    );
  }
  assignSkill({ userId, requestId, workerId, id, revision, projectId }) {
    for (const [k, v] of Object.entries({ workerId, id, revision, projectId }))
      text(v, k);
    if (this.authorizeWorker({ userId, workerId, projectId }) !== true)
      throw invalid("Worker is not authorized", "forbidden");
    const record = this.get(userId, "skill", id, revision);
    if (record.projectId !== projectId)
      throw invalid("Skill project mismatch", "forbidden");
    if (
      this.authorizeProject({ userId, projectId, source: record.source }) !==
      true
    )
      throw invalid("Skill project is not authorized", "forbidden");
    return this.receipt(
      userId,
      requestId,
      "assign",
      { workerId, id, revision, projectId },
      () => {
        this.db
          .prepare(
            "INSERT INTO capability_assignments VALUES(?,?,?,?) ON CONFLICT(user_id,worker_id,skill_id) DO UPDATE SET revision=excluded.revision",
          )
          .run(userId, workerId, id, revision);
        return { id, revision };
      },
    );
  }
  async resolveSkills({ userId, workerId, projectId, grants }) {
    if (this.authorizeWorker({ userId, workerId, projectId }) !== true)
      throw invalid("Worker is not authorized", "forbidden");
    if (!Array.isArray(grants)) throw invalid("Skill grant snapshot required");
    const rows = this.db
      .prepare(
        "SELECT skill_id,revision FROM capability_assignments WHERE user_id=? AND worker_id=? ORDER BY skill_id",
      )
      .all(userId, workerId);
    const result = [];
    for (const row of rows) {
      if (
        !grants.some(
          (g) => g.id === row.skill_id && g.revision === row.revision,
        )
      )
        continue;
      const record = this.get(userId, "skill", row.skill_id, row.revision);
      if (
        (projectId !== undefined && record.projectId !== projectId) ||
        this.authorizeProject({
          userId,
          projectId: record.projectId,
          source:
            basename(record.source) === "SKILL.md"
              ? dirname(record.source)
              : record.source,
        }) !== true
      )
        throw invalid("Skill project mismatch", "forbidden");
      const pinned = await pinSkill(record.source, {
        exclude: this.skillExclusions(),
        capture: this.captureSkill,
      });
      if (pinned.path !== record.source || pinned.hash !== record.hash)
        throw invalid("Skill source changed", "conflict");
      const snapshot = this.db
        .prepare(
          "SELECT files FROM skill_snapshots WHERE user_id=? AND id=? AND revision=?",
        )
        .get(userId, record.id, record.revision);
      if (!snapshot) throw invalid("Skill snapshot is unavailable", "conflict");
      const source = await materializeSkill(
        `${this.path}.skill-snapshots`,
        JSON.parse(snapshot.files),
        basename(record.source) === "SKILL.md",
      );
      result.push({ ...record, source });
    }
    return result;
  }
  async execute({
    userId,
    workerId,
    accountId,
    id,
    revision,
    operation,
    input,
    origin,
    checkGrant,
    signal,
  }) {
    for (const [k, v] of Object.entries({
      userId,
      workerId,
      accountId,
      id,
      revision,
      operation,
    }))
      text(v, k);
    const d = await this.getIntegration(userId, id, revision);
    const op = d.operations[operation];
    if (!op) throw invalid("Unknown operation");
    const authorized = () =>
      this.authorizeWorker({ userId, workerId }) === true &&
      this.authorizeAccount({
        userId,
        workerId,
        accountId,
        integrationId: id,
      }) === true &&
      typeof checkGrant === "function" &&
      checkGrant(`${id}@${revision}:${op.capability}`) === true;
    if (signal?.aborted) throw invalid("Integration request aborted");
    if (!authorized())
      throw invalid("Capability is not authorized", "forbidden");
    if (d.driver === "native") {
      if (typeof this.nativeExecute !== "function")
        throw invalid("Native capability unavailable", "forbidden");
      validateValue(op.inputSchema, input);
      if (origin !== undefined)
        throw invalid("Origin is not supported for native operations");
      return this.nativeExecute({
        userId,
        workerId,
        integrationId: id,
        revision,
        accountId,
        operation,
        input,
        signal,
      });
    }
    if (d.driver === "http") text(origin, "origin");
    const secret = await this.secretStore.get({
      userId,
      workerId,
      accountId,
      integrationId: id,
      ref: d.auth.vaultRef,
    });
    if (signal?.aborted) throw invalid("Integration request aborted");
    if (typeof secret !== "string" || !secret || /[\r\n]/.test(secret))
      throw invalid("Integration credential unavailable");
    if (!authorized())
      throw invalid("Capability is not authorized", "forbidden");
    if (d.version === 2) return executeManaged({ definition: d, operation, input, origin: origin ?? (d.transport.kind === "mcp" ? new URL(d.transport.endpoint).origin : d.origins[0]), secret, allowOrigin: this.allowOrigin, authorize: authorized, signal, deadlineMs: this.deadlineMs });
    return executeHttp({
      definition: d,
      operation,
      input,
      origin,
      secret,
      allowOrigin: this.allowOrigin,
      authorize: authorized,
      signal,
      deadlineMs: this.deadlineMs,
    });
  }
}

function nativeSvg(svg) {
  if (typeof svg !== "string" || !svg.trim() || Buffer.byteLength(svg) > 128000)
    throw invalid("Invalid SVG");
  return svg;
}

// Native v1 catalog rows are presentation metadata, not executable definitions.
export function adaptNativeCatalogV1(rows) {
  if (!Array.isArray(rows)) throw invalid("Invalid native catalog");
  return rows.map((row) => ({
    id: text(row.id, "id"),
    name: text(row.name, "name"),
    category: text(row.category, "category"),
    svg: nativeSvg(row.svg),
    revision: String(row.revision),
    adapterId: row.adapter_id ?? row.adapterId ?? null,
    driver: "native",
    executable: row.executable === true,
    ...(row.executable === true
      ? {
          capabilities: row.capabilities,
          operations: row.operations,
          auth: row.auth,
        }
      : {}),
  }));
}
