import { spawn } from "node:child_process";

export async function codexModels({ binary, configDir, spawnProcess = spawn, timeoutMs = 20000 }) {
  const child = spawnProcess(binary, ["-c", 'cli_auth_credentials_store="file"', "app-server"], {
    env: { HOME: process.env.HOME, PATH: process.env.PATH, CODEX_HOME: configDir, LANG: "en_US.UTF-8" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let sequence = 0;
  let buffer = "";
  const requests = new Map();
  const fail = () => {
    for (const { reject } of requests.values()) reject(Object.assign(new Error("Codex model discovery is unavailable. Retry or reconnect the provider."), { code: "unavailable" }));
    requests.clear();
  };
  child.on("error", fail);
  child.on("close", fail);
  child.stdin.on("error", fail);
  child.stderr.resume();
  child.stdout.on("data", chunk => {
    buffer += chunk.toString();
    if (Buffer.byteLength(buffer) > 2097152) { fail(); child.kill(); return; }
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const pending = requests.get(message.id);
      if (!pending) continue;
      requests.delete(message.id);
      if (message.error) pending.reject(Object.assign(new Error("Codex rejected model discovery. Reconnect the provider and retry."), { code: "unavailable" }));
      else pending.resolve(message.result);
    }
  });
  const timer = setTimeout(() => { fail(); child.kill(); }, timeoutMs);
  timer.unref?.();
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    requests.set(id, { resolve, reject });
    send({ id, method, params });
  });
  try {
    await call("initialize", { clientInfo: { name: "harness", title: "Harness", version: "1.1" } });
    send({ method: "initialized", params: {} });
    const account = await call("account/read", {});
    if (!account?.account) throw Object.assign(new Error("Connect Codex in Settings before choosing a model."), { code: "unavailable" });
    const result = [];
    const seen = new Set();
    let cursor;
    for (let page = 0; page < 16; page++) {
      const response = await call("model/list", { ...(cursor ? { cursor } : {}), includeHidden: false });
      if (!Array.isArray(response?.data)) throw Error("Invalid Codex model catalog");
      for (const row of response.data) {
        const model = row.model ?? row.slug ?? row.id;
        if (row.hidden || typeof model !== "string" || !model || seen.has(model)) continue;
        seen.add(model);
        result.push({ model, name: row.displayName ?? row.name ?? model, isDefault: row.isDefault === true });
      }
      const next = response.nextCursor;
      if (!next) return result.sort((left, right) => Number(right.isDefault) - Number(left.isDefault));
      if (typeof next !== "string" || next === cursor) throw Error("Invalid Codex model cursor");
      cursor = next;
    }
    throw Error("Codex model catalog exceeds its page limit");
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
    killTimer.unref?.();
    child.once("close", () => clearTimeout(killTimer));
  }
}

export function createProviderModels({ authority, binary, discover = codexModels, now = Date.now }) {
  const cache = new Map();
  const accounts = () => (authority.modelAccounts?.() ?? authority.accounts()).filter(account => account.provider === "codex");
  const unavailable = () => Object.assign(new Error("Codex model discovery is temporarily unavailable. Retry or reconnect the provider."), { code: "unavailable", retryableIdempotency: true });
  async function modelsFor(account) {
    const { configDir } = account.configDir ? account : await authority.resolveAccount({ userId: "local", ...account });
    const key = JSON.stringify([account.provider, account.accountId, configDir]);
    let entry = cache.get(key);
    if (!entry || entry.expiresAt <= now()) {
      entry = { promise: Promise.resolve().then(() => discover({ binary, configDir })), expiresAt: now() + 30000 };
      cache.set(key, entry);
    }
    try { return (await entry.promise).map(model => ({ provider: account.provider, accountId: account.accountId, ...model })); }
    catch {
      if (cache.get(key) === entry) cache.delete(key);
      throw unavailable();
    }
  }
  return {
    async list() {
      const results = await Promise.allSettled(accounts().map(modelsFor));
      const choices = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
      if (!choices.length && results.some(result => result.status === "rejected")) throw unavailable();
      return choices;
    },
    async require(target) {
      const account = accounts().find(account => account.provider === target.provider && account.accountId === target.accountId);
      const found = account && (await modelsFor(account)).find(choice => choice.model === target.model);
      if (!found) throw Object.assign(new Error("Choose a model from the connected provider on this host."), { code: "invalid_params" });
      return found;
    },
  };
}
