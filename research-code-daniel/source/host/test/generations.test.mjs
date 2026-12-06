import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequest } from "../../protocol/src/envelope.mjs";
import { createRpcDispatcher } from "../src/rpc.mjs";
import { AssetStore } from "../src/assets.mjs";
import { GenerationStore, projectKey } from "../src/generations.mjs";
import { IdempotencyStore } from "../src/storage.mjs";
import { jobRecord, writeAssetStore, writeGenerationStore } from "./fixtures/generation-store.mjs";
import { removeTree, temporaryDirectory, waitFor } from "./helpers.mjs";

const directories = new Set();
afterEach(async () => {
  await Promise.all([...directories].map(removeTree));
  directories.clear();
});

async function fixture({ control = null, scope = "all", seed = true, jobs = [jobRecord()], watchFiles = false } = {}) {
  const base = await temporaryDirectory();
  directories.add(base);
  const root = join(base, "creative");
  const projectPath = join(base, "project");
  await mkdir(projectPath, { recursive: true });
  if (seed) writeGenerationStore(root, projectPath, jobs);
  const state = { projects: [{ id: "p1", path: projectPath }, { id: "p2", path: join(base, "other") }], generations: [] };
  const events = [];
  const generations = new GenerationStore({ root, projects: () => state.projects, control, now: () => 5000, watchFiles,
    onChange: async (record) => { events.push(record); } });
  const sent = [];
  const device = { id: "d1", scope: { projects: scope } };
  const context = {
    identity: { hostId: "host_0123456789a", hostName: "Host" }, state, generations, now: () => 5000,
    assets: { readFile: AssetStore.prototype.readFile, get: () => { throw Object.assign(new Error("asset was not found"), { code: "not_found" }); } },
    approvals: { available: false }, syncApprovals: async () => {},
    eventLog: { getSnapshotPosition: () => ({ epoch: "00000000-0000-4000-8000-000000000000", seq: 0 }) },
    devices: { get: () => device },
    idempotency: await new IdempotencyStore({ path: join(base, "idempotency.json") }).open(),
    publish: async (_collection, topic, record) => { events.push({ topic, record }); },
  };
  const handle = createRpcDispatcher(context);
  const peer = { deviceId: "d1", session: { send: async (message) => { sent.push(message); } } };
  const call = async (method, params, idem) => { await handle(peer, createRequest({ method, params, ...(idem ? { idem } : {}) })); return sent.at(-1); };
  return { call, events, generations, root, projectPath, base, device };
}

const hello = { protocol: 1, client: { app: "t", version: "1", platform: "node" }, capabilities: [] };

test("generation.list maps desktop job records, keeps asset ids and the sample flag", async () => {
  const { call } = await fixture({ jobs: [jobRecord(), jobRecord({ id: "01JOB000000000000000000002", idempotencyKey: "k2", provider: "fake", state: "polling", outputs: [], createdAt: 1500 })] });
  const response = await call("generation.list", { projectId: "p1" });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  const [live, sample] = response.result.generations;
  assert.deepEqual(live.takes, [{ id: "out_1", assetId: "asset_a", status: "done" }, { id: "out_2", assetId: "asset_b", status: "done" }]);
  assert.equal(live.status, "done");
  assert.equal(live.projectId, "p1");
  assert.deepEqual(live.estimate, { credits: 4 });
  assert.equal("sample" in live, false);
  assert.equal(sample.status, "running");
  assert.equal(sample.sample, true);
});

test("generation.sample comes from durable provider provenance, not a request parameter", async () => {
  const { call } = await fixture({ jobs: [jobRecord({ provider: "magnific", params: { sample: true } })] });
  const [generation] = (await call("generation.list", { projectId: "p1" })).result.generations;
  assert.equal("sample" in generation, false);
});

test("generation.list adds read-only comparison membership from linked manifests", async () => {
  const { call, root, projectPath } = await fixture({
    jobs: [jobRecord(), jobRecord({ id: "01JOB000000000000000000002", idempotencyKey: "k2" })],
    control: async () => ({ job: jobRecord() }),
  });
  const comparisonDirectory = join(root, projectKey(projectPath), "comparisons");
  await mkdir(comparisonDirectory, { recursive: true });
  const manifestPath = join(comparisonDirectory, "cmp-linked.json");
  const manifest = {
    id: "cmp-linked",
    projectId: "desktop-project",
    models: [{ jobId: "01JOB000000000000000000001" }, null, { launchError: "rejected before launch" }],
  };
  const original = `${JSON.stringify(manifest)}\n`;
  await writeFile(manifestPath, original);

  const response = await call("generation.list", { projectId: "p1" });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  assert.equal(response.result.generations[0].comparisonId, "cmp-linked");
  assert.equal("comparisonId" in response.result.generations[1], false);
  const selected = await call("generation.select", { generationId: "01JOB000000000000000000001", takeId: "out_2" });
  assert.equal(selected.result.generation.comparisonId, "cmp-linked", "desktop selection replies retain comparison membership");
  assert.equal(await readFile(manifestPath, "utf8"), original, "listing must not mutate the desktop comparison manifest");
});

test("generation.list, select and start are denied outside the device scope", async () => {
  const { call } = await fixture({ scope: ["p2"], control: async () => assert.fail("must not reach desktop") });
  assert.equal((await call("generation.list", { projectId: "p1" })).error.code, "forbidden_project");
  assert.equal((await call("generation.start", { projectId: "p1", kind: "image", prompt: "x", model: "m" })).error.code, "forbidden_project");
  assert.equal((await call("generation.select", { generationId: "01JOB000000000000000000001", takeId: "out_1" })).error.code, "not_found");
});

test("generation.select persists atomically, survives re-read and emits generation.changed", async () => {
  const { call, events, generations } = await fixture();
  const response = await call("generation.select", { generationId: "01JOB000000000000000000001", takeId: "out_2" });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  assert.equal(response.result.generation.selectedTakeId, "out_2");
  assert.equal(response.result.generation.updatedAt, 5000);
  assert.deepEqual(events, [{ topic: "generation.changed", record: response.result.generation }]);
  const [reread] = await generations.list({ id: "p1", path: generations.projects()[0].path });
  assert.equal(reread.selectedTakeId, "out_2");
  assert.equal((await call("generation.select", { generationId: "01JOB000000000000000000001", takeId: "nope" })).error.code, "not_found");
});

test("generation selection rechecks narrowed scope before returning a cached mutation", async () => {
  const { call, device } = await fixture();
  const input = { generationId: "01JOB000000000000000000001", takeId: "out_2" };
  const idem = "00000000000000000000000072";
  const selected = await call("generation.select", input, idem);
  assert.equal(selected.ok, true, JSON.stringify(selected.error));
  assert.deepEqual((await call("generation.select", input, idem)).result, selected.result);
  device.scope = { projects: ["p2"] };
  const denied = await call("generation.select", input, idem);
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "not_found");
  assert.equal("result" in denied, false);
});

test("generation.start without a preparation fails before any desktop control call", async () => {
  let calls = 0;
  const { call } = await fixture({ control: async () => { calls++; } });
  const response = await call("generation.start", { projectId: "p1", kind: "image", prompt: "x", model: "m" });
  assert.equal(response.error.code, "unavailable");
  assert.equal(response.error.data.reason, "confirmation_required");
  assert.equal(calls, 0);
  assert.equal((await call("generation.catalog", { projectId: "missing" })).error.code, "not_found");
});

test("generation.v1 is advertised only when a generation store exists", async () => {
  const withStore = await fixture();
  assert.ok((await withStore.call("host.hello", hello)).result.capabilities.includes("generation.v1"));
  const without = await fixture({ seed: false });
  assert.equal((await without.call("host.hello", hello)).result.capabilities.includes("generation.v1"), false);
  assert.equal((await without.call("generation.list", { projectId: "p1" })).error.data.reason, "capability_unavailable");
});

test("generation history stays readable when submission is not available", async () => {
  const { call } = await fixture();
  const capabilities = (await call("host.hello", hello)).result.capabilities;
  assert.ok(capabilities.includes("generation.v1"));
  assert.equal(capabilities.includes("generation.submit.v1"), false);
  assert.equal((await call("generation.list", { projectId: "p1" })).result.generations.length, 1);
});

test("file watching emits generation.changed once per id and updatedAt", async () => {
  const { generations, events, root, projectPath } = await fixture({ watchFiles: true });
  await generations.sync();
  assert.deepEqual(events, [], "first pass only primes");
  await generations.sync();
  assert.deepEqual(events, []);
  writeGenerationStore(root, projectPath, [jobRecord({ updatedAt: 2500, state: "complete" })]);
  await waitFor(() => events.length === 1);
  await generations.sync();
  assert.equal(events.length, 1);
  assert.equal(events[0].updatedAt, 2500);
  generations.close();
});

const asset = { id: "asset_a", sha256: "ab".repeat(32), name: "a.png", bytes: Buffer.from("hello-take") };

test("asset.get and asset.read resolve a take's durable asset id and are scope-checked", async () => {
  const { call, root, projectPath } = await fixture();
  writeAssetStore(root, projectPath, [asset]);
  const got = await call("asset.get", { assetId: "asset_a" });
  assert.equal(got.ok, true, JSON.stringify(got.error));
  assert.equal(got.result.asset.projectId, "p1");
  assert.equal(got.result.asset.sha256, asset.sha256);
  const read = await call("asset.read", { assetId: "asset_a", offset: 0, length: 100 });
  assert.equal(read.ok, true, JSON.stringify(read.error));
  assert.equal(Buffer.from(read.result.data, "base64url").toString(), "hello-take");
  assert.equal(read.result.eof, true);
  assert.equal((await call("asset.get", { assetId: "missing" })).error.code, "not_found");
  const denied = await fixture({ scope: ["p2"] });
  writeAssetStore(denied.root, denied.projectPath, [asset]);
  assert.equal((await denied.call("asset.get", { assetId: "asset_a" })).error.code, "forbidden_project");
  assert.equal((await denied.call("asset.read", { assetId: "asset_a", offset: 0, length: 1 })).error.code, "forbidden_project");
});

test("generation.select prefers the desktop action and falls back to the sidecar when it is unknown", async () => {
  const seen = [];
  const desktop = await fixture({ control: async (action, input) => { seen.push({ action, input }); return {}; } });
  const first = await desktop.call("generation.select", { generationId: "01JOB000000000000000000001", takeId: "out_1" });
  assert.equal(first.result.generation.selectedTakeId, "out_1");
  assert.equal(seen[0].action, "generation.select");
  assert.equal((await desktop.generations.list(desktop.generations.projects()[0]))[0].selectedTakeId, undefined);
  const old = await fixture({ control: async () => { throw Object.assign(new Error("unknown action: generation.select"), { code: "unavailable" }); } });
  await old.call("generation.select", { generationId: "01JOB000000000000000000001", takeId: "out_2" });
  assert.equal((await old.generations.list(old.generations.projects()[0]))[0].selectedTakeId, "out_2");
  const rejected = await fixture({ control: async () => { throw Object.assign(new Error("conflict: take is stale"), { code: "conflict" }); } });
  assert.equal((await rejected.call("generation.select", { generationId: "01JOB000000000000000000001", takeId: "out_1" })).error.code, "conflict");
});
