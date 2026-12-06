import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessOwner } from "../src/workers/headless-owner.mjs";
import { createWorkerPlatform } from "../src/workers/platform.mjs";
import { saveMobileProfile } from "../src/mobile-profile.mjs";

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "harness-cloud-profile-")));
  const home = join(directory, "state");
  const userHome = join(directory, "user");
  const project = join(directory, "project");
  await mkdir(join(userHome, ".codex"), { recursive: true });
  await mkdir(project);
  let owner;
  let platform;
  let executions = 0;
  const open = async () => {
    owner = await new HeadlessOwner({ home, userHome }).open();
    await owner.request("assign", { kind: "account", provider: "codex", accountId: "default", enabled: true });
    platform = await createWorkerPlatform({ home, ...owner.adapters(), start: false, pollIntervalMs: 0, executor: async () => {
      executions += 1;
      throw new Error("Profile tests must not execute a provider");
    } });
  };
  await open();
  t.after(async () => {
    await platform.close();
    await owner.close();
    await rm(directory, { recursive: true, force: true });
    assert.equal(executions, 0);
  });
  const config = { name: "Cloud agent", provider: "codex", accountId: "default", model: "fixture-model", instructions: "Original instructions", role: "Engineer", mode: "normal", appearance: { shape: "auto", color: "blue", image: null } };
  const worker = platform.runtime.create({ userId: "local", requestId: "create-fixture", config });
  return {
    worker,
    config,
    project,
    get owner() { return owner; },
    get platform() { return platform; },
    save(input, receipt) {
      return saveMobileProfile({ platform, owner: (action, values) => owner.request(action, values), projects: () => [{ id: "project", path: project }], catalog: { list: () => [], listIntegrations: async () => [] }, providerModels: { require: async () => {} } }, input, receipt);
    },
    async reopen() {
      await platform.close();
      await owner.close();
      await open();
    },
  };
}

test("cloud profile edits without an explicit workspace survive owner and database restart", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.owner.request("assignments", {})).workspaces[f.worker.id], undefined);
  const config = { ...f.config, name: "Cloud reviewer", role: "Reviewer", instructions: "Review the release before editing files.", appearance: { shape: "circle", color: "rose", image: null } };
  const input = { workerId: f.worker.id, config, catalogWrite: false };
  const result = await f.save(input, "save-cloud-profile");
  assert.equal(result.complete, true);
  for (const field of ["name", "role", "instructions", "appearance"]) assert.deepEqual(result.worker[field], config[field]);
  assert.equal((await f.owner.request("assignments", {})).workspaces[f.worker.id], undefined);
  assert.deepEqual(await f.save(input, "save-cloud-profile"), result);
  await f.reopen();
  const saved = f.platform.runtime.view({ userId: "local", workerId: f.worker.id }).worker;
  for (const field of ["name", "role", "instructions", "appearance"]) assert.deepEqual(saved[field], config[field]);
  assert.equal(f.platform.runtime.list({ userId: "local" }).length, 1);
});

test("cloud profile edits retain an existing explicit workspace", async (t) => {
  const f = await fixture(t);
  await f.owner.request("assign", { kind: "workspace", workerId: f.worker.id, path: f.project, enabled: true });
  const result = await f.save({ workerId: f.worker.id, config: { ...f.config, name: "Renamed agent" }, catalogWrite: false }, "rename-bound-agent");
  assert.equal(result.complete, true);
  assert.equal((await f.owner.request("assignments", {})).workspaces[f.worker.id], f.project);
});

test("an unavailable selected project rejects a profile edit before changing the agent", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.save({ workerId: f.worker.id, projectId: "missing", config: { ...f.config, name: "Rejected name" }, catalogWrite: false }, "invalid-project"), { code: "forbidden_project" });
  assert.equal(f.platform.runtime.view({ userId: "local", workerId: f.worker.id }).worker.name, f.config.name);
});

test("a profile edit remains available but cannot restore an explicitly revoked cloud workspace", async (t) => {
  const f = await fixture(t);
  await f.owner.request("assign", { kind: "workspace", workerId: f.worker.id, enabled: false });
  const saved = await f.save({ workerId: f.worker.id, config: { ...f.config, name: "Renamed agent" }, catalogWrite: false }, "revoked-workspace");
  assert.equal(saved.complete, true);
  assert.equal(saved.worker.name, "Renamed agent");
  assert.equal((await f.owner.registry()).workspaces[f.worker.id], "");
});
