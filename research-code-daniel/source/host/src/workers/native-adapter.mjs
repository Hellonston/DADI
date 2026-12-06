import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const LOCAL_USER = "local";

// The native owner atomically replaces this file. Read it for each decision so
// revocation takes effect during a running task, not just on host startup.
export function createNativeWorkerAdapters({
  home,
  registryPath = join(home, "worker-native-registry.json"),
  nativeBin = process.env.HARNESS_NATIVE_BIN,
  spawnProcess = spawn,
  readAccounts = null,
  lookupBinding = () => null,
}) {
  function registry() {
    try {
      const data = JSON.parse(readFileSync(registryPath, "utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data)) return {};
      return data;
    } catch {
      return {};
    }
  }
  function ownedAccounts() {
    try {
      if (readAccounts) return readAccounts();
      if (!nativeBin || !isAbsolute(nativeBin)) return [];
      const token = readFileSync(join(home, "control-token"), "utf8").trim();
      const result = spawnSync(nativeBin, ["worker-owner"], {
        input: JSON.stringify({ token, action: "accounts.list", input: {} }),
        env: { ...process.env, HARNESS_HOME: home },
        encoding: "utf8",
        timeout: 5000,
        maxBuffer: 1048576,
      });
      if (result.status !== 0) return [];
      const accounts = JSON.parse(result.stdout).result;
      return Array.isArray(accounts) ? accounts : [];
    } catch {
      return [];
    }
  }
  function account({ userId, provider, accountId }) {
    if (userId !== LOCAL_USER) return null;
    const record = ownedAccounts().find(
      (item) => item.provider === provider && item.accountId === accountId,
    );
    return typeof record?.configDir === "string" && isAbsolute(record.configDir)
      ? record.configDir
      : null;
  }
  function workspace({ userId, workerId }) {
    if (userId !== LOCAL_USER) return null;
    if (
      typeof workerId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(workerId)
    )
      return null;
    const assignments = registry().workspaces ?? {};
    if (Object.hasOwn(assignments, workerId)) {
      const path = assignments[workerId];
      return typeof path === "string" && isAbsolute(path) ? path : null;
    }
    const binding = lookupBinding({ userId, workerId });
    if (typeof binding?.cwd === "string" && isAbsolute(binding.cwd)) return binding.cwd;
    try {
      const root = join(home, "worker-workspaces");
      const directory = join(root, workerId);
      if (realpathSync(directory) !== join(realpathSync(root), workerId))
        return null;
      return directory;
    } catch {
      return null;
    }
  }
  function prepareWorkspace({ userId, workerId }) {
    if (
      userId !== LOCAL_USER ||
      typeof workerId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(workerId)
    )
      throw new Error("Invalid worker identity");
    try {
      const assignments = registry().workspaces ?? {};
      if (!Object.hasOwn(assignments, workerId) && !lookupBinding({ userId, workerId })) {
        const root = join(home, "worker-workspaces");
        mkdirSync(root, { recursive: true, mode: 0o700 });
        mkdirSync(join(root, workerId), { recursive: true, mode: 0o700 });
      }
      const path = workspace({ userId, workerId });
      if (!path || !statSync(path).isDirectory()) throw new Error("Workspace unavailable");
      accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
    } catch {
      throw Object.assign(new Error("I couldn't prepare my workspace on this computer. Can you restore my workspace access, or choose an available project? Once access is restored, tap Retry run and I'll continue."), { code: "workspace_unavailable" });
    }
  }

  async function callNative(input, signal) {
    if (!nativeBin || !isAbsolute(nativeBin) || input.userId !== LOCAL_USER)
      throw Object.assign(new Error("Native integration unavailable"), {
        code: "forbidden",
      });
    const token = readFileSync(join(home, "control-token"), "utf8").trim();
    return new Promise((resolve, reject) => {
      const child = spawnProcess(nativeBin, ["worker-native-integration"], {
        env: { ...process.env, HARNESS_HOME: home },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "",
        done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => {
        child.kill();
        finish(
          Object.assign(new Error("Native integration request aborted"), {
            code: "forbidden",
          }),
        );
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(new Error("Native integration timed out"));
      }, 30000);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.length > 2000000) {
          child.kill();
          finish(new Error("Native integration response too large"));
        }
      });
      child.stderr.resume();
      child.on("error", () =>
        finish(new Error("Native integration unavailable")),
      );
      child.on("close", (code) => {
        if (code !== 0)
          return finish(
            Object.assign(
              new Error("Native integration access denied or unavailable"),
              { code: "forbidden" },
            ),
          );
        try {
          finish(null, JSON.parse(output));
        } catch {
          finish(new Error("Invalid native integration response"));
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({ ...input, token }));
    });
  }
  function projectForWorker({ userId, workerId }) {
    const root = workspace({ userId, workerId });
    if (!root) return null;
    const binding = lookupBinding({ userId, workerId });
    try {
      const actual = realpathSync(root);
      if (binding && realpathSync(binding.cwd) === actual) return binding.projectId;
      const matches = Object.entries(registry().projects ?? {}).filter(
        ([, path]) => {
          try {
            return typeof path === "string" && realpathSync(path) === actual;
          } catch {
            return false;
          }
        },
      );
      return matches.length === 1 ? matches[0][0] : null;
    } catch {
      return null;
    }
  }
  const secretStore = {
    async get({ userId, workerId, integrationId, accountId, ref }) {
      if (!nativeBin || !isAbsolute(nativeBin) || userId !== LOCAL_USER)
        throw Object.assign(new Error("Native secret broker unavailable"), {
          code: "forbidden",
        });
      const token = readFileSync(join(home, "control-token"), "utf8").trim();
      return new Promise((resolve, reject) => {
        const child = spawnProcess(nativeBin, ["worker-secret"], {
          env: { ...process.env, HARNESS_HOME: home },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let output = "",
          done = false;
        const finish = (error, value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(value);
        };
        const timer = setTimeout(() => {
          child.kill();
          finish(new Error("Native secret broker timed out"));
        }, 10000);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          output += chunk;
          if (output.length > 131072) {
            child.kill();
            finish(new Error("Native secret response too large"));
          }
        });
        child.on("error", () =>
          finish(new Error("Native secret broker unavailable")),
        );
        child.on("close", (code) => {
          if (code !== 0)
            return finish(
              Object.assign(new Error("Native secret access denied"), {
                code: "forbidden",
              }),
            );
          try {
            const value = JSON.parse(output).secret;
            if (typeof value !== "string") throw new Error();
            finish(null, value);
          } catch {
            finish(new Error("Invalid native secret response"));
          }
        });
        child.stdin.on("error", () => {});
        child.stdin.end(
          JSON.stringify({
            token,
            userId,
            workerId,
            integrationId,
            accountId,
            secretRef: ref,
          }),
        );
      });
    },
  };
  return {
    secretStore,
    prepareWorkspace,
    integrationAccounts({ userId, workerId, integrationId, secretRef }) {
      if (!workspace({ userId, workerId })) return [];
      const prefix = `${workerId}:${integrationId}:`,
        suffix = `:${secretRef}`;
      return Object.keys(registry().secrets ?? {})
        .filter((key) => key.startsWith(prefix) && key.endsWith(suffix))
        .map((key) => key.slice(prefix.length, -suffix.length))
        .filter(Boolean);
    },
    nativeCatalog({ userId }) {
      return callNative({ userId, action: "catalog" });
    },
    async nativeExecute({
      userId,
      workerId,
      integrationId,
      revision,
      accountId,
      operation,
      signal,
    }) {
      if (!workspace({ userId, workerId }))
        throw Object.assign(new Error("Worker workspace unavailable"), {
          code: "forbidden",
        });
      return callNative(
        {
          userId,
          workerId,
          integrationId,
          revision,
          accountId,
          operation,
          action: "execute",
        },
        signal,
      );
    },
    projectForWorker,
    modelAccounts() {
      return ownedAccounts().filter(({ configDir }) => typeof configDir === "string" && isAbsolute(configDir));
    },
    accounts() {
      return Object.keys(registry().accounts ?? {}).flatMap(key => {
        const [provider, accountId] = key.split(":");
        return account({ userId: LOCAL_USER, provider, accountId }) ? [{ provider, accountId }] : [];
      });
    },
    authorizeWorker({ userId, workerId, projectId }) {
      const root = workspace({ userId, workerId });
      if (!root) return false;
      // Personal workers can receive skills from owned projects outside their workspace.
      return (
        projectId === undefined ||
        typeof registry().projects?.[projectId] === "string" ||
        projectForWorker({ userId, workerId }) === projectId
      );
    },
    authorizeIntegrationAccount({
      userId,
      workerId,
      integrationId,
      accountId,
    }) {
      if (!workspace({ userId, workerId })) return false;
      const prefix = `${workerId}:${integrationId}:${accountId}:`;
      return Object.keys(registry().secrets ?? {}).some((key) =>
        key.startsWith(prefix),
      );
    },
    authorizeProject({ userId, projectId, source }) {
      if (userId !== LOCAL_USER) return false;
      const root = registry().projects?.[projectId];
      if (
        typeof root !== "string" ||
        !isAbsolute(root) ||
        typeof source !== "string"
      )
        return false;
      try {
        const path = relative(realpathSync(root), realpathSync(source));
        return (
          path === "" ||
          (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path))
        );
      } catch {
        return false;
      }
    },
    allowOrigin() {
      return false;
    },
    listAccounts({ userId, provider }) {
      if (userId !== LOCAL_USER) return [];
      return ownedAccounts()
        .filter((item) => item.provider === provider)
        .map(({ provider, accountId }) => ({ provider, accountId }));
    },
    authorizeAccount(identity) {
      return account(identity) !== null;
    },
    resolveGrants({ userId, workerId, integrations }) {
      if (!workspace({ userId, workerId })) return [];
      const allowed = registry().grants?.[workerId];
      if (!Array.isArray(allowed)) return [];
      const assigned = new Set(
        (integrations ?? []).map(({ id, revision }) => `${id}@${revision}:`),
      );
      return allowed.filter(
        (grant) =>
          typeof grant === "string" &&
          (grant === "broker" ||
            grant === "browser" ||
            grant === "catalog.write" ||
            [...assigned].some((prefix) => grant.startsWith(prefix))),
      );
    },
    async resolveAccount(identity) {
      const configDir = account(identity);
      if (!configDir)
        throw Object.assign(new Error("Provider account is unavailable"), {
          code: "forbidden",
        });
      return { configDir };
    },
    async resolveWorkspace(identity) {
      const path = workspace(identity);
      if (!path)
        throw Object.assign(new Error("Worker workspace is unavailable"), {
          code: "forbidden",
        });
      return path;
    },
  };
}
