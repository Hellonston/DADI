import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessOwner } from "../src/workers/headless-owner.mjs";
import { createWorkerPlatform } from "../src/workers/platform.mjs";
import { createMobileWorkspace } from "../src/mobile-workspace.mjs";

const config = { name: "Private worker", provider: "codex", accountId: "default", model: "gpt-6.1-sol", instructions: "" };

async function fixture(t, executor = async () => ({ content: "Workspace restored; continuing." })) {
  const directory = await mkdtemp(join(tmpdir(), "worker-lifecycle-"));
  const home = join(directory, "state");
  const userHome = join(directory, "user");
  await mkdir(join(userHome, ".codex"), { recursive: true });
  const owner = await new HeadlessOwner({ home, userHome }).open();
  await owner.request("assign", { kind: "account", provider: "codex", accountId: "default", enabled: true });
  const options = { home, ...owner.adapters(), start: false, pollIntervalMs: 0, executor };
  const platform = await createWorkerPlatform(options);
  t.after(async () => {
    await platform.close();
    await owner.close();
    await rm(directory, { recursive: true, force: true });
  });
  const workspace = createMobileWorkspace({ platform, owner: (action, input) => owner.request(action, input), projects: () => [], catalog: { list: () => [], listIntegrations: async () => [] } });
  return { home, owner, platform, workspace, options };
}

test("an Inbox agent with no projects gets a durable private workspace automatically", async (t) => {
  const f = await fixture(t);
  const input = { config, catalogWrite: false };
  const saved = (await f.workspace.request("agents.create", input, "create-no-project")).value;
  assert.equal(saved.complete, true);
  const path = join(f.home, "worker-workspaces", saved.worker.id);
  assert.equal((await stat(path)).isDirectory(), true);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  assert.equal((await f.workspace.request("agents.create", input, "create-no-project")).value.worker.id, saved.worker.id);
  await f.platform.close();
  const reopened = await createWorkerPlatform(f.options);
  try {
    assert.equal(reopened.runtime.list({ userId: "local" }).length, 1);
    assert.equal(await f.owner.adapters().resolveWorkspace({ userId: "local", workerId: saved.worker.id }), path);
  } finally { await reopened.close(); }
});

test("workspace creation failure asks for help in chat and retry continues after repair", async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return { content: "Continuing with the restored workspace." }; });
  const root = join(f.home, "worker-workspaces");
  await writeFile(root, "A file blocks directory creation");
  const saved = (await f.workspace.request("agents.create", { config, catalogWrite: false }, "create-blocked")).value;
  const identity = { userId: "local", workerId: saved.worker.id };
  assert.equal(saved.complete, true);
  let view = f.platform.runtime.view(identity);
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].role, "assistant");
  assert.match(view.messages[0].content, /Can you restore my workspace access/);
  await f.workspace.request("agents.create", { config, catalogWrite: false }, "create-blocked");
  assert.equal(f.platform.runtime.view(identity).messages.length, 1);
  const accepted = f.platform.runtime.submit({ ...identity, requestId: "send", content: "Do the task" });
  const failed = await f.platform.runtime.runNext(identity);
  assert.equal(failed.state, "blocked");
  assert.equal(failed.result.code, "workspace_unavailable");
  assert.equal(calls, 0);
  await f.platform.close();
  await rm(root);
  const reopened = await createWorkerPlatform(f.options);
  try {
    view = reopened.runtime.view(identity);
    assert.match(view.messages.at(-1).content, /Retry run/);
    const retry = { ...identity, runId: accepted.runId, requestId: "retry" };
    assert.deepEqual(reopened.runtime.retry(retry), reopened.runtime.retry(retry));
    assert.equal((await reopened.runtime.runNext(identity)).state, "succeeded");
    assert.equal(calls, 1);
    assert.equal(reopened.runtime.view(identity).messages.at(-1).content, "Continuing with the restored workspace.");
  } finally { await reopened.close(); }
});

test("revoked workspaces stay revoked and produce a help request without executing", async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return { content: "Must not run" }; });
  const worker = f.platform.runtime.create({ userId: "local", requestId: "create", config });
  await f.owner.request("assign", { kind: "workspace", workerId: worker.id, enabled: false });
  f.platform.runtime.submit({ userId: "local", workerId: worker.id, requestId: "send", content: "Continue" });
  assert.equal((await f.platform.runtime.runNext({ userId: "local", workerId: worker.id })).state, "blocked");
  assert.equal(calls, 0);
  assert.equal((await f.owner.registry()).workspaces[worker.id], "");
  assert.match(f.platform.runtime.view({ userId: "local", workerId: worker.id }).messages.at(-1).content, /restore my workspace access/);
});

test("removal cancels active and queued runs, survives restart, and preserves team history", async (t) => {
  let started;
  const running = new Promise(resolve => { started = resolve; });
  let observed;
  const f = await fixture(t, async (context) => {
    observed = context;
    started();
    await new Promise(resolve => context.signal.addEventListener("abort", resolve, { once: true }));
    return { content: "A late response must not appear" };
  });
  const worker = f.platform.runtime.create({ userId: "local", requestId: "create", config });
  const identity = { userId: "local", workerId: worker.id };
  const team = f.platform.teams.create({ userId: "local", requestId: "team", name: "Team", memberIds: [worker.id] });
  f.platform.teams.submit({ userId: "local", requestId: "team-send", teamId: team.id, content: "Team task" });
  f.platform.runtime.submit({ ...identity, requestId: "queued", content: "Next task" });
  const execution = f.platform.runtime.runNext(identity);
  await running;
  await assert.rejects(f.workspace.request("agents.remove", { workerId: "missing" }, "missing"), { code: "not_found" });
  assert.throws(() => f.platform.runtime.remove({ ...identity, userId: "other", requestId: "foreign" }), { code: "not_found" });
  const first = await f.workspace.request("agents.remove", { workerId: worker.id }, "remove");
  assert.deepEqual(await f.workspace.request("agents.remove", { workerId: worker.id }, "remove"), first);
  await execution;
  assert.equal(observed.signal.aborted, true);
  assert.equal(observed.checkGrant("broker"), false);
  assert.deepEqual(f.platform.runtime.list({ userId: "local" }), []);
  assert.throws(() => f.platform.runtime.submit({ ...identity, requestId: "after", content: "Rejected" }), { code: "conflict" });
  assert.throws(() => f.platform.runtime.pause({ ...identity, paused: false }), { code: "conflict" });
  const view = f.platform.runtime.view(identity);
  assert.ok(view.runs.every(run => run.state === "cancelled"));
  assert.equal(view.messages.some(message => message.content === "A late response must not appear"), false);
  assert.equal(f.platform.teams.view({ userId: "local", teamId: team.id }).messages[0].content, "Team task");
  assert.ok(f.platform.teams.archive({ userId: "local", teamId: team.id }).archivedAt);
  await f.platform.close();
  const reopened = await createWorkerPlatform(f.options);
  try {
    assert.deepEqual(reopened.runtime.list({ userId: "local" }), []);
    assert.equal(reopened.runtime.view(identity).worker.removedAt, first.value.removedAt);
    assert.throws(() => reopened.teams.submit({ userId: "local", teamId: team.id, requestId: "removed-member", content: "Rejected" }), { code: "conflict" });
  } finally { await reopened.close(); }
});
