import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../bin/link-client.mjs";
import { RelayAdapter, RelayAdapterError } from "../src/relay-adapter.mjs";

const clientPath = fileURLToPath(new URL("../bin/link-client.mjs", import.meta.url));

test("relay adapter claims, revokes and connects through the Link v1 routes", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: new URL(url), options });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
    }
  }
  const relay = new RelayAdapter({ fetchImpl, WebSocketImpl: FakeWebSocket });
  const claim = await relay.claimPairing({
    relayUrl: "https://relay.example.test/base",
    pairingToken: "pair-token",
    devicePublicKey: "public-key",
    deviceName: "Test Device",
    platform: "node",
  });
  assert.deepEqual(claim, { ok: true });
  assert.equal(requests[0].url.href, "https://relay.example.test/v1/pairings/claim");
  assert.equal(requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    pairingToken: "pair-token",
    devicePublicKey: "public-key",
    deviceName: "Test Device",
    platform: "node",
  });

  await relay.revokeDevice({ relayUrl: "https://relay.example.test", deviceId: "device/one", deviceToken: "secret" });
  assert.equal(requests[1].url.href, "https://relay.example.test/v1/devices/device%2Fone");
  assert.equal(requests[1].options.method, "DELETE");
  assert.equal(requests[1].options.headers.authorization, "Bearer secret");

  const socket = relay.connectDevice("https://relay.example.test");
  assert.ok(socket instanceof FakeWebSocket);
  assert.equal(socket.url.href, "wss://relay.example.test/v1/connect/device");
});

test("relay adapter reports relay failures and malformed response bodies", async () => {
  const failure = new RelayAdapter({
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: { code: "unauthorized", message: "bad token" } }) }),
  });
  await assert.rejects(failure.claimPairing({ relayUrl: "https://relay.example.test", pairingToken: "x" }), (error) => {
    assert.ok(error instanceof RelayAdapterError);
    assert.equal(error.code, "unauthorized");
    assert.equal(error.status, 401);
    return true;
  });

  const malformed = new RelayAdapter({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => "not-json" }) });
  await assert.rejects(malformed.claimPairing({ relayUrl: "https://relay.example.test", pairingToken: "x" }), /invalid JSON/);
  assert.throws(() => new RelayAdapter({ fetchImpl: null }), /fetch implementation/);
  assert.throws(() => new RelayAdapter({ WebSocketImpl: null }).connectDevice("https://relay.example.test"), /WebSocket support/);
});

test("device client help works without contacting a relay", () => {
  const output = execFileSync(process.execPath, [clientPath, "--help"], { encoding: "utf8" });
  assert.match(output, /--pair <link>/);
  assert.match(output, /snapshot\.get/);
  assert.match(output, /asset\.list/);
  assert.match(output, /upload <projectId> <file>/);
});

test("device client maps §12 read commands and upload arguments to protocol calls", () => {
  assert.deepEqual(parseArgs(["asset.list", "project-1", "image"]).command, {
    method: "asset.list",
    params: { projectId: "project-1", kind: "image" },
  });
  assert.deepEqual(parseArgs(["asset.read", "asset-1", "512", "128"]).command, {
    method: "asset.read",
    params: { assetId: "asset-1", offset: 512, length: 128 },
  });
  assert.deepEqual(parseArgs(["asset.get", "asset-1"]).command, { method: "asset.get", params: { assetId: "asset-1" } });
  assert.deepEqual(parseArgs(["generation.list", "project-1"]).command, { method: "generation.list", params: { projectId: "project-1" } });
  assert.deepEqual(parseArgs(["timeline.get", "project-1"]).command, { method: "timeline.get", params: { projectId: "project-1" } });
  assert.deepEqual(parseArgs(["changes.summary", "project-1"]).command, { method: "changes.summary", params: { projectId: "project-1" } });
  assert.deepEqual(parseArgs(["changes.fileDiff", "project-1", "src/main.swift", "session-1"]).command, {
    method: "changes.fileDiff",
    params: { projectId: "project-1", path: "src/main.swift", sessionId: "session-1" },
  });
  assert.deepEqual(parseArgs(["automation.list"]).command, { method: "automation.list", params: {} });
  assert.deepEqual(parseArgs(["appearance.get", "project-1"]).command, { method: "appearance.get", params: { projectId: "project-1" } });
  assert.deepEqual(parseArgs(["device-self"]).command, { method: "device.self", params: {} });
  assert.deepEqual(parseArgs(["missions"]).command, { method: "snapshot.get", params: {}, resultField: "missions" });
  assert.throws(() => parseArgs(["device-self", "extra"]), /expects 0 positional arguments/);
  assert.throws(() => parseArgs(["missions", "extra"]), /expects 0 positional arguments/);
  assert.deepEqual(parseArgs(["upload", "project-1", "./render.mp4", "--mime", "video/mp4"]).command, {
    upload: { projectId: "project-1", source: "./render.mp4" },
  });
  assert.equal(parseArgs(["upload", "project-1", "./render.mp4", "--mime", "video/mp4"]).mime, "video/mp4");
  assert.throws(() => parseArgs(["asset.read", "asset-1", "-1", "1"]), /non-negative/);
  assert.throws(() => parseArgs(["asset.read", "asset-1", "0", "0"]), /length must be a positive/);
});

test("generation CLI exposes discovery and requires a reusable confirmation receipt", () => {
  assert.deepEqual(parseArgs(["generation.catalog", "project"]).command, { method: "generation.catalog", params: { projectId: "project" } });
  const input = { projectId: "project", kind: "image", prompt: "A fox", model: "mystic", preparationId: "00000000000000000000000031" };
  const args = parseArgs(["generation.start", JSON.stringify(input), "--idem", "00000000000000000000000032"]);
  assert.equal(args.idem, "00000000000000000000000032");
  assert.deepEqual(args.command, { method: "generation.start", params: input });
  assert.throws(() => parseArgs(["generation.start", JSON.stringify(input)]), /require --idem/);
  assert.throws(() => parseArgs(["generation.prepare", JSON.stringify(input), "--idem", "wrong"]), /canonical ULID/);
});
