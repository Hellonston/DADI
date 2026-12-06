import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkerPlatform } from "../src/workers/platform.mjs";
import { createMobileWorkspace, requireWorkspaceDevice } from "../src/mobile-workspace.mjs";
import { createScheduler } from "../src/scheduler/service.mjs";
import { createRpcDispatcher } from "../src/rpc.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "mobile-workspace-"));
  const platform = await createWorkerPlatform({ home, start: false, pollIntervalMs: 0, executor: async ({ message }) => ({ content: `Actual ${message.content}` }), authorizeAccount: () => true, resolveGrants: () => [] });
  const scheduler = await createScheduler({ home, start: false, pollIntervalMs: 0 });
  t.after(async () => { await scheduler.close(); if (platform.runtime.store.db) await platform.close(); await rm(home, { recursive: true, force: true }); });
  const assignments = { accounts: [], workspaces: {}, projects: { project: home }, grants: {}, secretAssignments: [] };
  const owner = async (action, input) => {
    if (action === "assignments") return structuredClone(assignments);
    if (action === "assign") {
      if (input.kind === "account") assignments.accounts.push({ provider: input.provider, accountId: input.accountId });
      if (input.kind === "workspace") assignments.workspaces[input.workerId] = input.path;
      if (input.kind === "grants") assignments.grants[input.workerId] = input.grants;
      return {};
    }
    throw new Error("Unexpected owner effect");
  };
  const dependencies = { platform, scheduler, owner, projects: () => [{ id: "project", path: home }], catalog: { list: () => [], listIntegrations: async () => [] } };
  return { ...dependencies, workspace: createMobileWorkspace(dependencies), home };
}

const config = { name: "Atlas", provider: "codex", accountId: "default", model: "test", instructions: "" };

test("mobile edits an existing managed agent without a project binding and persists every profile field", async (t) => {
  const f = await fixture(t);
  const worker = f.platform.runtime.create({ userId: "local", requestId: "managed-agent", config });
  const edited = { ...config, name: "Orion", instructions: "Review the release and explain the result.", role: "Reviewer", appearance: { shape: "circle", color: "rose", image: null } };
  const input = { workerId: worker.id, config: edited, catalogWrite: false };
  const result = (await f.workspace.request("agents.configure", input, "edit-profile")).value;
  assert.equal(result.complete, true);
  for (const key of ["name", "instructions", "role", "appearance"]) assert.deepEqual(result.worker[key], edited[key]);
  assert.deepEqual((await f.workspace.request("agents.configure", input, "edit-profile")).value, result);
  await f.platform.close();
  const reopened = await createWorkerPlatform({ home: f.home, start: false, pollIntervalMs: 0, executor: async () => ({ content: "Unused fixture output" }), authorizeAccount: () => true, resolveGrants: () => [] });
  try {
    const saved = reopened.runtime.view({ userId: "local", workerId: worker.id }).worker;
    for (const key of ["name", "instructions", "role", "appearance"]) assert.deepEqual(saved[key], edited[key]);
    assert.equal(reopened.runtime.list({ userId: "local" }).length, 1);
  } finally { await reopened.close(); }
});

test("mobile creates configured agents and live Teams through canonical execution", async (t) => {
  const f = await fixture(t);
  const saved = (await f.workspace.request("agents.create", { config, projectId: "project", catalogWrite: false }, "agent")).value;
  assert.equal(saved.complete, true);
  assert.equal((await f.workspace.request("agents.create", { config, projectId: "project", catalogWrite: false }, "agent")).value.worker.id, saved.worker.id);
  const team = (await f.workspace.request("teams.create", { name: "Release", memberIds: [saved.worker.id] }, "team")).value;
  const input = { teamId: team.id, content: "Review" };
  const accepted = await f.workspace.request("teams.submit", input, "turn");
  assert.deepEqual(await f.workspace.request("teams.submit", input, "turn"), accepted);
  await f.platform.drain();
  const view = (await f.workspace.request("teams.view", { teamId: team.id })).value;
  assert.equal(view.messages[1].content, "Actual Review");
  assert.equal(view.turns[0].state, "succeeded");
  assert.equal((await f.workspace.request("teams.pause", { teamId: team.id, paused: true }, "pause")).value.paused, true);
  await assert.rejects(f.workspace.request("agents.list", { userId: "foreign" }), { code: "invalid_params" });
});

test("partial agent setup returns the saved identity so a phone cannot duplicate it", async (t) => {
  const f = await fixture(t);
  const workspace = createMobileWorkspace({ ...f, owner: async (action, input) => {
    if (action === "assign" && input.kind === "workspace") throw new Error("Disconnected");
    return f.owner(action, input);
  } });
  const input = { config, projectId: "project", catalogWrite: false };
  const first = (await workspace.request("agents.create", input, "partial")).value;
  assert.equal(first.complete, false);
  assert.equal((await workspace.request("agents.create", input, "partial")).value.worker.id, first.worker.id);
  assert.equal(f.platform.runtime.list({ userId: "local" }).length, 1);
});

test("mobile schedule run receipts survive service reopen and cannot touch legacy schedules", async (t) => {
  const f = await fixture(t);
  const worker = f.platform.runtime.create({ userId: "local", requestId: "worker", config });
  const input = { id: "daily", workerId: worker.id, projectId: "project", name: "Review", prompt: "Review", cron: "0 9 * * *", timezone: "UTC", enabled: true, reuseSession: false, workspaceMode: "current" };
  await f.workspace.request("schedules.save", input, "schedule");
  const first = await f.workspace.request("schedules.run", { id: "daily" }, "manual");
  assert.equal((await f.workspace.request("schedules.run", { id: "daily" }, "manual")).value.id, first.value.id);
  assert.equal(f.scheduler.listOccurrences({ limit: 10 }).items.length, 1);
  await assert.rejects(f.workspace.request("schedules.pause", { id: "missing" }, "pause"), { code: "not_found" });
  await f.scheduler.close();
  const reopened = await createScheduler({ home: f.home, start: false, pollIntervalMs: 0 });
  assert.equal((await reopened.runNow("daily", "manual")).id, first.value.id);
  await reopened.close();
});

test("revoked and restricted devices cannot replay cached workspace results", async (t) => {
  const f = await fixture(t);
  let device = { id: "phone", scope: { projects: "all" } };
  let reads = 0;
  const replies = [];
  const idempotency = { execute: async (_device, _idem, _input, run) => { reads++; return run(); } };
  const dispatch = createRpcDispatcher({ devices: { get: () => device }, idempotency, mobileWorkspace: f.workspace });
  const peer = { deviceId: "phone", session: { send: async (value) => replies.push(value) } };
  const request = { id: "request", method: "workspace.mutate", idem: "receipt", params: { action: "teams.create", input: { name: "Team", memberIds: ["missing"] } } };
  device = { ...device, revokedAt: 1 };
  await dispatch(peer, request);
  assert.equal(replies.at(-1).error.code, "unauthorized");
  device = { id: "phone", scope: { projects: ["project"] } };
  await dispatch(peer, request);
  assert.equal(replies.at(-1).error.code, "forbidden_project");
  assert.equal(reads, 0);
  assert.doesNotThrow(() => requireWorkspaceDevice({ id: "legacy" }));
});

test("mobile connection actions use the owning integration module and never return the entered key", async t => {
  const f = await fixture(t);
  const calls = [];
  const row = { id: "connection", state: "connected", hostId: "fixture-vps" };
  const workspace = createMobileWorkspace({ ...f, integrationRequest: async (action, input) => {
    calls.push({ action, input });
    return action === "list" ? [row] : row;
  } });
  assert.deepEqual((await workspace.request("integrations.list", {})).value, [row]);
  const result = await workspace.request("integrations.connect", { connectionId: "connection", secret: "fixture-private-key" }, "connect");
  assert.deepEqual(result.value, row);
  assert.equal(calls[1].input.secret, "fixture-private-key");
  assert.ok(!JSON.stringify(result).includes("fixture-private-key"));
  await workspace.request("integrations.disconnect", { connectionId: "connection" }, "disconnect");
  await assert.rejects(workspace.request("integrations.connect", { connectionId: "connection" }, "invalid"), { code: "invalid_params" });
  assert.equal(calls.length, 3);
});
