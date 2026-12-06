import { IntegrationMutations } from "./mutations.mjs";
import { createHash, randomUUID } from "node:crypto";
import { invalid, object, text } from "../workers/validation.mjs";

const configFields = [
  "name",
  "provider",
  "accountId",
  "model",
  "instructions",
  "skills",
  "integrations",
  "filesystemMode",
  "appearance",
  "fallbackTargets",
  "role",
  "mode",
];

export class IntegrationConnections {
  constructor({
    catalog,
    runtime,
    owner,
    hostId,
    wake = () => {},
    now = Date.now,
  }) {
    Object.assign(this, { catalog, runtime, owner, hostId, wake, now });
    this.mutations = new IntegrationMutations(catalog.db);
    this.pending = new Set();
    this.activations = new Map();
    catalog.db.exec(
      "CREATE TABLE IF NOT EXISTS integration_connections(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, worker_id TEXT NOT NULL, request_id TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(user_id,worker_id,request_id))",
    );
    for (const entry of catalog.db
      .prepare("SELECT data FROM integration_connections")
      .all()) {
      const row = JSON.parse(entry.data);
      if (row.state === "checking")
        this.save({ ...row, state: "unavailable", checkedAt: null });
      if (row.state === "connected" && row.resumePending) {
        try {
          this.resume(row);
        } catch {
          /* The saved continuation remains pending for a later check. */
        }
      }
    }
  }
  row(id, userId = "local") {
    text(id, "connection id");
    const row = this.catalog.db
      .prepare(
        "SELECT data FROM integration_connections WHERE id=? AND user_id=?",
      )
      .get(id, userId);
    if (!row) throw invalid("Integration connection not found", "not_found");
    return JSON.parse(row.data);
  }
  save(row) {
    this.catalog.db
      .prepare("UPDATE integration_connections SET data=? WHERE id=?")
      .run(JSON.stringify(row), row.id);
    return row;
  }
  view(row) {
    const definition = this.catalog.get(
      row.userId,
      "integration",
      row.integrationId,
      row.revision,
    );
    const url = new URL("harness://integration");
    for (const [key, value] of Object.entries({
      hostId: this.hostId,
      connectionId: row.id,
    }))
      url.searchParams.set(key, value);
    const conversation = new URL("harness://agent");
    conversation.searchParams.set("hostId", this.hostId);
    conversation.searchParams.set("workerId", row.workerId);
    return {
      ...row,
      hostId: this.hostId,
      name: definition.name,
      setup: definition.setup,
      transport: definition.transport,
      probeCost: definition.probe.cost,
      actions: [
        { label: "Open this integration", url: url.toString() },
        { label: "Create your key", url: definition.setup.guideUrl },
        { label: "Continue with your agent", url: conversation.toString() },
      ],
    };
  }
  list({ userId = "local", workerId } = {}) {
    return this.catalog.db
      .prepare(
        "SELECT data FROM integration_connections WHERE user_id=? ORDER BY rowid",
      )
      .all(userId)
      .map((row) => JSON.parse(row.data))
      .filter((row) => !workerId || row.workerId === workerId)
      .map((row) => this.view(row));
  }
  async request({ userId, workerId, requestId, id, revision, operations }) {
    this.runtime.store.worker(userId, workerId);
    text(requestId, "request id", 500);
    const definition = await this.catalog.getIntegration(userId, id, revision);
    if (definition.version !== 2)
      throw invalid("This definition does not describe managed setup");
    if (
      !Array.isArray(operations) ||
      !operations.length ||
      operations.length > 100 ||
      operations.some((operation) => !definition.operations[operation])
    )
      throw invalid("Choose declared integration operations");
    operations = [...new Set(operations)].sort();
    const previous = this.catalog.db
      .prepare(
        "SELECT data FROM integration_connections WHERE user_id=? AND worker_id=? AND request_id=?",
      )
      .get(userId, workerId, requestId);
    if (previous) {
      const row = JSON.parse(previous.data);
      if (
        row.integrationId !== id ||
        row.revision !== revision ||
        JSON.stringify(row.operations) !== JSON.stringify(operations)
      )
        throw invalid("Connection request id collision", "conflict");
      return this.view(row);
    }
    const connectionId = randomUUID();
    const row = {
      id: connectionId,
      userId,
      workerId,
      requestId,
      integrationId: id,
      revision,
      accountId: `connection-${connectionId}`,
      operations,
      state: "needsKey",
      checkedAt: null,
      createdAt: this.now(),
    };
    this.catalog.db
      .prepare("INSERT INTO integration_connections VALUES(?,?,?,?,?)")
      .run(connectionId, userId, workerId, requestId, JSON.stringify(row));
    return this.view(row);
  }
  canExecute({ workerId, id, revision, accountId, operation }) {
    const matches = this.list({ workerId }).filter(
      (row) =>
        row.integrationId === id &&
        row.revision === revision &&
        row.accountId === accountId,
    );
    return (
      matches.length === 1 &&
      matches[0].state === "connected" &&
      (operation === undefined || matches[0].operations.includes(operation))
    );
  }
  async execute(input) {
    if (!this.canExecute(input))
      throw invalid(
        "Connect this integration in the Integrations tab first",
        "forbidden",
      );
    try {
      return await this.catalog.execute(input);
    } catch (error) {
      if (error.reason) {
        const row = this.list({ workerId: input.workerId }).find(
          (row) =>
            row.integrationId === input.id &&
            row.revision === input.revision &&
            row.accountId === input.accountId,
        );
        if (row)
          this.save({
            ...this.row(row.id),
            state: error.reason,
            checkedAt: this.now(),
          });
      }
      throw error;
    }
  }
  async activate(row, definition) {
    const key = JSON.stringify([row.userId, row.workerId]);
    const previous = this.activations.get(key) ?? Promise.resolve();
    const activation = previous
      .catch(() => {})
      .then(async () => {
        const current = this.runtime.store.worker(row.userId, row.workerId);
        const config = Object.fromEntries(
          configFields
            .filter((field) => current[field] !== undefined)
            .map((field) => [field, current[field]]),
        );
        config.integrations = [
          ...current.integrations.filter((ref) => ref.id !== row.integrationId),
          { id: row.integrationId, revision: row.revision },
        ];
        this.runtime.configure({
          userId: row.userId,
          workerId: row.workerId,
          requestId: `integration:${row.id}:configure:${createHash("sha256").update(JSON.stringify(config)).digest("hex")}`,
          config,
        });
        const assignments = await this.owner.request("assignments", {});
        const grants = [
          ...new Set([
            ...(assignments.grants[row.workerId] ?? []),
            ...row.operations.map(
              (operation) =>
                `${row.integrationId}@${row.revision}:${definition.operations[operation].capability}`,
            ),
          ]),
        ];
        await this.owner.request("assign", {
          kind: "grants",
          workerId: row.workerId,
          grants,
        });
      });
    this.activations.set(key, activation);
    try {
      await activation;
    } finally {
      if (this.activations.get(key) === activation)
        this.activations.delete(key);
    }
  }
  resume(row) {
    if (!row.resumePending) return row;
    const definition = this.catalog.get(
      row.userId,
      "integration",
      row.integrationId,
      row.revision,
    );
    this.runtime.submit({
      userId: row.userId,
      workerId: row.workerId,
      requestId: `integration:${row.id}:resume:${row.credentialVersion}`,
      content: `Harness connected ${definition.name} on host ${this.hostId}. Harness already completed the declared live connection probe successfully. Do not repeat the probe or credential setup. Read harness-host broker discovery and report completion with the app link, then continue only other unfinished user work.`,
    });
    row = this.save({ ...row, resumePending: false });
    queueMicrotask(() => this.wake());
    return row;
  }
  async ownerRequest(action, rawInput, requestId = rawInput.requestId) {
    const { requestId: _requestId, ...input } = rawInput;
    if (action === "list") {
      object(input, []);
      return this.list();
    }
    object(input, action === "connect" ? ["connectionId", "secret"] : ["connectionId"]);
    if (action === "connect") {
      text(input.secret, "credential", 65536);
      if (/[\r\n]/.test(input.secret)) throw invalid("The credential must fit on one line");
    }
    return this.mutations.run(requestId, action, input, recovery => this.apply(action, input, recovery));
  }
  async apply(action, input, { recovered, credentialVersion, checkpoint }) {
    let row = this.row(input.connectionId);
    this.runtime.store.worker(row.userId, row.workerId);
    if (recovered && (row.credentialVersion !== credentialVersion || row.state === "disconnected"))
      throw invalid("This connection request was superseded", "conflict");
    if (this.pending.has(row.id))
      throw invalid("Connection setup is already running", "conflict");
    this.pending.add(row.id);
    try {
      const definition = this.catalog.get(
        row.userId,
        "integration",
        row.integrationId,
        row.revision,
      );
      if (action === "disconnect") {
        row = this.save({
          ...row,
          state: "disconnected",
          checkedAt: this.now(),
        });
        await this.owner.request("assign", {
          kind: "secret",
          workerId: row.workerId,
          integrationId: row.integrationId,
          accountId: row.accountId,
          secretRef: definition.auth.vaultRef,
          enabled: false,
        });
        return this.view(row);
      }
      if (!["connect", "check"].includes(action))
        throw invalid("Unknown integration action");
      if (!recovered && action === "connect") {
        text(input.secret, "credential", 65536);
        if (/[\r\n]/.test(input.secret))
          throw invalid("The credential must fit on one line");
        row = this.save({
          ...row,
          credentialVersion: (row.credentialVersion ?? 0) + 1,
          resumePending: true,
          state: "checking",
        });
        await this.owner.request("storeSecret", {
          integrationId: row.integrationId,
          accountId: row.accountId,
          secretRef: definition.auth.vaultRef,
          secret: input.secret,
        });
        await this.owner.request("assign", {
          kind: "secret",
          workerId: row.workerId,
          integrationId: row.integrationId,
          accountId: row.accountId,
          secretRef: definition.auth.vaultRef,
          enabled: true,
        });
      } else if (
        !recovered && ![
          "connected",
          "unavailable",
          "quotaReached",
          "scopeDenied",
          "expired",
        ].includes(row.state)
      )
        throw invalid("Enter a credential before checking this connection");
      row = this.save({ ...row, state: "checking" });
      try {
        if (!recovered) await this.catalog.execute({
          userId: row.userId,
          workerId: row.workerId,
          accountId: row.accountId,
          id: row.integrationId,
          revision: row.revision,
          operation: definition.probe.operation,
          input: definition.probe.input,
          origin:
            definition.transport.kind === "http"
              ? definition.origins[0]
              : undefined,
          checkGrant: () => this.row(row.id).state === "checking",
        });
      } catch (error) {
        return this.view(
          this.save({
            ...row,
            state: error.reason ?? "unavailable",
            checkedAt: this.now(),
          }),
        );
      }
      checkpoint(row.credentialVersion);
      await this.activate(row, definition);
      row = this.save({
        ...row,
        state: "connected",
        checkedAt: this.now(),
        resumePending: action === "connect" || row.resumePending === true,
      });
      try { row = this.resume(row); } catch { /* The durable intent is recovered on restart or Check. */ }
      return this.view(row);
    } catch (error) {
      const latest = this.row(row.id);
      if (latest.state === "checking")
        this.save({ ...latest, state: "unavailable", checkedAt: this.now() });
      throw error;
    } finally {
      this.pending.delete(row.id);
    }
  }
}
