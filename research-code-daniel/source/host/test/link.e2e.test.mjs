import { DeviceLink } from "../test-support/device-link.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { MemoryStore } from "../../relay/src/store/memory.mjs";
import { createRelayServer } from "../../relay/src/server.mjs";
import { RelayAdapter } from "../../protocol/src/relay-adapter.mjs";
import { createRequest } from "../../protocol/src/envelope.mjs";
import { decodeB64u, encodeB64u } from "../../protocol/src/b64u.mjs";
import { decodePairingOffer } from "../../protocol/src/pairing.mjs";
import { generateX25519KeyPair } from "../../protocol/src/crypto.mjs";
import { ulid } from "../../protocol/src/ulid.mjs";
import { deriveUploadKey, openUploadMessage, sealUploadMessage } from "../../protocol/src/upload-crypto.mjs";
import { createHost } from "../src/daemon.mjs";
import { installFakeOrca, temporaryDirectory, waitFor, removeTree } from "./helpers.mjs";

const directories = new Set();
let originalPath;

after(async () => {
  if (originalPath !== undefined) process.env.PATH = originalPath;
  await Promise.all([...directories].map(removeTree));
});

const fakeOrca = `
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2).filter((value) => value !== "--json");
const command = args.slice(0, 2).join(" ");
const value = (flag) => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };
const projectPath = process.env.FAKE_ORCA_PROJECT_PATH;
let output = {};
if (command === "repo list") output = { repos: [] };
else if (command === "worktree ps") output = { worktrees: [] };
else if (command === "terminal list") output = fs.existsSync(projectPath) ? { terminals: [{ id: "term-1", handle: "term-1", cwd: projectPath, repoPath: projectPath, title: "Harness agent", engine: "codex", status: "running" }] } : { terminals: [] };
else if (command === "terminal read") {
  const cursor = Number(value("--cursor") || 0);
  output = { source: "stream", output: cursor === 0 ? "agent output\\n" : "", nextCursor: cursor === 0 ? 1 : cursor };
}
else if (command === "terminal send") {
  fs.appendFileSync(process.env.FAKE_ORCA_MESSAGES, value("--text") || "");
  output = { accepted: true };
}
else if (command === "terminal close") output = { closed: true };
else if (command === "terminal create") output = { terminal: { id: "term-created", handle: "term-created", cwd: projectPath, title: value("--title") || "Session", status: "idle" } };
else if (command === "account list") output = { accounts: [] };
else if (command === "automations list") output = { automations: [] };
else if (command === "automations runs") output = { runs: [] };
else { process.stderr.write("unsupported fake Orca command: " + args.join(" ")); process.exit(2); }
process.stdout.write(JSON.stringify(output));
`;


test("host pairs, handshakes, serves live state, replays after reconnect, and revokes with 4401", async () => {
  const directory = await temporaryDirectory("harness-host-e2e-");
  directories.add(directory);
  originalPath = process.env.PATH;
  const fake = await installFakeOrca(directory, fakeOrca);
  process.env.PATH = `${fake.bin}${delimiter}${process.env.PATH ?? ""}`;
  const projectsRoot = join(directory, "projects");
  const repoPath = join(directory, "harness-repo");
  const projectPath = join(projectsRoot, "E2E Project");
  const messagePath = join(directory, "terminal-messages.txt");
  process.env.FAKE_ORCA_PROJECT_PATH = projectPath;
  process.env.FAKE_ORCA_MESSAGES = messagePath;
  await mkdir(projectsRoot, { recursive: true });
  await mkdir(join(repoPath, "loop/state"), { recursive: true });
  await mkdir(join(repoPath, "loop/missions"), { recursive: true });
  await writeFile(join(repoPath, "loop/state/rev06.json"), JSON.stringify({
    tasks: { "link-contract": { status: "working", round: 2, engineId: "codex" } },
  }));
  await writeFile(join(repoPath, "loop/missions/rev06.json"), JSON.stringify({
    name: "Link contract",
    tasks: [{ id: "link-contract", title: "Link contract fixes", deps: [], backlog: ["M19.1"] }],
  }));

  const relay = await createRelayServer({
    env: { ...process.env, NODE_ENV: "test", RELAY_SECRETS: "host-e2e-test-secret-000000000000000000" },
    store: new MemoryStore(),
    logger: () => {},
  });
  const relayAddress = await relay.listen(0, "127.0.0.1");
  const relayUrl = `http://127.0.0.1:${relayAddress.port}`;
  const host = await createHost({
    home: join(directory, "host-data"),
    repoPath,
    projectsRoot,
    orcaExecutable: "orca",
    enableOrcaProvider: true,
    loopConfig: false,
    relayUrl,
    hostPort: 0,
    pollIntervalMs: 60_000,
  });
  let first;
  let reconnect;
  try {
    await waitFor(() => host.context.status().relayConnected, { message: "host did not connect to the in-process relay" });
    let localUrl = `http://127.0.0.1:${host.context.status().localAddress.port}`;
    const pairingResponse = await fetch(new URL("/api/pairings", localUrl), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(pairingResponse.status, 201);
    const pairing = await pairingResponse.json();
    assert.match(pairing.qrSvg, /<svg/);
    const offer = decodePairingOffer(pairing.link);
    const deviceKeys = generateX25519KeyPair();
    const claimed = await new RelayAdapter().claimPairing({
      relayUrl,
      pairingToken: offer.pairingToken,
      devicePublicKey: encodeB64u(deviceKeys.publicKey),
      deviceName: "E2E phone",
      platform: "test",
    });
    assert.ok(claimed.deviceId);

    first = new DeviceLink({
      relayUrl,
      deviceId: claimed.deviceId,
      deviceToken: claimed.deviceToken,
      hostId: claimed.hostId,
      hostPublicKey: deviceKeysFromOffer(offer),
      keys: deviceKeys,
    });
    const hello = await first.connect();
    assert.equal(hello.hostId, offer.hostId);
    assert.ok(hello.capabilities.includes("device.self.v1"));
    assert.ok(hello.capabilities.includes("mission.v1"));
    assert.ok(hello.capabilities.includes("asset.upload.v1"));
    assert.equal(hello.capabilities.includes("generation.v1"), false);
    assert.equal(hello.capabilities.includes("timeline.v1"), false);
    assert.equal(hello.capabilities.includes("export.v1"), false);
    await assert.rejects(first.sendForbiddenRequest("device.list", {}), { code: "forbidden_method" });
    const self = await first.call("device.self", {});
    assert.equal(self.device.id, claimed.deviceId);
    assert.equal(self.device.name, "E2E phone");
    assert.deepEqual(self.device.scope, { projects: "all" });
    assert.equal(Object.hasOwn(self.device, "publicKey"), false);
    const renamed = await first.call("device.rename", { name: "iPhone Air" });
    assert.equal(renamed.device.name, "iPhone Air");
    const devicesAfterRename = await (await fetch(new URL("/api/devices", localUrl))).json();
    assert.equal(devicesAfterRename.devices[0].name, "iPhone Air");
    await assert.rejects(first.call("device.rename", { name: "  " }), { code: "invalid_params" });
    assert.deepEqual(await first.call("notifications.register", { apnsToken: "01020304", environment: "sandbox" }), { ok: true });
    const registeredDevice = JSON.parse(await readFile(join(directory, "host-data", "devices.json"), "utf8")).devices[0];
    assert.equal(registeredDevice.apnsToken, "01020304");
    assert.equal(registeredDevice.apnsEnvironment, "sandbox");
    const snapshot = await first.call("snapshot.get", {});
    assert.equal(snapshot.projects.length, 1);
    assert.equal(snapshot.projects[0].path, repoPath);
    assert.equal(snapshot.missions.length, 1);
    assert.equal(snapshot.missions[0].projectId, snapshot.projects[0].id);
    const pairingReplay = await first.call("events.subscribe", { epoch: snapshot.epoch, afterSeq: 0 });
    assert.ok(pairingReplay.replayed >= 1);
    await waitFor(() => first.events.some((event) => event.topic === "device.paired"));
    assert.equal(first.events.some((event) => event.topic === "mission.changed" && event.data.projectId === snapshot.projects[0].id), true);
    const checkpoint = hello.seq;
    await first.call("events.unsubscribe", {});

    const projectResult = await first.call("project.create", { name: "E2E Project", source: { kind: "empty" } });
    assert.equal(projectResult.project.path, projectPath);
    assert.equal((await readFile(join(projectPath, ".git/config"), "utf8")).includes("[core]"), true);
    first.close();
    await first.waitForClose();

    reconnect = new DeviceLink({
      relayUrl,
      deviceId: claimed.deviceId,
      deviceToken: claimed.deviceToken,
      hostId: claimed.hostId,
      hostPublicKey: deviceKeysFromOffer(offer),
      keys: deviceKeys,
    });
    const secondHello = await reconnect.connect();
    assert.equal(secondHello.epoch, hello.epoch);
    const replay = await reconnect.call("events.subscribe", { epoch: hello.epoch, afterSeq: checkpoint });
    assert.equal(replay.snapshotRequired, false);
    assert.ok(replay.replayed >= 1);
    const projectEvent = await waitFor(() => reconnect.events.find((event) => event.topic === "project.changed"));
    assert.equal(projectEvent.data.id, projectResult.project.id);

    const scopeUrl = new URL(`/api/devices/${encodeURIComponent(claimed.deviceId)}/scope`, localUrl);
    const narrowScope = await fetch(scopeUrl, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projects: [] }),
    });
    assert.equal(narrowScope.status, 200);
    const devicesAfterScope = await (await fetch(new URL("/api/devices", localUrl))).json();
    assert.deepEqual(devicesAfterScope.devices[0].scope, { projects: [] });
    assert.deepEqual((await reconnect.call("device.self", {})).device.scope, { projects: [] });
    assert.deepEqual((await reconnect.call("snapshot.get", {})).missions, []);
    assert.deepEqual((await reconnect.call("project.list", {})).projects, []);
    await assert.rejects(reconnect.call("session.list", { projectId: projectResult.project.id }), { code: "forbidden_project" });

    const hiddenProjectResponse = await fetch(new URL("/api/projects", localUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Hidden Project", source: { kind: "empty" } }),
    });
    assert.equal(hiddenProjectResponse.status, 201);
    const hiddenProject = (await hiddenProjectResponse.json()).project;
    assert.equal(reconnect.events.some((event) => event.topic === "project.changed" && event.data.id === hiddenProject.id), false);

    await writeFile(join(repoPath, "loop/state/rev06.json"), JSON.stringify({
      projectId: projectResult.project.id,
      tasks: { "link-contract": { status: "working", round: 2, engineId: "codex" } },
    }));
    await writeFile(join(repoPath, "loop/missions/rev07.json"), JSON.stringify({
      name: "Hidden project mission",
      tasks: [{ id: "hidden-task", title: "Project B task", deps: [], backlog: ["M19.3"] }],
    }));
    await writeFile(join(repoPath, "loop/state/rev07.json"), JSON.stringify({
      projectId: hiddenProject.id,
      tasks: { "hidden-task": { status: "working", round: 1 } },
    }));
    await host.refresh();
    assert.deepEqual((await reconnect.call("snapshot.get", {})).missions, []);
    await host.context.eventLog.append("mission.changed", {
      id: "mission:legacy-without-project", name: "Legacy mission", status: "running", tasks: [], updatedAt: Date.now(),
    });

    const restoreScope = await fetch(scopeUrl, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projects: [projectResult.project.id] }),
    });
    assert.equal(restoreScope.status, 200);

    await reconnect.call("events.unsubscribe", {});
    reconnect.events = [];
    const scopedReplay = await reconnect.call("events.subscribe", { epoch: hello.epoch, afterSeq: 0 });
    await waitFor(() => reconnect.events.length >= scopedReplay.replayed);
    assert.deepEqual(
      reconnect.events.filter((event) => event.topic === "mission.changed").map((event) => event.data.projectId),
      [projectResult.project.id],
    );
    assert.equal(reconnect.events.some((event) => event.data?.id === "mission:legacy-without-project"), false);
    const scopedSnapshot = await reconnect.call("snapshot.get", {});
    assert.deepEqual(scopedSnapshot.missions.map((mission) => mission.projectId), [projectResult.project.id]);
    assert.equal(scopedSnapshot.missions.some((mission) => mission.projectId === hiddenProject.id), false);
    assert.deepEqual(scopedSnapshot.usage.providers, (await reconnect.call("usage.summary", {})).providers);

    await writeFile(join(repoPath, "loop/state/rev07.json"), JSON.stringify({
      projectId: hiddenProject.id,
      tasks: { "hidden-task": { status: "reviewing", round: 1 } },
    }));
    await host.refresh();
    await writeFile(join(repoPath, "loop/state/rev06.json"), JSON.stringify({
      projectId: projectResult.project.id,
      tasks: { "link-contract": { status: "reviewing", round: 2, engineId: "codex" } },
    }));
    await host.refresh();
    await waitFor(() => reconnect.events.some((event) => event.topic === "mission.changed"
      && event.data.projectId === projectResult.project.id && event.data.tasks[0]?.status === "reviewing"));
    assert.deepEqual(
      reconnect.events.filter((event) => event.topic === "mission.changed").map((event) => event.data.projectId),
      [projectResult.project.id, projectResult.project.id],
    );

    await host.refresh();
    const workers = await reconnect.call("worker.list", { projectId: projectResult.project.id });
    assert.equal(workers.workers[0].id, "term-1");
    assert.equal(workers.workers[0].status, "working");
    const streamsBefore = reconnect.streams.length;
    await reconnect.call("stream.subscribe", { streamId: workers.workers[0].streamId, fromOffset: 0 });
    await waitFor(() => reconnect.streams.length > streamsBefore);
    const streamScope = await fetch(scopeUrl, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projects: [] }),
    });
    assert.equal(streamScope.status, 200);
    host.context.streams.append(workers.workers[0].streamId, Buffer.from("private output\n"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reconnect.streams.some((chunk) => chunk.data.includes("private output")), false);
    const restoreStreamScope = await fetch(scopeUrl, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projects: [projectResult.project.id] }),
    });
    assert.equal(restoreStreamScope.status, 200);

    const message = await reconnect.call("worker.message", { workerId: "term-1", text: "continue the task" });
    assert.deepEqual(message, { accepted: true });
    await waitFor(async () => (await readFile(messagePath, "utf8").catch(() => "")).includes("continue the task"));
    const history = await reconnect.call("session.history", { sessionId: "term-1" });
    assert.deepEqual(history.messages.map((entry) => entry.role), ["system", "user"]);
    assert.deepEqual(history.messages.map((entry) => entry.text), ["agent output", "continue the task"]);

    const uploadBytes = Buffer.from("background upload stays end-to-end encrypted");
    const uploadDigest = createHash("sha256").update(uploadBytes).digest("hex");
    const upload = await reconnect.call("asset.uploadBegin", {
      projectId: projectResult.project.id,
      name: "background.txt",
      mime: "text/plain",
      size: uploadBytes.length,
      sha256: uploadDigest,
    });
    const uploadRequest = createRequest({
      method: "asset.uploadChunk",
      params: { uploadId: upload.uploadId, offset: 0, data: encodeB64u(uploadBytes) },
      idem: ulid(),
    });
    const uploadContext = {
      hostId: claimed.hostId,
      deviceId: claimed.deviceId,
      uploadId: upload.uploadId,
      offset: 0,
    };
    const uploadKey = deriveUploadKey({
      hostPrivateKey: host.context.identity.hostPrivateKey,
      devicePublicKey: deviceKeys.publicKey,
      hostId: claimed.hostId,
      deviceId: claimed.deviceId,
    });
    const encryptedRequest = sealUploadMessage(uploadKey, uploadRequest, uploadContext, "device-to-host");
    const uploadResponse = await fetch(new URL("/v1/uploads/chunks", relayUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${claimed.deviceToken}`,
      },
      body: JSON.stringify({ uploadId: upload.uploadId, offset: 0, data: encodeB64u(encryptedRequest) }),
    });
    assert.equal(uploadResponse.status, 200);
    const encryptedResult = decodeB64u((await uploadResponse.json()).data);
    const uploadResult = JSON.parse(openUploadMessage(uploadKey, encryptedResult, uploadContext, "host-to-device").toString("utf8"));
    assert.equal(uploadResult.ok, true);
    assert.deepEqual(uploadResult.result, { receivedBytes: uploadBytes.length });
    const finishedUpload = await reconnect.call("asset.uploadFinish", { uploadId: upload.uploadId });
    assert.deepEqual(await readFile(host.context.assets.filePath(finishedUpload.asset.id)), uploadBytes);

    const revokeResponse = await fetch(new URL(`/api/devices/${encodeURIComponent(claimed.deviceId)}`, localUrl), { method: "DELETE" });
    assert.equal(revokeResponse.status, 200);
    assert.equal(await reconnect.waitForClose(), 4401);
    const stored = await readFile(join(directory, "host-data", "devices.json"), "utf8").then(JSON.parse);
    assert.ok(stored.devices[0].revokedAt);
  } finally {
    first?.close();
    reconnect?.close();
    await host.close();
    await relay.close();
    delete process.env.FAKE_ORCA_PROJECT_PATH;
    delete process.env.FAKE_ORCA_MESSAGES;
  }
});

test("Link event replay survives relay and host restarts, resets recover from a snapshot, and active revocation closes with 4401", async () => {
  const directory = await temporaryDirectory("harness-link-chaos-");
  directories.add(directory);
  const previousPath = process.env.PATH;
  const previousEnvironment = new Map();
  const envKeys = ["FAKE_ORCA_PROJECT_PATH", "FAKE_ORCA_MESSAGES", "HARNESS_REPO_PATH", "HARNESS_PROJECTS_ROOT", "HARNESS_ORCA_BIN", "HARNESS_LOOP_CONFIG"];
  for (const key of envKeys) previousEnvironment.set(key, process.env[key]);

  const fake = await installFakeOrca(directory, fakeOrca);
  process.env.PATH = `${fake.bin}${delimiter}${process.env.PATH ?? ""}`;
  const repoPath = join(directory, "harness-repo");
  const projectsRoot = join(directory, "projects");
  process.env.FAKE_ORCA_PROJECT_PATH = join(directory, "missing-terminal-project");
  process.env.FAKE_ORCA_MESSAGES = join(directory, "terminal-messages.txt");
  process.env.HARNESS_REPO_PATH = repoPath;
  process.env.HARNESS_PROJECTS_ROOT = projectsRoot;
  process.env.HARNESS_ORCA_BIN = fake.executable;
  delete process.env.HARNESS_LOOP_CONFIG;
  await mkdir(join(repoPath, "loop/state"), { recursive: true });
  await mkdir(join(repoPath, "loop/missions"), { recursive: true });
  await writeFile(join(repoPath, "loop/state/rev06.json"), JSON.stringify({
    tasks: { "link-contract": { status: "working", round: 2 } },
  }));
  await writeFile(join(repoPath, "loop/missions/rev06.json"), JSON.stringify({
    name: "Link contract",
    tasks: [{ id: "link-contract", title: "Link contract fixes", deps: [], backlog: [] }],
  }));

  const relayEnv = { ...process.env, NODE_ENV: "test", RELAY_SECRETS: "link-chaos-test-secret-000000000000000" };
  const startRelay = async (port = 0) => {
    const instance = await createRelayServer({ env: relayEnv, store: new MemoryStore(), logger: () => {} });
    const address = await instance.listen(port, "127.0.0.1");
    return { instance, port: address.port, url: `http://127.0.0.1:${address.port}` };
  };
  const hostHome = join(directory, "host-data");
  const createHostInstance = (relayUrl) => createHost({
    home: hostHome,
    repoPath,
    projectsRoot,
    orcaExecutable: fake.executable,
    enableOrcaProvider: true,
    loopConfig: false,
    relayUrl,
    hostPort: 0,
    pollIntervalMs: 60_000,
  });
  const observed = [];
  const deviceOptions = (claimed, deviceKeys) => ({
    relayUrl: relayUrlValue,
    deviceId: claimed.deviceId,
    deviceToken: claimed.deviceToken,
    hostId: claimed.hostId,
    hostPublicKey: deviceKeysFromOffer(pairingOffer),
    keys: deviceKeys,
    onEvent: (event) => observed.push(event),
  });
  const clients = [];
  const hosts = [];
  let relay;
  let relayUrlValue;
  let pairingOffer;
  let claimed;
  let host;

  const connectDevice = async (deviceKeys) => {
    const device = new DeviceLink(deviceOptions(claimed, deviceKeys));
    clients.push(device);
    await device.connect();
    return device;
  };
  const waitForProjectEvent = (name) => waitFor(
    () => observed.find((event) => event.topic === "project.changed" && event.data.name === name),
    { message: `device did not receive project.changed for ${name}` },
  );
  const assertContinuousDelivery = (activeHost, epoch, afterSeq, throughSeq) => {
    const expected = activeHost.context.eventLog.events
      .filter((event) => event.epoch === epoch && event.seq > afterSeq && event.seq <= throughSeq)
      .map((event) => event.seq);
    const deliveries = clients.map((client) => client.events
      .filter((event) => event.epoch === epoch && event.seq > afterSeq && event.seq <= throughSeq)
      .map((event) => event.seq));
    assert.deepEqual(expected, Array.from({ length: throughSeq - afterSeq }, (_, index) => afterSeq + index + 1));
    for (const delivery of deliveries) assert.equal(new Set(delivery).size, delivery.length);
    assert.deepEqual([...new Set(deliveries.flat())].sort((left, right) => left - right), expected);
  };

  try {
    relay = await startRelay();
    relayUrlValue = relay.url;
    host = await createHostInstance(relay.url);
    hosts.push(host);
    await waitFor(() => host.context.status().relayConnected, { message: "host did not connect to relay" });
    let localUrl = `http://127.0.0.1:${host.context.status().localAddress.port}`;
    const pairingResponse = await fetch(new URL("/api/pairings", localUrl), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(pairingResponse.status, 201);
    pairingOffer = decodePairingOffer((await pairingResponse.json()).link);
    const deviceKeys = generateX25519KeyPair();
    claimed = await new RelayAdapter().claimPairing({
      relayUrl: relay.url,
      pairingToken: pairingOffer.pairingToken,
      devicePublicKey: encodeB64u(deviceKeys.publicKey),
      deviceName: "Chaos phone",
      platform: "test",
    });
    let device = await connectDevice(deviceKeys);
    const snapshot = await device.call("snapshot.get", {});
    const epoch = snapshot.epoch;
    let lastSeq = snapshot.seq;
    await device.call("events.subscribe", { epoch, afterSeq: lastSeq });

    await host.context.createProject({ name: "before-relay-restart", source: { kind: "empty" } });
    const beforeRelayRestart = await waitForProjectEvent("before-relay-restart");
    assert.equal(beforeRelayRestart.seq, lastSeq + 1);
    lastSeq = beforeRelayRestart.seq;
    await host.refresh();
    assert.equal(observed.filter((event) => event.epoch === epoch && event.seq === lastSeq).length, 1);

    const relayPort = relay.port;
    await relay.instance.close();
    await waitFor(() => !host.context.status().relayConnected, { message: "host did not notice relay shutdown" });
    await device.waitForClose();
    relay = await startRelay(relayPort);
    await waitFor(() => host.context.status().relayConnected, { timeoutMs: 15_000, message: "host did not reconnect after relay restart" });
    await host.context.createProject({ name: "during-relay-restart", source: { kind: "empty" } });
    device = await connectDevice(deviceKeys);
    assert.equal((await device.call("host.hello", {
      client: { app: "host-e2e", version: "1.0.0", platform: "test" },
      protocol: 1,
      capabilities: ["link.events.v1"],
    })).epoch, epoch);
    const relayReplay = await device.call("events.subscribe", { epoch, afterSeq: lastSeq });
    assert.equal(relayReplay.snapshotRequired, false);
    assert.ok(relayReplay.replayed >= 1);
    const duringRelayRestart = await waitForProjectEvent("during-relay-restart");
    assert.ok(duringRelayRestart.seq > lastSeq);
    lastSeq = duringRelayRestart.seq;
    assertContinuousDelivery(host, epoch, snapshot.seq, lastSeq);

    await host.close();
    await device.waitForClose();
    host = await createHostInstance(relay.url);
    hosts.push(host);
    await waitFor(() => host.context.status().relayConnected, { message: "restarted host did not connect to relay" });
    localUrl = `http://127.0.0.1:${host.context.status().localAddress.port}`;
    await host.context.createProject({ name: "during-host-restart", source: { kind: "empty" } });
    device = await connectDevice(deviceKeys);
    const restartedHello = await device.call("host.hello", {
      client: { app: "host-e2e", version: "1.0.0", platform: "test" },
      protocol: 1,
      capabilities: ["link.events.v1"],
    });
    assert.equal(restartedHello.epoch, epoch);
    assert.ok(restartedHello.seq >= lastSeq + 1);
    const hostReplay = await device.call("events.subscribe", { epoch, afterSeq: lastSeq });
    assert.equal(hostReplay.snapshotRequired, false);
    assert.ok(hostReplay.replayed >= 1);
    const duringHostRestart = await waitForProjectEvent("during-host-restart");
    assert.ok(duringHostRestart.seq > lastSeq);
    lastSeq = duringHostRestart.seq;
    assertContinuousDelivery(host, epoch, snapshot.seq, lastSeq);

    device.close();
    await device.waitForClose();
    await host.context.eventLog.reset();
    const resetDevice = await connectDevice(deviceKeys);
    const resetHello = await resetDevice.call("host.hello", {
      client: { app: "host-e2e", version: "1.0.0", platform: "test" },
      protocol: 1,
      capabilities: ["link.events.v1"],
    });
    assert.notEqual(resetHello.epoch, epoch);
    assert.equal(resetHello.seq, 0);
    const resetSubscription = await resetDevice.call("events.subscribe", { epoch, afterSeq: lastSeq });
    assert.equal(resetSubscription.snapshotRequired, true);
    const recoveredSnapshot = await resetDevice.call("snapshot.get", {});
    assert.equal(recoveredSnapshot.epoch, resetHello.epoch);
    const recoveredSubscription = await resetDevice.call("events.subscribe", {
      epoch: recoveredSnapshot.epoch,
      afterSeq: recoveredSnapshot.seq,
    });
    assert.equal(recoveredSubscription.snapshotRequired, false);
    await host.context.createProject({ name: "after-log-reset", source: { kind: "empty" } });
    const afterReset = await waitForProjectEvent("after-log-reset");
    assert.equal(afterReset.epoch, recoveredSnapshot.epoch);
    assert.equal(afterReset.seq, 1);
    assert.equal(observed.filter((event) => event.epoch === recoveredSnapshot.epoch && event.seq === 1).length, 1);

    const revokeResponse = await fetch(new URL(`/api/devices/${encodeURIComponent(claimed.deviceId)}`, localUrl), { method: "DELETE" });
    assert.equal(revokeResponse.status, 200);
    assert.equal(await resetDevice.waitForClose(), 4401);
    assert.ok(host.context.devices.get(claimed.deviceId).revokedAt);
    assert.equal(host.context.devices.allowlist().includes(claimed.deviceId), false);
    assert.equal(host.context.status().deviceCount, 0);
    assert.equal(host.context.status().relayConnected, true);
    const revocationEvents = host.context.eventLog.events.filter((event) => event.topic === "device.revoked" && event.data.id === claimed.deviceId);
    assert.equal(revocationEvents.length, 1);
  } finally {
    for (const client of clients) client.close();
    for (const activeHost of hosts.reverse()) await activeHost.close();
    await relay?.instance.close();
    process.env.PATH = previousPath;
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

function deviceKeysFromOffer(offer) {
  return Buffer.from(offer.hostPublicKey, "base64url");
}
