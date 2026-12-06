import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexModels, createProviderModels } from "../src/providers/codex-models.mjs";
import { createWorkerPlatform } from "../src/workers/platform.mjs";
import { DurableWorkersProvider } from "../src/providers/durable-workers.mjs";
import { createMobileWorkspace } from "../src/mobile-workspace.mjs";
import { validateParams } from "../../protocol/src/envelope.mjs";
import { createRpcDispatcher } from "../src/rpc.mjs";
import { IdempotencyStore } from "../src/storage.mjs";
import { ulid } from "../../protocol/src/ulid.mjs";

test("model discovery follows the desktop handshake, pages, hides private models, and keeps provider keys out", async () => {
  const calls = [];
  let stopped = false;
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = () => { stopped = true; setImmediate(() => child.emit("close", 0)); };
  child.stdin.on("data", bytes => {
    for (const line of bytes.toString().trim().split("\n")) {
      const message = JSON.parse(line); calls.push(message);
      if (!message.id) continue;
      const result = message.method === "initialize" ? {} : message.method === "account/read" ? { account: { type: "chatgpt" } } : message.params.cursor ? { data: [{ model: "second", displayName: "Second", isDefault: true }], nextCursor: null } : { data: [{ model: "first", displayName: "First" }, { model: "hidden", hidden: true }], nextCursor: "next" };
      setImmediate(() => child.stdout.write(JSON.stringify({ id: message.id, result }) + "\n"));
    }
  });
  const result = await codexModels({ binary: "/owned/codex", configDir: "/owned/account", spawnProcess: (binary, args, options) => {
    assert.equal(binary, "/owned/codex"); assert.equal(args.at(-1), "app-server");
    assert.equal(options.env.CODEX_HOME, "/owned/account");
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    return child;
  } });
  assert.deepEqual(result.map(model => model.model), ["second", "first"]);
  assert.deepEqual(calls.map(call => call.method), ["initialize", "initialized", "account/read", "model/list", "model/list"]);
  assert.equal(stopped, true);
});

test("model catalogs coalesce concurrent reads and remain scoped to registered accounts", async () => {
  let accounts = [{ provider: "codex", accountId: "phone" }];
  let discoveries = 0;
  const modelCatalog = createProviderModels({
    authority: { accounts: () => accounts, resolveAccount: async ({ accountId }) => ({ configDir: `/owned/${accountId}` }) },
    binary: "/codex", discover: async ({ configDir }) => { discoveries++; return [{ model: configDir, name: "Model", isDefault: true }]; },
  });
  await Promise.all([modelCatalog.list(), modelCatalog.list()]);
  assert.equal(discoveries, 1);
  accounts = [{ provider: "codex", accountId: "work" }];
  assert.equal((await modelCatalog.list())[0].model, "/owned/work");
  await assert.rejects(modelCatalog.require({ provider: "codex", accountId: "phone", model: "/owned/phone" }), { code: "invalid_params" });
  assert.equal(discoveries, 2);
});

test("selected model sessions use the real chosen account alongside a fixture and retain the choice after restart", async t => {
  const home = await mkdtemp(join(tmpdir(), "model-session-"));
  let platform = await createWorkerPlatform({ home, start: false, executor: async () => ({ content: "Real adapter fixture" }), authorizeAccount: () => true, resolveGrants: () => [] });
  t.after(async () => { await platform.close(); await rm(home, { recursive: true, force: true }); });
  const authority = { accounts: () => [{ provider: "claude", accountId: "fixture" }, { provider: "codex", accountId: "phone" }], projectForWorker: () => "project" };
  let provider = new DurableWorkersProvider({ platform, authority, onOutput: () => {} });
  const target = { provider: "codex", accountId: "phone", model: "discovered-model" };
  const workspace = createMobileWorkspace({ platform, catalog: {}, owner: async () => ({}), projects: () => [{ id: "project", path: home }], scheduler: {}, providerModels: { require: async selected => assert.deepEqual(selected, target) }, createSession: (project, input) => provider.createSession(project, input) });
  const input = { projectId: "project", mode: "action", title: "Actual Codex", target };
  const first = (await workspace.request("sessions.create", input, "stable-session")).value;
  assert.equal(first.engine, "codex"); assert.equal(first.model, target.model);
  assert.equal((await workspace.request("sessions.create", input, "stable-session")).value.id, first.id);
  const worker = platform.runtime.view({ userId: "local", workerId: first.id.slice("durable:".length) }).worker;
  assert.equal(worker.accountId, "phone");
  await platform.close();
  platform = await createWorkerPlatform({ home, start: false, executor: async () => ({ content: "Reply" }), authorizeAccount: () => true, resolveGrants: () => [] });
  provider = new DurableWorkersProvider({ platform, authority, onOutput: () => {} });
  assert.equal(provider.records(platform.runtime.view({ userId: "local", workerId: worker.id })).session.model, target.model);
  assert.throws(() => validateParams("workspace.read", { action: "sessions.create", input }));
  await assert.rejects(provider.createSession({ id: "project", path: home }, { mode: "action", title: "No account", target: { ...target, accountId: "foreign" } }), { code: "unavailable" });
});

test("a temporary catalog failure retries the same session receipt after recovery without caching failure", async t => {
  const home = await mkdtemp(join(tmpdir(), "model-recovery-"));
  const platform = await createWorkerPlatform({ home, start: false, executor: async () => ({ content: "Reply" }), authorizeAccount: () => true, resolveGrants: () => [] });
  t.after(async () => { await platform.close(); await rm(home, { recursive: true, force: true }); });
  const authority = { accounts: () => [{ provider: "codex", accountId: "phone" }], resolveAccount: async () => ({ configDir: home }), projectForWorker: () => "project" };
  let attempts = 0;
  const models = createProviderModels({ authority, discover: async () => {
    if (++attempts === 1) throw Error("Temporary CLI failure");
    return [{ model: "available", name: "Available", isDefault: true }];
  } });
  const provider = new DurableWorkersProvider({ platform, authority, onOutput: () => {} });
  const workspace = createMobileWorkspace({ platform, catalog: {}, scheduler: {}, projects: () => [{ id: "project", path: home }], providerModels: models, createSession: (project, input) => provider.createSession(project, input) });
  const idempotency = await new IdempotencyStore({ path: join(home, "rpc-idempotency.json") }).open();
  const dispatch = createRpcDispatcher({ devices: { get: () => ({ access: "owner", scope: { projects: "all" } }) }, idempotency, mobileWorkspace: workspace });
  const replies = [];
  const peer = { deviceId: "phone", session: { send: async value => replies.push(value) } };
  const request = { id: ulid(), idem: ulid(), method: "workspace.mutate", params: { action: "sessions.create", input: { projectId: "project", mode: "action", target: { provider: "codex", accountId: "phone", model: "available" } } } };
  await dispatch(peer, request);
  assert.equal(replies.at(-1).error.code, "unavailable");
  assert.equal(idempotency.entries.size, 0);
  await dispatch(peer, request);
  assert.equal(replies.at(-1).ok, true, JSON.stringify(replies.at(-1)));
  const first = replies.at(-1).result.value;
  await dispatch(peer, request);
  assert.equal(replies.at(-1).result.value.id, first.id);
  assert.equal(platform.runtime.list({ userId: "local" }).length, 1);
});
