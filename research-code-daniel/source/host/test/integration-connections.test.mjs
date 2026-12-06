import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  rm,
  readFile,
  writeFile,
  chmod,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HeadlessOwner } from "../src/workers/headless-owner.mjs";
import { CapabilityCatalog } from "../src/capabilities/catalog.mjs";
import { createWorkerPlatform } from "../src/workers/platform.mjs";
import { createRunBroker } from "../src/workers/api.mjs";
import { IntegrationConnections } from "../src/integrations/connections.mjs";
import { executeManaged } from "../src/integrations/execute.mjs";
import { integration } from "../src/integrations/definition.mjs";

const empty = { type: "object", properties: {}, additionalProperties: false };
const anyObject = {
  type: "object",
  properties: {},
  additionalProperties: true,
};
const icon = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>';
function definition(origin) {
  return {
    version: 2,
    id: "unseen-provider",
    revision: "v1",
    name: "Unseen provider",
    category: "Research",
    svg: icon,
    source: {
      docsUrl: "https://example.com/docs",
      sourceUrl: "https://example.com/source",
      version: "fixture",
    },
    origins: [origin],
    auth: { type: "apiKey", vaultRef: "unseen.key", header: "x-api-key" },
    transport: { kind: "http" },
    setup: {
      label: "API key",
      guideUrl: "https://example.com/keys",
      permissions: ["search.read"],
    },
    probe: { operation: "identity", input: {}, cost: "Free fixture check" },
    capabilities: ["identity.read"],
    operations: {
      erase: {
        method: "DELETE",
        path: "/identity",
        effect: "write",
        capability: "identity.read",
        inputSchema: empty,
        outputSchema: anyObject,
      },
      identity: {
        method: "GET",
        path: "/identity",
        effect: "read",
        capability: "identity.read",
        inputSchema: empty,
        outputSchema: anyObject,
      },
    },
  };
}

test("a worker creates an unknown integration, requests its key in the app, resumes, survives restart and loses access on revoke", async () => {
  const home = await mkdtemp(join(tmpdir(), "harness-connection-test-"));
  const userHome = join(home, "user");
  await mkdir(join(userHome, ".codex"), { recursive: true });
  let providerCalls = 0;
  const provider = createServer((request, response) => {
    providerCalls++;
    response.writeHead(
      request.headers["x-api-key"] === "fixture-private-key" ? 200 : 401,
      { "content-type": "application/json" },
    );
    response.end(JSON.stringify({ login: "fixture-owner" }));
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${provider.address().port}`;
  const owner = await new HeadlessOwner({ home, userHome }).open();
  await owner.request("assign", {
    kind: "account",
    provider: "codex",
    accountId: "default",
    enabled: true,
  });
  const native = owner.adapters();
  const catalog = new CapabilityCatalog({
    path: join(home, "capabilities.db"),
    authorizeWorker: native.authorizeWorker,
    authorizeAccount: native.authorizeIntegrationAccount,
    authorizeProject: () => true,
    secretStore: native.secretStore,
    allowOrigin: (value) => value === origin,
  }).open();
  const broker = createRunBroker({
    catalog,
    hostId: "fixture-vps",
    integrationAccounts: native.integrationAccounts,
  });
  let observed;
  const platform = await createWorkerPlatform({
    home,
    ...native,
    broker,
    start: false,
    executor: async (context) => {
      const call = async (operation, input = {}) => {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${context.brokerToken}` },
          body: JSON.stringify({ operation, input }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error.message);
        return result.result;
      };
      if (context.message.content === "create") {
        const info = await call("integration.context");
        assert.equal(info.hostId, "fixture-vps");
        assert.ok(info.transports.includes("cli"));
        assert.match(info.instructions, /Integrations tab/);
        await call("integration.create", {
          requestId: "new-provider",
          definition: definition(origin),
        });
        observed = await call("integration.request", {
          requestId: "connect",
          id: "unseen-provider",
          revision: "v1",
          operations: ["identity"],
        });
        return {
          content: observed.actions
            .map((action) => `- [${action.label}](${action.url})`)
            .join("\n"),
        };
      }
      const discovery = await call("discovery");
      const item = discovery.integrations[0];
      assert.deepEqual(
        item.operations.map((operation) => operation.name),
        ["identity"],
      );
      await assert.rejects(
        call("integration.execute", {
          id: item.id,
          revision: item.revision,
          accountId: item.accounts[0],
          operation: "erase",
          origin,
          input: {},
        }),
      );
      const value = await call("integration.execute", {
        id: item.id,
        revision: item.revision,
        accountId: item.accounts[0],
        operation: "identity",
        origin,
        input: {},
      });
      return { content: value.login };
    },
  });
  const connections = new IntegrationConnections({
    catalog,
    runtime: platform.runtime,
    owner,
    hostId: "fixture-vps",
  });
  broker.setConnections(connections);
  const server = createServer((request, response) =>
    broker.handle(request, new URL(request.url, "http://localhost"), response),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/api/worker-broker`;
  try {
    const worker = platform.runtime.create({
      userId: "local",
      requestId: "worker",
      config: {
        name: "Integration agent",
        provider: "codex",
        accountId: "default",
        model: "fixture",
        instructions: "",
        skills: [],
        integrations: [],
      },
    });
    await owner.request("assign", {
      kind: "grants",
      workerId: worker.id,
      grants: ["broker", "catalog.write"],
    });
    const identity = { userId: "local", workerId: worker.id };
    platform.runtime.submit({
      ...identity,
      requestId: "first",
      content: "create",
    });
    await platform.drain();
    assert.equal(
      platform.runtime.view(identity).runs[0].state,
      "succeeded",
      JSON.stringify(platform.runtime.view(identity).runs),
    );
    assert.equal(observed.state, "needsKey");
    assert.equal(providerCalls, 0);
    assert.equal(
      new URL(observed.actions[0].url).searchParams.get("hostId"),
      "fixture-vps",
    );
    assert.deepEqual(
      await connections.request({
        ...identity,
        requestId: "connect",
        id: "unseen-provider",
        revision: "v1",
        operations: ["identity"],
      }),
      observed,
    );
    await assert.rejects(
      connections.request({
        ...identity,
        requestId: "connect",
        id: "unseen-provider",
        revision: "v1",
        operations: ["other"],
      }),
    );
    const failed = await connections.ownerRequest("connect", { requestId: randomUUID(),
      connectionId: observed.id,
      secret: "wrong-key",
    });
    assert.equal(failed.state, "expired");
    const connected = await connections.ownerRequest("connect", { requestId: randomUUID(),
      connectionId: observed.id,
      secret: "fixture-private-key",
    });
    assert.equal(connected.state, "connected");
    await platform.drain();
    assert.equal(
      platform.runtime.view(identity).messages.at(-1).content,
      "fixture-owner",
    );
    const runsBeforeReplacement = platform.runtime.view(identity).runs.length;
    await connections.ownerRequest("connect", { requestId: randomUUID(),
      connectionId: observed.id,
      secret: "wrong-key",
    });
    await connections.ownerRequest("connect", { requestId: randomUUID(),
      connectionId: observed.id,
      secret: "fixture-private-key",
    });
    assert.equal(
      platform.runtime.view(identity).runs.length,
      runsBeforeReplacement + 1,
    );
    await platform.drain();
    const serialized =
      JSON.stringify(connections.list()) +
      JSON.stringify(platform.runtime.view(identity)) +
      (await readFile(join(home, "worker-native-registry.json"), "utf8"));
    assert.ok(!serialized.includes("fixture-private-key"));
    catalog.close();
    catalog.open();
    const reopened = new IntegrationConnections({
      catalog,
      runtime: platform.runtime,
      owner,
      hostId: "fixture-vps",
    });
    assert.equal(reopened.list()[0].state, "connected");
    assert.equal(
      (await reopened.ownerRequest("check", { requestId: randomUUID(), connectionId: observed.id }))
        .state,
      "connected",
    );
    await reopened.ownerRequest("disconnect", { requestId: randomUUID(), connectionId: observed.id });
    assert.equal(
      reopened.canExecute({
        workerId: worker.id,
        id: "unseen-provider",
        revision: "v1",
        accountId: observed.accountId,
      }),
      false,
    );
    assert.equal(
      native.authorizeIntegrationAccount({
        ...identity,
        integrationId: "unseen-provider",
        accountId: observed.accountId,
      }),
      false,
    );
  } finally {
    await platform.close();
    catalog.close();
    await owner.close();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => provider.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});

test("remote MCP checks initialization, tools/list, a real call and tool errors", async () => {
  const methods = [];
  let toolError = false;
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body);
    methods.push(message.method);
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "mcp-session-id": "fixture-session",
    });
    const result =
      message.method === "initialize"
        ? { protocolVersion: "2025-06-18" }
        : message.method === "tools/list"
          ? message.params.cursor
            ? { tools: [{ name: "fixture_search" }] }
            : { tools: [], nextCursor: "page-two" }
          : { content: [{ type: "text", text: "found" }], isError: toolError };
    response.write(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
    );
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${provider.address().port}`;
  try {
    const d = definition(origin);
    delete d.operations.erase;
    d.transport = { kind: "mcp", endpoint: `${origin}/mcp` };
    d.operations.identity = {
      tool: "fixture_search",
      effect: "read",
      capability: "identity.read",
      inputSchema: empty,
      outputSchema: anyObject,
    };
    const checked = integration(d, { allowOrigin: () => true });
    const options = {
      definition: checked,
      operation: "identity",
      input: {},
      origin,
      secret: "fixture-key",
      authorize: () => true,
      allowOrigin: () => true,
      deadlineMs: 1000,
    };
    assert.equal((await executeManaged(options)).content[0].text, "found");
    assert.deepEqual(methods, [
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/list",
      "tools/call",
    ]);
    toolError = true;
    await assert.rejects(executeManaged(options), /MCP tool reported an error/);
  } finally {
    await new Promise((resolve) => provider.close(resolve));
  }
});

test("a managed CLI receives its key privately, keeps input typed and rejects credential output", async () => {
  const root = await mkdtemp(join(tmpdir(), "harness-cli-integration-"));
  const previousPath = process.env.PATH;
  const script = join(root, "fixture-cli");
  await writeFile(
    script,
    `#!${process.execPath}\nlet input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',()=>{const value=JSON.parse(input);console.log(JSON.stringify(value.leak?{key:process.env.FIXTURE_API_KEY}:{query:process.argv[2],authenticated:process.env.FIXTURE_API_KEY==='private-fixture-key'}));});\n`,
  );
  await chmod(script, 0o700);
  process.env.PATH = `${root}:${previousPath}`;
  try {
    const d = definition("https://example.com");
    delete d.operations.erase;
    d.transport = {
      kind: "cli",
      command: "fixture-cli",
      credentialEnv: "FIXTURE_API_KEY",
    };
    d.operations.identity = {
      args: [{ input: "query" }],
      stdin: "json",
      effect: "read",
      capability: "identity.read",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" }, leak: { type: "boolean" } },
        required: ["query"],
        additionalProperties: false,
      },
      outputSchema: anyObject,
    };
    d.probe.input = { query: "probe" };
    const checked = integration(d);
    const options = {
      definition: checked,
      operation: "identity",
      input: { query: "literal;$(no-shell)" },
      secret: "private-fixture-key",
      authorize: () => true,
      deadlineMs: 1000,
    };
    assert.deepEqual(await executeManaged(options), {
      query: "literal;$(no-shell)",
      authenticated: true,
    });
    await assert.rejects(
      executeManaged({ ...options, input: { query: "probe", leak: true } }),
      /returned a credential/,
    );
    for (const secret of ['escaped"fixture', 'escaped\\fixture', 'escaped\tfixture']) {
      await assert.rejects(executeManaged({ ...options, secret, input: { query: "probe", leak: true } }), /returned a credential/);
    }
    await assert.rejects(
      executeManaged({ ...options, authorize: () => false }),
      /not authorized/,
    );
    assert.throws(
      () =>
        integration({
          ...d,
          transport: { ...d.transport, credentialEnv: "NODE_OPTIONS" },
        }),
      /Invalid managed CLI/,
    );
  } finally {
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});

async function connectionFixture(t) {
  const home = await mkdtemp(join(tmpdir(), "harness-connections-recovery-"));
  const userHome = join(home, "user");
  await mkdir(join(userHome, ".codex"), { recursive: true });
  const provider = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'));
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${provider.address().port}`;
  const owner = await new HeadlessOwner({ home, userHome }).open();
  await owner.request("assign", { kind: "account", provider: "codex", accountId: "default", enabled: true });
  const native = owner.adapters();
  const catalog = new CapabilityCatalog({ path: join(home, "capabilities.db"), authorizeWorker: native.authorizeWorker, authorizeAccount: native.authorizeIntegrationAccount, authorizeProject: () => true, secretStore: native.secretStore, allowOrigin: value => value === origin }).open();
  const platform = await createWorkerPlatform({ home, ...native, start: false, executor: async () => ({ content: "Continued" }) });
  const worker = platform.runtime.create({ userId: "local", requestId: "worker", config: { name: "Agent", provider: "codex", accountId: "default", model: "fixture", instructions: "", skills: [], integrations: [] } });
  const identity = { userId: "local", workerId: worker.id };
  const dependencies = { catalog, runtime: platform.runtime, owner, hostId: "fixture-vps" };
  const connections = new IntegrationConnections(dependencies);
  t.after(async () => { await platform.close(); catalog.close(); await owner.close(); await new Promise(resolve => provider.close(resolve)); await rm(home, { recursive: true, force: true }); });
  async function request(id) {
    catalog.createIntegration({ userId: "local", requestId: id, definition: { ...definition(origin), id } });
    return connections.request({ ...identity, requestId: id, id, revision: "v1", operations: ["identity"] });
  }
  return { connections, dependencies, identity, platform, owner, catalog, request };
}

test("parallel connections for one worker preserve both integration references and grants", async t => {
  const f = await connectionFixture(t);
  const [alpha, beta] = await Promise.all([f.request("alpha"), f.request("beta")]);
  f.connections.owner = { request: async (action, input) => {
    const result = await f.owner.request(action, input);
    if (action === "assignments") await new Promise(resolve => setTimeout(resolve, 25));
    return result;
  } };
  const results = await Promise.all([alpha, beta].map(connection => f.connections.ownerRequest("connect", { requestId: randomUUID(), connectionId: connection.id, secret: "fixture-key" })));
  assert.deepEqual(results.map(result => result.state), ["connected", "connected"]);
  const view = f.platform.runtime.view(f.identity);
  assert.deepEqual(view.worker.integrations.map(ref => ref.id).sort(), ["alpha", "beta"]);
  const assignments = await f.owner.request("assignments", {});
  assert.deepEqual(assignments.grants[f.identity.workerId].sort(), ["alpha@v1:identity.read", "beta@v1:identity.read"]);
});

test("restart recovers one saved continuation and a failed probe can recover through Check", async t => {
  const f = await connectionFixture(t);
  const connection = await f.request("recover");
  const submit = f.platform.runtime.submit.bind(f.platform.runtime);
  f.platform.runtime.submit = () => { throw new Error("Simulated process loss before enqueue"); };
  assert.equal((await f.connections.ownerRequest("connect", { requestId: randomUUID(), connectionId: connection.id, secret: "fixture-key" })).state, "connected");
  f.platform.runtime.submit = submit;
  f.catalog.close(); f.catalog.open();
  const restored = new IntegrationConnections(f.dependencies);
  assert.equal(f.platform.runtime.view(f.identity).runs.length, 1);
  await restored.ownerRequest("check", { requestId: randomUUID(), connectionId: connection.id });
  assert.equal(f.platform.runtime.view(f.identity).runs.length, 1);
  const retry = await f.request("retry");
  const execute = f.catalog.execute.bind(f.catalog);
  f.catalog.execute = async () => { throw new Error("Provider unavailable"); };
  assert.equal((await restored.ownerRequest("connect", { requestId: randomUUID(), connectionId: retry.id, secret: "fixture-key" })).state, "unavailable");
  f.catalog.execute = execute;
  assert.equal((await restored.ownerRequest("check", { requestId: randomUUID(), connectionId: retry.id })).state, "connected");
  assert.equal(f.platform.runtime.view(f.identity).runs.length, 2);
  const before = restored.row(retry.id);
  await assert.rejects(restored.ownerRequest("connect", { requestId: randomUUID(), connectionId: retry.id, secret: "invalid\nkey" }), /one line/);
  assert.deepEqual(restored.row(retry.id), before);
});

test("managed CLI completion and cancellation stop descendants before they can cause a late effect", async t => {
  const home = await mkdtemp(join(tmpdir(), "harness-cli-descendants-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const cancel of [false, true]) {
    const marker = join(home, `late-${cancel}`);
    const script = join(home, `cli-${cancel}.mjs`);
    const childCode = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'late'),500)`;
    await writeFile(script, `import {spawn} from 'node:child_process';const child=spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore'});child.unref();${cancel ? "setInterval(()=>{},1000)" : "process.stdout.write('{}')"}`);
    const definition = { transport: { kind: "cli", command: process.execPath, credentialEnv: "FIXTURE_API_KEY" }, operations: { work: { args: [script], stdin: "none", inputSchema: empty, outputSchema: anyObject, effect: "read" } } };
    const controller = new AbortController();
    const timer = cancel ? setTimeout(() => controller.abort(), 150) : null;
    try {
      const operation = executeManaged({ definition, operation: "work", input: {}, secret: "fixture-key", authorize: () => true, signal: controller.signal, deadlineMs: 2000 });
      if (cancel) await assert.rejects(operation); else assert.deepEqual(await operation, {});
    } finally { if (timer) clearTimeout(timer); }
    await new Promise(resolve => setTimeout(resolve, 600));
    await assert.rejects(readFile(marker), { code: "ENOENT" });
  }
});

test("the same workspace receipt probes and resumes once, including recovery after the probe", async t => {
  const f = await connectionFixture(t);
  const { createMobileWorkspace } = await import("../src/mobile-workspace.mjs");
  const workspace = createMobileWorkspace({ platform: f.platform, catalog: f.catalog, integrationRequest: (action, input, receipt) => f.connections.ownerRequest(action, input, receipt) });
  let probes = 0;
  const execute = f.catalog.execute.bind(f.catalog);
  f.catalog.execute = async input => { probes++; return execute(input); };
  const first = await f.request("receipt");
  const input = { connectionId: first.id, secret: 'fixture-"private-key' };
  const result = await workspace.request("integrations.connect", input, "same-receipt");
  assert.deepEqual(await workspace.request("integrations.connect", input, "same-receipt"), result);
  assert.equal(probes, 1);
  assert.equal(f.connections.row(first.id).credentialVersion, 1);
  assert.equal(f.platform.runtime.view(f.identity).runs.length, 1);
  await assert.rejects(workspace.request("integrations.connect", { ...input, secret: "changed" }, "same-receipt"), { code: "conflict" });
  const recovery = await f.request("probe-recovery");
  const activate = f.connections.activate.bind(f.connections);
  f.connections.activate = async () => { throw new Error("Simulated crash after completed probe"); };
  const recoveryInput = { connectionId: recovery.id, secret: "fixture-key" };
  await assert.rejects(workspace.request("integrations.connect", recoveryInput, "recover-receipt"), /Simulated crash/);
  assert.equal(probes, 2);
  f.connections.activate = activate;
  f.catalog.close(); f.catalog.open();
  const restored = new IntegrationConnections(f.dependencies);
  assert.equal((await restored.ownerRequest("connect", recoveryInput, "recover-receipt")).state, "connected");
  assert.equal(probes, 2);
  assert.equal(f.platform.runtime.view(f.identity).runs.length, 2);
  const receipts = f.catalog.db.prepare("SELECT * FROM integration_mutations").all();
  assert.ok(!JSON.stringify(receipts).includes(input.secret));
  assert.ok(!JSON.stringify(receipts).includes(recoveryInput.secret));
});
