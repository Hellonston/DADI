import { CodexLogin } from "./providers/codex-login.mjs";
import { HostPresentationStore } from "./presentation.mjs";
import os from "node:os";
import { chmod, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LinkSession } from "../../protocol/src/session.mjs";
import { decodeB64u, encodeB64u } from "../../protocol/src/b64u.mjs";
import { x25519 } from "../../protocol/src/crypto.mjs";
import { deriveUploadKey, openUploadMessage, sealUploadMessage } from "../../protocol/src/upload-crypto.mjs";
import { ulid } from "../../protocol/src/ulid.mjs";
import { writeJsonAtomic, readJson } from "./files.mjs";
import { EventLog, IdempotencyStore } from "./storage.mjs";
import { StreamStore } from "./streams.mjs";
import { AssetStore, publicAsset } from "./assets.mjs";
import { SessionHistoryStore } from "./history.mjs";
import { DeviceStore, publicDevice, scopeIncludes } from "./devices.mjs";
import { ProjectsProvider } from "./providers/projects.mjs";
import { WorkersProvider } from "./providers/workers.mjs";
import { DurableWorkersProvider, WorkerSources } from "./providers/durable-workers.mjs";
import { MissionProvider } from "./providers/mission.mjs";
import { ApprovalsProvider } from "./providers/approvals.mjs";
import { createApprovalSync } from "./approval-sync.mjs";
import { GenerationStore } from "./generations.mjs";
import { GenerationSubmission } from "./generation-submit.mjs";
import { MonocodeProvider } from "./providers/monocode.mjs";
import { OrcaDataProvider, UsageProvider } from "./providers/orca-data.mjs";
import { createOrcaRunner, diffRecordSets } from "./providers/shared.mjs";
import { createAppRefresh, createProviderRefresh, APP_WORKING_REFRESH_MS, MIN_PROVIDER_REFRESH_MS } from "./provider-refresh.mjs";
import { createPairingOffer, loadIdentity } from "./identity.mjs";
import { HostRelayClient, DEFAULT_RELAY_URL } from "./relay-client.mjs";
import { createControlServer } from "./control.mjs";
import { createMobileCreator } from "./mobile-creator.mjs";
import { createMobileWorkspace } from "./mobile-workspace.mjs";
import { createRpcDispatcher } from "./rpc.mjs";
import { createHostCommands } from "./host-commands.mjs";
import { SavedHosts } from "./client/hosts.mjs";
import { createClientApi } from "./client/api.mjs";
import { PushNotifier } from "./push.mjs";
import { projectAppearance } from "./appearance.mjs";
import { createScheduler } from "./scheduler/service.mjs";
import { createRunnerExecutor } from "./scheduler/runner.mjs";
import { createSchedulerApi } from "./scheduler/api.mjs";
import { createWorkerPlatform, createWorkerSchedulerExecutor } from "./workers/platform.mjs";
import { createWorkerApi, createRunBroker } from "./workers/api.mjs";
import { createNativeWorkerAdapters } from "./workers/native-adapter.mjs";
import { HeadlessOwner } from "./workers/headless-owner.mjs";
import { createOwnerApi } from "./workers/owner-api.mjs";
import { createWorkerProviderExecutor } from "./workers/provider-executor.mjs";
import { createProviderModels } from "./providers/codex-models.mjs";
import { BrowserEngine } from "./browser/engine.mjs";
import { OwnerBrowser } from "./browser/owner.mjs";
import { IntegrationConnections } from "./integrations/connections.mjs";
import { ownerRequest } from "./workers/owner-cli.mjs";
import { CapabilityCatalog } from "./capabilities/catalog.mjs";
import { ControlEndpointFile, defaultControlEndpointPath } from "./control-endpoint-file.mjs";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEFAULT_POLL_MS = MIN_PROVIDER_REFRESH_MS;
const ACTIVE_DEVICE_WINDOW_MS = 60_000;

async function missionPaths(options, repoPath) {
  const explicitConfig = options.loopConfig === false ? null : options.loopConfig ?? process.env.HARNESS_LOOP_CONFIG;
  if (!explicitConfig) {
    return {
      repoPath,
      stateDir: options.missionStateDir ?? join(repoPath, "loop/state"),
      logsDir: options.missionRunsDir ?? join(repoPath, "loop/runs"),
    };
  }
  const configPath = resolve(explicitConfig);
  const config = await readJson(configPath, null);
  if (!config) throw new Error(`mission loop config not found: ${configPath}`);
  const root = resolve(config.repoPath ?? repoPath);
  return {
    repoPath: root,
    stateDir: options.missionStateDir ?? resolve(root, config.stateDir ?? "loop/state"),
    logsDir: options.missionRunsDir ?? resolve(root, config.logsDir ?? "loop/runs"),
  };
}

const EVENT_COLLECTIONS = new Map([
  ["project.changed", "projects"],
  ["session.changed", "sessions"],
  ["worker.changed", "workers"],
  ["run.changed", "runs"],
  ["approval.requested", "approvals"],
  ["approval.resolved", "approvals"],
  ["mission.changed", "missions"],
]);

function restoreEventState(events) {
  const collections = new Map([...EVENT_COLLECTIONS.values()].map((name) => [name, new Map()]));
  let usage = { providers: [] };
  for (const event of events) {
    if (event.topic === "usage.changed" && Array.isArray(event.data?.providers)) {
      usage = { providers: event.data.providers };
      continue;
    }
    const collection = collections.get(EVENT_COLLECTIONS.get(event.topic));
    if (collection && event.data?.id) collection.set(event.data.id, event.data);
  }
  return {
    ...Object.fromEntries([...collections].map(([name, records]) => [name, [...records.values()]])),
    usage,
  };
}

function terminalTombstones(previous, incoming, now) {
  const ids = new Set(incoming.map((record) => record.id));
  return previous.filter((record) => !ids.has(record.id)).map((record) => ({
    ...record,
    status: record.status === "failed" || record.status === "blocked" ? record.status : "merged",
    updatedAt: now(),
  }));
}

function sessionTombstones(previous, incoming, now) {
  const ids = new Set(incoming.map((record) => record.id));
  return previous.filter((record) => !ids.has(record.id)).map((record) => ({ ...record, status: "done", revision: record.revision + 1, updatedAt: now() }));
}

export async function createHost(options = {}) {
  const ownerMode = options.ownerMode ?? process.env.HARNESS_OWNER_MODE ?? "native";
  if (!["native", "headless"].includes(ownerMode)) throw new Error("Invalid host owner mode");
  const now = options.now ?? Date.now;
  const home = resolve(options.home ?? process.env.HARNESS_HOME ?? join(os.homedir(), ".harness"));
  const relayUrl = options.relayUrl ?? process.env.HARNESS_RELAY_URL ?? DEFAULT_RELAY_URL;
  const repoPath = resolve(options.repoPath ?? process.env.HARNESS_REPO_PATH ?? REPOSITORY_ROOT);
  const projectsRoot = resolve(options.projectsRoot ?? process.env.HARNESS_PROJECTS_ROOT ?? join(os.homedir(), "Projects"));
  const hostPort = options.hostPort ?? Number(process.env.HARNESS_HOST_PORT ?? 4545);
  const pollIntervalMs = Math.max(MIN_PROVIDER_REFRESH_MS, options.pollIntervalMs ?? DEFAULT_POLL_MS);
  const orcaEnabled = options.enableOrcaProvider ?? Boolean(options.orca || process.env.HARNESS_ENABLE_ORCA_PROVIDER === "1");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);

  const identity = await loadIdentity({ home, relayUrl, hostName: options.hostName ?? os.hostname() });
  const presentation = new HostPresentationStore(home, identity.hostName);
  const [eventLog, idempotency, devices, assets, history] = await Promise.all([
    new EventLog({ directory: join(home, "events"), now, ...(options.eventRetention ?? {}) }).open(),
    new IdempotencyStore({ path: join(home, "idempotency.json"), now }).open(),
    new DeviceStore({ home, now }).open(),
    new AssetStore({ home, now, ...(options.assetOptions ?? {}) }).open(),
    new SessionHistoryStore({ home, now }).open(),
  ]);
  const pushNotifier = options.pushNotifier ?? new PushNotifier({
    identity,
    devices,
    fetchImpl: options.fetchImpl ?? fetch,
    onResult: options.onPushResult,
  });
  const orca = options.orca ?? (orcaEnabled ? createOrcaRunner({ executable: options.orcaExecutable ?? process.env.HARNESS_ORCA_BIN ?? "orca" }) : null);
  const projectProvider = new ProjectsProvider({ path: join(home, "projects.json"), projectsRoot, defaultRepoPath: repoPath, orca, now });
  await projectProvider.open();
  const streams = new StreamStore({ maxBytes: options.streamLimitBytes });
  let workersProvider = orcaEnabled ? new WorkersProvider({ orca, now, onOutput: (streamId, bytes) => streams.append(streamId, bytes) }) : null;
  const paths = await missionPaths(options, repoPath);
  const missionProvider = new MissionProvider({ ...paths, now });
  const monocode = options.monocode ?? new MonocodeProvider({ now });
  const dataProvider = orcaEnabled ? new OrcaDataProvider({ orca, now }) : null;
  const usageProvider = orcaEnabled ? new UsageProvider({ orca, now }) : null;
  const approvals = new ApprovalsProvider({ control: monocode ? (action, input) => monocode.control(action, input) : null });
  const state = {
    ...restoreEventState(eventLog.events),
    automations: [],
    assets: [...assets.assets.values()].map(publicAsset),
    generations: [],
  };
  monocode.rememberSessions(state.sessions.filter((session) => session.id.startsWith("monocode_")));
  const providerErrors = {};
  const startedAt = now();
  let localAddress = null;
  let lastActivityAt = 0;
  let refreshController;
  let appRefresh;
  let pollTimer;
  let appTimer;
  let providerLock = Promise.resolve();
  let controlEndpointWatcher;
  let closing = false;
  let resolveClosed;
  const closed = new Promise((resolve) => { resolveClosed = resolve; });

  const generations = options.generations ?? new GenerationStore({
    root: options.creativeRoot ?? process.env.HARNESS_CREATIVE_ROOT,
    projects: () => state.projects,
    control: monocode ? (action, input) => monocode.control(action, input) : null,
    now,
    onChange: (record) => context.publish("generations", "generation.changed", record),
  });
  const generationSubmit = options.generationSubmit ?? new GenerationSubmission({
    control: monocode ? (action, input, requestOptions) => monocode.control(action, input, requestOptions) : null,
    generations,
    projects: () => state.projects,
  });

  const context = {
    identity,
    presentation,
    home,
    orcaEnabled,
    state,
    now,
    eventLog,
    idempotency,
    devices,
    assets,
    generations,
    generationSubmit,
    history,
    streams,
    projects: projectProvider,
    monocode,
    workers: workersProvider,
    dataProvider,
    usage: usageProvider,
    approvals,
    providerErrors,
    relayState: { connected: false },
    async publish(collection, topic, record) {
      if (!collection) return eventLog.append(topic, record);
      const commit = () => {
        const previous = state[collection] ?? [];
        const index = previous.findIndex(entry => entry.id === record.id);
        state[collection] = index < 0 ? [...previous, record] : previous.map((entry, i) => i === index ? record : entry);
      };
      if (topic) await eventLog.append(topic, record, { commit });
      else commit();
      return record;
    },
    async createPairing({ access = "member" } = {}, requestKey) {
      if (requestKey && pairingState?.requestKey === requestKey) {
        if (pairingState.access !== access) throw Object.assign(new Error("Pairing identity was reused"), { code: "conflict" });
        return { ...pairingState.cached, pairing: pairingState };
      }
      const result = await createPairingOffer({ identity, path: join(home, "pairing.json"), now, access });
      pairingState = result.pairing;
      if (requestKey) {
        pairingState = { ...pairingState, requestKey, cached: { offer: result.offer, link: result.link, code: result.code } };
        await writeJsonAtomic(join(home, "pairing.json"), pairingState, { mode: 0o600 });
      }
      return result;
    },
    async createProject(body) {
      if (!body || typeof body.name !== "string" || !body.source || typeof body.source !== "object") {
        throw Object.assign(new Error("project name and source are required"), { code: "invalid_params" });
      }
      const project = await projectProvider.create(body);
      await context.publish("projects", "project.changed", project);
      return project;
    },
    async setDeviceScope(deviceId, projectIds) {
      const device = await devices.setScope(deviceId, projectIds);
      for (const peer of relay.peers.values()) {
        if (peer.deviceId !== deviceId) continue;
        for (const [streamId, subscription] of peer.streamSubscriptions) {
          const worker = state.workers.find((record) => record.streamId === streamId);
          if (!worker || !scopeIncludes(device.scope, worker.projectId)) {
            subscription.close();
            peer.streamSubscriptions.delete(streamId);
          }
        }
      }
      return publicDevice(device);
    },
    async revokeDevice(deviceId) {
      const current = devices.get(deviceId);
      const wasActive = Boolean(current && !current.revokedAt);
      const device = await devices.revoke(deviceId);
      await relay.allowlistChanged().catch(() => {});
      let remoteError;
      try {
        const response = await fetch(new URL(`/v1/devices/${encodeURIComponent(deviceId)}`, identity.relayUrl), {
          method: "DELETE",
          headers: { authorization: `Bearer ${identity.hostToken}` },
        });
        if (!response.ok) {
          const result = await response.json().catch(() => ({}));
          remoteError = Object.assign(new Error(result?.error?.message ?? "relay device revocation failed"), { code: result?.error?.code ?? "relay_error" });
        }
      } catch (error) {
        remoteError = error;
      }
      if (wasActive) await eventLog.append("device.revoked", publicDevice(device));
      if (remoteError) throw Object.assign(new Error("device was revoked locally, but the relay could not be updated"), { code: "unavailable", cause: remoteError });
      return publicDevice(device);
    },
    status() {
      return {
        hostId: identity.hostId,
        hostName: identity.hostName,
        presentation: presentation.get(),
        ownerMode,
        persistentService: process.env.HARNESS_SERVICE_NAME ?? null,
        processId: process.pid,
        relayUrl: identity.relayUrl,
        relayConnected: context.relayState.connected,
        localAddress,
        startedAt,
        uptimeMs: Math.max(0, now() - startedAt),
        projectCount: state.projects.length,
        missionCount: state.missions.length,
        deviceCount: devices.list({ includeRevoked: false }).length,
        providerErrors: { ...providerErrors },
        scheduler: context.scheduler?.status ?? null,
      };
    },
    // A forced refresh reads everything again: the Orca CLI providers and the Harness app.
    async refresh() {
      await providerLock.catch(() => {});
      const [orcaRead] = await Promise.all([
        refreshController?.refresh({ force: true }) ?? Promise.resolve(false),
        appRefresh?.boost().catch(() => false),
      ]);
      return orcaRead;
    },
    boostApp() {
      return appRefresh?.boost().catch(() => false) ?? Promise.resolve(false);
    },
    noteActivity() {
      lastActivityAt = now();
      void appRefresh?.tick().catch(() => {});
      return refreshController?.refresh() ?? Promise.resolve(false);
    },
  };

  let workerAdapters = options.workerAdapters;
  let workerBrowser;
  let workerOwnerBrowser;
  let workerCatalog;
  let headlessOwner;
  let workerAuthority;
  let durableRefreshQueued = false;
  if (!workerAdapters) {
    if (ownerMode === "headless") {
      headlessOwner = await new HeadlessOwner({ home, ...options.headlessOwner }).open();
      context.ownerApi = await createOwnerApi(headlessOwner, home);
    }
    const authorityOptions = { lookupBinding: ({ userId, workerId }) => {
      try { return context.workerPlatform?.runtime.store.worker(userId, workerId).binding ?? null; }
      catch { return null; }
    } };
    const native = headlessOwner?.adapters(authorityOptions) ?? createNativeWorkerAdapters({home, ...authorityOptions});
    workerAuthority = native;
    workerCatalog = new CapabilityCatalog({path:join(home,"capabilities.db"),authorizeWorker:native.authorizeWorker,authorizeAccount:native.authorizeIntegrationAccount,authorizeProject:native.authorizeProject,secretStore:native.secretStore,allowOrigin:native.allowOrigin,nativeCatalog:native.nativeCatalog,nativeExecute:native.nativeExecute}).open();
    const broker = createRunBroker({hostId:identity.hostId,catalog:workerCatalog,integrationAccounts:native.integrationAccounts,resolveSkills:input=>workerCatalog.resolveSkills(input)});
    workerBrowser = new BrowserEngine({root:join(home,"browser"),authorize:identity=>broker.authorize(identity) || workerOwnerBrowser?.authorize(identity)});
    workerOwnerBrowser = new OwnerBrowser({browser:workerBrowser,runtime:()=>context.workerPlatform.runtime});
    broker.setBrowser(workerBrowser);
    const executor = createWorkerProviderExecutor({home,...native,hostContext:()=>({hostId:identity.hostId}),resolveSkills:async ({userId,workerId,skills}) => {
      if (!skills.length) return [];
      const resolved=await workerCatalog.resolveSkills({userId,workerId,grants:skills});
      if (resolved.length !== skills.length) throw Object.assign(new Error("Worker skill assignment is unavailable"),{code:"forbidden"});
      return resolved;
    },brokerUrl:()=>`http://127.0.0.1:${localAddress.port}/api/worker-broker`});
    workerAdapters = {...native,executor,broker,start:false};
  }

  const runnerExecutor = options.schedulerExecutor ?? createRunnerExecutor({
    home,
    accounts: { claude: process.env.HARNESS_CLAUDE_CONFIG_DIR, codex: process.env.HARNESS_CODEX_HOME },
    maxConcurrent: options.schedulerMaxConcurrent,
  });
  const schedulerExecutor = workerAdapters ? createWorkerSchedulerExecutor({getPlatform: () => context.workerPlatform, fallback:runnerExecutor}) : runnerExecutor;
  const scheduler = await createScheduler({
    home,
    now,
    executor: schedulerExecutor,
    maxConcurrent: schedulerExecutor.maxConcurrent,
    leaseMs: options.schedulerLeaseMs,
    pollIntervalMs: options.schedulerPollIntervalMs,
    start: false,
  });
  context.scheduler = scheduler;
  try {
    context.schedulerApi = await createSchedulerApi(scheduler, { home });
  } catch (error) {
    await scheduler.close();
    throw error;
  }
  if (workerAdapters) {
    try {
      context.workerBroker = workerAdapters.broker;
      context.workerPlatform = await createWorkerPlatform({home, maxConcurrent: options.workerMaxConcurrent ?? Number(process.env.HARNESS_MAX_CONCURRENT_WORKERS ?? 3), ...workerAdapters});
      context.workerApi = await createWorkerApi(context.workerPlatform, {home,catalog:workerCatalog ?? workerAdapters.catalog,browserOwner:workerOwnerBrowser,getWorkspace:()=>context.mobileWorkspace});
    } catch (error) {
      await context.workerPlatform?.close();
      await context.providerSetup?.close();
      if (error.code !== "conflict") { await scheduler.close(); await workerBrowser?.close(); throw error; }
    }
  }

  if (workerAuthority && context.workerPlatform) {
    const durable = new DurableWorkersProvider({ platform: context.workerPlatform, authority: workerAuthority, onOutput: (id, text) => streams.append(id, text) });
    context.durableWorkers = durable;
    workersProvider = new WorkerSources([durable, workersProvider]);
    context.workers = workersProvider;
    const store = context.workerPlatform.runtime.store;
    store.db.exec("CREATE TABLE IF NOT EXISTS worker_link_messages(id TEXT PRIMARY KEY)");
    store.onChange = () => {
      if (durableRefreshQueued || closing) return;
      durableRefreshQueued = true;
      queueMicrotask(() => {
        durableRefreshQueued = false;
        if (!closing) void serialized(refreshDurable).catch(error => console.error("Worker Link refresh failed:", error.message));
      });
    };
  }

  if (workerCatalog && context.workerPlatform) {
    context.integrationConnections = new IntegrationConnections({ catalog: workerCatalog, runtime: context.workerPlatform.runtime, hostId: identity.hostId,
      owner: headlessOwner ?? { request: (action, input) => ownerRequest(home, action, input) },
      wake: () => { void context.workerPlatform.drain().catch(() => {}); }, now });
    context.workerBroker?.setConnections(context.integrationConnections);
    context.integrationApi = await createOwnerApi({ request: (action, input) => context.integrationConnections.ownerRequest(action, input) }, home, "/api/integrations/");
  }
  if (context.workerPlatform && (workerCatalog ?? workerAdapters?.catalog)) {
    const owner = (action, input) => headlessOwner
      ? headlessOwner.request(action, input)
      : ownerRequest(home, action, input);
    if (headlessOwner) context.providerSetup = new CodexLogin({
      home, binary: options.codexBinary ?? process.env.HARNESS_CODEX_BIN,
      accountDirectory: join(headlessOwner.appData, "provider-accounts", "codex", "phone"), owner,
    });
    const providerModels = workerAuthority && createProviderModels({ authority: workerAuthority, binary: context.providerSetup?.binary ?? "codex" });
    context.mobileWorkspace = createMobileWorkspace({
      platform: context.workerPlatform, catalog: workerCatalog ?? workerAdapters.catalog,
      integrationRequest: (action, input, requestId) => context.integrationConnections.ownerRequest(action, input, requestId),
      browser: workerOwnerBrowser, scheduler, projects: () => context.state.projects,
      owner,
      providerSetup: context.providerSetup,
      providerModels,
      createSession: async (project, input) => {
        const session = await context.durableWorkers.createSession(project, input);
        await serialized(refreshDurable);
        return session;
      },
      creator: createMobileCreator({ assets, projects: () => context.state.projects, owner }),
    });
  }
  const rpc = createRpcDispatcher(context);
  context.hostCommands = createHostCommands({ context, catalog: workerCatalog, browserOwner: workerOwnerBrowser, owner: headlessOwner });
  let pairingState = await readJson(join(home, "pairing.json"), null);
  let usedPairings = await readJson(join(home, "used-pairings.json"), { nonces: [] });
  let claimChain = Promise.resolve();

  async function acceptPairingClaim(claim) {
    const operation = async () => {
      let key;
      try {
        key = decodeB64u(claim.devicePublicKey, { length: 32 });
        x25519(identity.hostPrivateKey, key);
      } catch {
        return { t: "pairing.reject", claimId: claim.claimId, code: "invalid_key" };
      }
      if ((usedPairings.nonces ?? []).includes(claim.nonce)) return { t: "pairing.reject", claimId: claim.claimId, code: "pairing_used" };
      if (!pairingState || pairingState.nonce !== claim.nonce) return { t: "pairing.reject", claimId: claim.claimId, code: "pairing_used" };
      if (pairingState.expiresAt <= now()) return { t: "pairing.reject", claimId: claim.claimId, code: "pairing_expired" };
      const deviceId = ulid();
      const device = {
        id: deviceId,
        publicKey: key.toString("base64url"),
        name: claim.name,
        platform: claim.platform,
        pairedAt: now(),
        scope: { projects: "all" },
        ...(pairingState.access === "owner" ? { access: "owner" } : {}),
      };
      usedPairings = { nonces: [...(usedPairings.nonces ?? []), claim.nonce].slice(-5000) };
      await writeJsonAtomic(join(home, "used-pairings.json"), usedPairings, { mode: 0o600 });
      await devices.add(device);
      pairingState = null;
      await writeJsonAtomic(join(home, "pairing.json"), null, { mode: 0o600 });
      await eventLog.append("device.paired", publicDevice(device));
      await relay.allowlistChanged();
      return { t: "pairing.accept", claimId: claim.claimId, deviceId };
    };
    const pending = claimChain.then(operation);
    claimChain = pending.catch(() => {});
    return pending;
  }

  async function handleUploadChunk(frame) {
    const device = devices.get(frame.deviceId);
    if (!device || device.revokedAt) throw new Error("upload device is not paired with this host");
    const uploadContext = {
      hostId: identity.hostId,
      deviceId: device.id,
      uploadId: frame.uploadId,
      offset: frame.offset,
    };
    const key = deriveUploadKey({
      hostPrivateKey: identity.hostPrivateKey,
      devicePublicKey: decodeB64u(device.publicKey, { length: 32 }),
      hostId: identity.hostId,
      deviceId: device.id,
    });
    const request = JSON.parse(openUploadMessage(
      key,
      decodeB64u(frame.data),
      uploadContext,
      "device-to-host"
    ).toString("utf8"));
    if (request?.v !== 1 || request.type !== "request"
      || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(request.id ?? "")
      || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(request.idem ?? "")
      || request.method !== "asset.uploadChunk"
      || request.params?.uploadId !== frame.uploadId
      || request.params?.offset !== frame.offset) {
      throw new Error("background upload request does not match its relay envelope");
    }

    let response;
    const peer = {
      deviceId: device.id,
      connId: frame.requestId,
      relay,
      session: { send: async (message) => { response = message; } },
    };
    await rpc(peer, request);
    if (!response) throw new Error("host did not return an upload response");
    return encodeB64u(sealUploadMessage(key, response, uploadContext, "host-to-device"));
  }

  const relay = new HostRelayClient({
    identity,
    devices,
    random: options.random,
    onStatus: (update) => Object.assign(context.relayState, update),
    onPairingClaim: acceptPairingClaim,
    onUploadChunk: handleUploadChunk,
    onDeviceRevoked: async (deviceId) => {
      const current = devices.get(deviceId);
      if (current && !current.revokedAt) {
        const revoked = await devices.revoke(deviceId);
        await eventLog.append("device.revoked", publicDevice(revoked));
        await relay.allowlistChanged().catch(() => {});
      }
    },
    onPeerOpen: async ({ connId, deviceId, relay: activeRelay }) => {
      const peer = { connId, deviceId, relay: activeRelay, session: null, eventSubscription: null, streamSubscriptions: new Map(), closed: false };
      const device = devices.get(deviceId);
      if (device && !device.revokedAt) {
        peer.session = new LinkSession({
          role: "host",
          localId: identity.hostId,
          peerId: device.id,
          staticPrivateKey: identity.hostPrivateKey,
          peerStaticPublicKey: decodeB64u(device.publicKey, { length: 32 }),
          allowForbiddenRequests: true,
          sendHandshake: (message) => activeRelay.sendHandshake(connId, message),
          sendFrame: (frame) => activeRelay.sendCiphertext(connId, frame),
          onMessage: async (message) => {
            if (message.type === "request") await rpc(peer, message);
          },
        });
      }
      return peer;
    },
    onPeerHandshake: async (peer, message) => {
      if (!peer.session) {
        const device = devices.get(peer.deviceId);
        const code = device?.revokedAt ? "revoked" : "unknown_device";
        await relay.sendHandshake(peer.connId, { type: "hs_error", code });
        await relay.closePeer(peer.connId, 4401, "pairing revoked");
        return;
      }
      try {
        await peer.session.handleHandshake(message);
        await devices.touch(peer.deviceId);
      } catch (error) {
        await relay.closePeer(peer.connId, 4400, error.message);
      }
    },
    onPeerFrame: async (peer, frame) => {
      try {
        if (!peer.session) throw new Error("encrypted frame arrived before the handshake");
        await peer.session.receive(frame);
      } catch (error) {
        await relay.closePeer(peer.connId, 4400, error.message);
      }
    },
    onPeerClose: (peer) => {
      if (peer.closed) return;
      peer.closed = true;
      peer.eventSubscription?.close();
      for (const subscription of peer.streamSubscriptions.values()) subscription.close();
      peer.streamSubscriptions.clear();
    },
  });
  context.relay = relay;

  async function applyRecords(collection, topic, incoming, { key = (record) => record.id, ignore = [] } = {}) {
    const previous = state[collection] ?? [];
    const diff = diffRecordSets(previous, incoming, { now, key, ignore });
    let current = previous;
    for (const changed of diff.changed) {
      const recordKey = key(changed);
      const previousRecord = current.find((record) => key(record) === recordKey);
      const index = current.findIndex((record) => key(record) === recordKey);
      const next = index < 0
        ? [...current, changed]
        : current.map((record, recordIndex) => recordIndex === index ? changed : record);
      if (topic) {
        await eventLog.append(topic, changed, { commit: () => { state[collection] = next; } });
      } else {
        state[collection] = next;
      }
      current = next;
      if (collection === "projects" && previousRecord &&
          (previousRecord.icon !== changed.icon || previousRecord.color !== changed.color)) {
        await eventLog.append("appearance.changed", projectAppearance(changed));
      }
      if (collection === "sessions" || collection === "missions") {
        await pushNotifier.recordChanged(collection, previousRecord, changed);
      }
    }
    const missing = diff.removed;
    if (!topic || !missing.length) state[collection] = diff.records;
    return { ...diff, records: state[collection] };
  }

  const syncApprovals = createApprovalSync({ approvals, state, eventLog, providerErrors });
  context.syncApprovals = syncApprovals;

  function readApp() {
    return monocode.read().then((result) => {
      delete providerErrors.monocode;
      return result;
    }).catch((error) => {
      if (error.code !== "app_not_running") {
        providerErrors.monocode = "session_unavailable";
        console.error("Harness session provider failed:", error.detail ?? error.message);
      } else {
        delete providerErrors.monocode;
      }
      return {
        projects: state.projects.filter((project) => project.id.startsWith("monocode_")),
        sessions: state.sessions.filter((session) => monocode.owns(session.id)).map((session) => ({ ...session, appAvailable: false })),
        messages: [],
        historyMessages: [],
      };
    });
  }

  function keepRevision(session) {
    const previous = state.sessions.find((entry) => entry.id === session.id);
    return previous ? { ...session, revision: Math.max(session.revision, previous.revision) } : session;
  }

  // Cheap and frequent: only the Harness app's projects, sessions, messages and approvals.
  async function refreshApp() {
    const result = await readApp();
    await serialized(() => applyApp(result));
  }

  async function applyApp(result) {
    const ownedBefore = state.sessions.filter((session) => monocode.owns(session.id));
    await applyRecords("projects", "project.changed", [
      ...state.projects.filter((project) => !project.id.startsWith("monocode_")),
      ...result.projects,
    ]);
    const current = result.sessions.map(keepRevision);
    const others = state.sessions.filter((session) => !ownedBefore.some((owned) => owned.id === session.id));
    await applyRecords("sessions", "session.changed", [...others, ...current, ...sessionTombstones(ownedBefore, current, now)]);
    await history.merge(result.historyMessages ?? []);
    await syncApprovals();
    for (const message of result.messages) await context.publish(null, "session.message", message);
  }

  async function refreshProviders() {
    let projectsRead = true;
    const orcaProjects = await (
      orcaEnabled ? projectProvider.read().catch((error) => {
        projectsRead = false;
        providerErrors.projects = "session_unavailable";
        console.error("Harness project provider failed:", error.message);
        return state.projects.filter((project) => !project.id.startsWith("monocode_"));
      }) : Promise.resolve(projectProvider.projects)
    );
    if (projectsRead) delete providerErrors.projects;
    // Workers, missions and automations are mapped onto projects, so publish this read's projects first. Reading them against the
    // previous refresh's projects left a worker on the Harness app's project (same folder) or without any project on the first read.
    await serialized(() => applyRecords("projects", "project.changed", [...orcaProjects, ...state.projects.filter((project) => project.id.startsWith("monocode_"))]));
    const [workerResult, missionResult, dataResult, usageResult] = await Promise.all([
      workersProvider ? workersProvider.read(state.projects).catch((error) => {
        providerErrors.workers = "session_unavailable";
        console.error("Harness worker provider failed:", error.message);
        return { workers: state.workers.filter((worker) => !worker.id.startsWith("mission:")), sessions: state.sessions };
      }) : Promise.resolve({ workers: state.workers, sessions: state.sessions.filter((session) => !monocode.owns(session.id)) }),
      missionProvider.read(state.projects).catch((error) => {
        providerErrors.mission = "session_unavailable";
        return { workers: state.workers.filter((worker) => worker.id.startsWith("mission:")), missions: state.missions };
      }),
      orcaEnabled ? dataProvider.read(state.projects).catch((error) => {
        providerErrors.orcaData = "session_unavailable";
        console.error("Harness automation provider failed:", error.message);
        return { automations: state.automations, runs: state.runs };
      }) : Promise.resolve({ automations: state.automations, runs: state.runs }),
      orcaEnabled ? usageProvider.read().catch((error) => {
        providerErrors.usage = "session_unavailable";
        console.error("Harness usage provider failed:", error.message);
        return state.usage.providers;
      }) : Promise.resolve(state.usage.providers),
    ]);
    if (!providerErrors.workers) delete providerErrors.workers;
    if (!providerErrors.mission) delete providerErrors.mission;
    if (!providerErrors.orcaData) delete providerErrors.orcaData;
    if (!providerErrors.usage) delete providerErrors.usage;

    await serialized(() => applyOrca({ workerResult, missionResult, dataResult, usageResult }));
  }

  async function refreshDurable() {
    const provider = context.durableWorkers;
    if (!provider || closing) return;
    const result = await provider.read(state.projects);
    await applyRecords("workers", "worker.changed", [...state.workers.filter(record => !provider.owns(record.id)), ...result.workers]);
    await applyRecords("sessions", "session.changed", [...state.sessions.filter(record => !provider.owns(record.id)), ...result.sessions]);
    await applyRecords("runs", "run.changed", [...state.runs.filter(record => !provider.owns(record.id)), ...result.runs]);
    const db = context.workerPlatform.runtime.store.db;
    for (const message of result.messages) {
      if (db.prepare("SELECT 1 FROM worker_link_messages WHERE id=?").get(message.id)) continue;
      await eventLog.append("session.message", message);
      db.prepare("INSERT OR IGNORE INTO worker_link_messages(id) VALUES(?)").run(message.id);
    }
  }

  // The app's own records come from refreshApp; this only merges what the Orca providers read.
  async function applyOrca({ workerResult, missionResult, dataResult, usageResult }) {
    const allWorkers = [...workerResult.workers, ...missionResult.workers];
    const retainedWorkers = [...allWorkers, ...terminalTombstones(state.workers, allWorkers, now)];
    await applyRecords("workers", "worker.changed", retainedWorkers);
    const currentSessions = [
      ...workerResult.sessions.filter((session) => !monocode.owns(session.id)),
      ...state.sessions.filter((session) => monocode.owns(session.id)),
    ].map(keepRevision);
    const retainedSessions = [...currentSessions, ...sessionTombstones(state.sessions, currentSessions, now)];
    await applyRecords("sessions", "session.changed", retainedSessions);
    await applyRecords("runs", "run.changed", [...dataResult.runs, ...state.runs.filter((run) => !dataResult.runs.some((next) => next.id === run.id))]);
    await syncApprovals();
    await applyRecords("automations", null, dataResult.automations);
    await applyRecords("missions", "mission.changed", missionResult.missions);
    const usageKey = (record) => `${record.provider}:${record.account ?? ""}`;
    const usageDiff = diffRecordSets(state.usage.providers, usageResult, { now, key: usageKey, ignore: ["observedAt"] });
    if (usageDiff.changed.length) {
      const providers = usageDiff.records;
      await eventLog.append("usage.changed", { providers }, { commit: () => { state.usage = { providers }; } });
    } else {
      state.usage = { providers: usageDiff.records };
    }
    state.assets = [...assets.assets.values()].map(publicAsset);
    await generations.sync();
  }

  // Only the state-merging steps queue; reads run independently so a slow Orca CLI never delays the app.
  function serialized(task) {
    const run = providerLock.then(() => closing ? undefined : task());
    providerLock = run.catch(() => {});
    return run;
  }

  const hasActiveDemand = () => {
    const activeDevice = devices.list({ includeRevoked: false }).some((device) =>
      Number.isFinite(device.lastSeenAt) && now() - device.lastSeenAt < ACTIVE_DEVICE_WINDOW_MS,
    );
    return activeDevice || (lastActivityAt > 0 && now() - lastActivityAt < ACTIVE_DEVICE_WINDOW_MS);
  };

  appRefresh = createAppRefresh({
    read: refreshApp,
    hasActiveDemand,
    isWorking: () => state.sessions.some((session) => session.status === "working" && monocode.owns(session.id)),
    now,
  });

  refreshController = createProviderRefresh({
    read: refreshProviders,
    hasActiveDemand,
    hasErrors: () => Object.keys(providerErrors).length > 0,
    now,
    intervalMs: pollIntervalMs,
  });

  const savedHosts = await new SavedHosts({ home }).open();
  context.clientApi = await createClientApi(savedHosts, home, presentation);
  const control = createControlServer(context, { port: hostPort, staticRoot: options.staticRoot });
  localAddress = await control.listen();
  context.workerPlatform?.start();
  await scheduler.start();
  void relay.start();
  controlEndpointWatcher = new ControlEndpointFile({
    path: options.controlEndpointFile ?? process.env.MONOCODE_CONTROL_ENDPOINT_FILE ?? (options.home ? join(home, "control-endpoint.json") : defaultControlEndpointPath()),
    onChange: async (credentials) => {
      monocode.setCredentials(credentials);
      if (context.refresh) await context.refresh();
    },
  });
  await controlEndpointWatcher.start();
  await Promise.all([refreshController.refresh({ force: true }), appRefresh.tick({ force: true })]);
  await serialized(refreshDurable);
  pollTimer = setInterval(() => { void refreshController.refresh().catch(() => {}); }, pollIntervalMs);
  pollTimer.unref?.();
  appTimer = setInterval(() => { void appRefresh.tick().catch(() => {}); }, APP_WORKING_REFRESH_MS / 4);
  appTimer.unref?.();

  return {
    context,
    control,
    workerDescriptor: context.workerPlatform ? {endpoint:`http://127.0.0.1:${localAddress.port}`, tokenFile:join(home,"control-token"), apiVersion:1} : null,
    relay,
    closed,
    async refresh() { return context.refresh(); },
    async close() {
      if (closing) return closed;
      closing = true;
      if (context.workerPlatform) context.workerPlatform.runtime.store.onChange = null;
      clearInterval(pollTimer);
      clearInterval(appTimer);
      controlEndpointWatcher?.close();
      generations.close();
      await relay.close();
      await control.close();
      await providerLock;
      await savedHosts.close();
      presentation.close();
      await scheduler.close();
      await context.workerPlatform?.close();
      await context.providerSetup?.close();
      await workerOwnerBrowser?.close();
      await workerBrowser?.close();
      workerCatalog?.close();
      await headlessOwner?.close();
      assets.close();
      eventLog.close();
      resolveClosed();
      return closed;
    },
  };
}
