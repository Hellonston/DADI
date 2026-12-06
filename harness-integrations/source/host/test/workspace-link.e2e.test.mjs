import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayServer } from "../../relay/src/server.mjs";
import { MemoryStore } from "../../relay/src/store/memory.mjs";
import { RelayAdapter } from "../../protocol/src/relay-adapter.mjs";
import { decodePairingOffer } from "../../protocol/src/pairing.mjs";
import { decodeB64u, encodeB64u } from "../../protocol/src/b64u.mjs";
import { generateX25519KeyPair } from "../../protocol/src/crypto.mjs";
import { createHost } from "../src/daemon.mjs";
import { DeviceLink } from "../test-support/device-link.mjs";
import { waitFor } from "./helpers.mjs";

test("encrypted Link serves live Teams and rechecks paired scope before replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-link-"));
  const relay = await createRelayServer({ env: { ...process.env, NODE_ENV: "test", RELAY_SECRETS: "workspace-test-secret-000000000000000000" }, store: new MemoryStore(), logger: () => {} });
  const address = await relay.listen(0, "127.0.0.1");
  const relayUrl = `http://127.0.0.1:${address.port}`;
  let host;
  let phone;
  try {
    host = await createHost({
      home: join(directory, "home"), repoPath: directory, projectsRoot: directory, loopConfig: false,
      enableOrcaProvider: false, relayUrl, hostPort: 0, pollIntervalMs: 60000,
      workerAdapters: { executor: async ({ message }) => ({ content: `Encrypted reply: ${message.content}` }), authorizeAccount: () => true, resolveGrants: () => [], catalog: { list: () => [], listIntegrations: async () => [] } },
    });
    await waitFor(() => host.context.status().relayConnected);
    const localUrl = `http://127.0.0.1:${host.context.status().localAddress.port}`;
    const pairing = await (await fetch(new URL("/api/pairings", localUrl), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    const offer = decodePairingOffer(pairing.link);
    const keys = generateX25519KeyPair();
    const claim = await new RelayAdapter().claimPairing({ relayUrl, pairingToken: offer.pairingToken, devicePublicKey: encodeB64u(keys.publicKey), deviceName: "Workspace phone", platform: "test" });
    phone = new DeviceLink({ relayUrl, ...claim, hostPublicKey: decodeB64u(offer.hostPublicKey), keys });
    const hello = await phone.connect();
    assert.ok(hello.capabilities.includes("personal.inbox.v1"));
    const worker = host.context.workerPlatform.runtime.create({ userId: "local", requestId: "agent", config: { name: "Atlas", provider: "codex", accountId: "default", model: "default", instructions: "" } });
    const team = (await phone.call("workspace.mutate", { action: "teams.create", input: { name: "Release", memberIds: [worker.id] } })).value;
    await phone.call("workspace.mutate", { action: "teams.submit", input: { teamId: team.id, content: "Review" } });
    const view = await waitFor(async () => {
      const value = (await phone.call("workspace.read", { action: "teams.view", input: { teamId: team.id } })).value;
      return value.turns[0]?.state === "succeeded" ? value : null;
    });
    assert.equal(view.messages.at(-1).content, "Encrypted reply: Review");
    assert.equal(view.messages.at(-1).workerId, worker.id);
    const device = host.context.devices.get(claim.deviceId);
    device.scope = { projects: ["restricted"] };
    await assert.rejects(phone.call("workspace.read", { action: "teams.list", input: {} }), { code: "forbidden_project" });
  } finally {
    phone?.close();
    await host?.close();
    await relay.close();
    await rm(directory, { recursive: true, force: true });
  }
});
