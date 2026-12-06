import { DatabaseSync } from "node:sqlite";
import { readFileSync, statSync } from "node:fs";
import { chmod, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { readJson, writeJsonAtomic } from "../files.mjs";
import { createNativeWorkerAdapters } from "./native-adapter.mjs";
import { invalid, object, text } from "./validation.mjs";

const identifier = value => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw invalid("Invalid identifier");
  return value;
};

export class HeadlessOwner {
  constructor({ home, userHome = homedir(), appData = join(home, "owner") }) {
    this.home = home;
    this.userHome = userHome;
    this.appData = appData;
    this.path = join(home, "worker-native-registry.json");
    this.tail = Promise.resolve();
  }

  async open() {
    await mkdir(this.appData, { recursive: true, mode: 0o700 });
    this.vault = new DatabaseSync(join(this.appData, "secrets.db"));
    await chmod(join(this.appData, "secrets.db"), 0o600);
    this.vault.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS secrets(ref TEXT NOT NULL,account TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(ref,account))");
    await writeJsonAtomic(join(this.home, "owner-mode.json"), { version: 1, mode: "headless" }, { mode: 0o600 });
    return this;
  }

  async registry() {
    const empty = { accounts: {}, workspaces: {}, projects: {}, grants: {}, secrets: {} };
    return { ...empty, ...await readJson(this.path, empty) };
  }

  async request(action, input) {
    if (action === "discovery") return {
      assignments: { inputSchema: { type: "object", additionalProperties: false }, effect: "Read host-owned assignments" },
      assign: { kinds: ["account", "workspace", "project", "grants", "secret"], effect: "Replace one assignment", retry: "Repeating the same assignment has the same effect" },
      storeSecret: { required: ["integrationId", "accountId", "secretRef", "secret"], effect: "Store a private credential without returning it" },
    };
    if (action === "assignments") {
      object(input, []);
      const registry = await this.registry();
      return {
        accounts: Object.keys(registry.accounts).map(key => { const [provider, accountId] = key.split(":"); return { provider, accountId }; }),
        workspaces: Object.fromEntries(Object.entries(registry.workspaces).filter(([, path]) => path !== "")), projects: registry.projects, grants: registry.grants,
        secretAssignments: Object.keys(registry.secrets),
      };
    }
    if (action === "storeSecret") {
      object(input, ["integrationId", "accountId", "secretRef", "secret"]);
      identifier(input.integrationId);
      const account = identifier(input.accountId);
      if (!/^[A-Za-z0-9._@-]{1,128}$/.test(input.secretRef)) throw invalid("Invalid secret reference");
      const value = text(input.secret, "secret", 65536);
      this.vault.prepare("INSERT INTO secrets VALUES(?,?,?) ON CONFLICT(ref,account) DO UPDATE SET value=excluded.value").run(input.secretRef, account, value);
      if (this.vault.prepare("SELECT value FROM secrets WHERE ref=? AND account=?").get(input.secretRef, account)?.value !== value) throw new Error("Secret readback failed");
      return { stored: true };
    }
    if (action !== "assign") throw invalid("Unknown owner action");
    const operation = this.tail.catch(() => {}).then(async () => {
      const registry = await this.registry();
      await this.assign(registry, input);
      await writeJsonAtomic(this.path, registry, { mode: 0o600 });
      return this.request("assignments", {});
    });
    this.tail = operation;
    return operation;
  }

  async assign(registry, input) {
    if (input?.kind === "grants") {
      object(input, ["kind", "workerId", "grants"]);
      const workerId = identifier(input.workerId);
      if (!Array.isArray(input.grants) || input.grants.length > 256 || input.grants.some(g => typeof g !== "string" || !g || g.length > 512)) throw invalid("Invalid grants");
      registry.grants[workerId] = [...new Set(input.grants)];
      return;
    }
    if (typeof input?.enabled !== "boolean") throw invalid("Enabled must be a boolean");
    let collection, key, value;
    switch (input.kind) {
      case "account": {
        object(input, ["kind", "provider", "accountId", "enabled"]);
        const provider = input.provider, accountId = identifier(input.accountId);
        if (!["claude", "codex", "omp"].includes(provider) || (provider === "omp" && accountId !== "default")) throw invalid("Invalid provider account");
        let configDir = provider === "omp" ? this.userHome : join(this.userHome, `.${provider}`);
        if (accountId !== "default") configDir = join(this.appData, "provider-accounts", provider, accountId);
        if (input.enabled && !(await stat(configDir).catch(() => null))?.isDirectory()) throw invalid("Provider account directory is unavailable");
        collection = "accounts"; key = `${provider}:${accountId}`;
        value = { configDir, profileMarker: accountId === "default" ? null : configDir };
        break;
      }
      case "workspace":
      case "project": {
        const field = input.kind === "workspace" ? "workerId" : "projectId";
        object(input, ["kind", field, "path", "enabled"]);
        key = identifier(input[field]);
        collection = input.kind === "workspace" ? "workspaces" : "projects";
        if (input.enabled) {
          if (!isAbsolute(input.path ?? "")) throw invalid("An absolute directory is required");
          value = await realpath(input.path);
          if (!(await stat(value)).isDirectory()) throw invalid("A directory is required");
        }
        break;
      }
      case "secret":
        object(input, ["kind", "workerId", "integrationId", "accountId", "secretRef", "enabled"]);
        for (const field of ["workerId", "integrationId", "accountId"]) identifier(input[field]);
        if (!/^[A-Za-z0-9._@-]{1,128}$/.test(input.secretRef)) throw invalid("Invalid secret reference");
        collection = "secrets"; key = `${input.workerId}:${input.integrationId}:${input.accountId}:${input.secretRef}`; value = [];
        break;
      default: throw invalid("Unknown assignment kind");
    }
    registry[collection] ??= {};
    if (input.enabled) registry[collection][key] = value;
    else if (collection === "workspaces") registry.workspaces[key] = "";
    else delete registry[collection][key];
  }

  adapters(options = {}) {
    const readAccounts = () => {
      let accounts;
      try { accounts = JSON.parse(readFileSync(this.path, "utf8")).accounts ?? {}; }
      catch (error) { if (error.code !== "ENOENT") throw error; accounts = {}; }
      return Object.entries(accounts).map(([key, value]) => {
        const [provider, accountId] = key.split(":");
        return { ...value, provider, accountId };
      });
    };
    const native = createNativeWorkerAdapters({ home: this.home, nativeBin: null, readAccounts, ...options });
    return {
      ...native,
      modelAccounts: () => {
        const assigned = readAccounts();
        const defaults = ["codex", "claude"].flatMap(provider => {
          const configDir = join(this.userHome, `.${provider}`);
          return !assigned.some(account => account.provider === provider && account.accountId === "default") && statSync(configDir, { throwIfNoEntry: false })?.isDirectory()
            ? [{ provider, accountId: "default", configDir }] : [];
        });
        return [...assigned, ...defaults];
      },
      nativeCatalog: async () => [],
      nativeExecute: undefined,
      secretStore: { get: async identity => {
        const registry = await this.registry();
        if (!native.authorizeIntegrationAccount(identity) || !Object.hasOwn(registry.secrets, `${identity.workerId}:${identity.integrationId}:${identity.accountId}:${identity.ref}`)) throw invalid("Secret access denied", "forbidden");
        return this.vault.prepare("SELECT value FROM secrets WHERE ref=? AND account=?").get(identity.ref, identity.accountId)?.value ?? null;
      } },
    };
  }

  async close() { await this.tail.catch(() => {}); this.vault.close(); }
}
