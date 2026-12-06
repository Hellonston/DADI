# 02 · Architecture

This page maps the parts of Harness that take part in an agent-built integration. It shows where each piece of state lives, which host owns a connection, and how one request travels from an agent to a provider and back.

Read this page first if you are new to the code. The other pages go deeper:

- [03 · Integration definition](03-integration-definition.md): the exact format an agent submits.
- [04 · Connection lifecycle](04-connection-lifecycle.md): the state machine, receipts and crash recovery.
- [05 · Agent context and the integration skill](05-agent-context-and-skill.md): what a worker is told and which broker commands it can call.
- [06 · Clients and protocol](06-clients-desktop-ios-protocol.md): desktop, iOS and the `harness://` links.

> All file links point at the snapshot in [`../source`](../source). It was taken at merge commit `487cf18`, so it shows the merged state.

## Contents

1. [The short version](#1-the-short-version)
2. [Components](#2-components)
3. [Where state lives](#3-where-state-lives)
4. [Which host owns a connection, and why](#4-which-host-owns-a-connection-and-why)
5. [End-to-end request flow](#5-end-to-end-request-flow)
6. [Security boundaries in the request path](#6-security-boundaries-in-the-request-path)
7. [Open points](#7-open-points)

---

## 1. The short version

- Every machine runs a **host daemon** (Node, `host/`). An agent ("worker") always runs on one host. Its integrations belong to that host.
- An agent writes an **integration definition** (JSON) and registers it through the **run broker**, a local HTTP endpoint that only the running agent can call. Harness core holds no provider-specific code.
- The agent then **requests a connection**. Harness creates a connection row in the `needsKey` state and returns `harness://` links for the user.
- The user enters the key in the **Integrations** tab of the desktop or iOS app. The client sends it to the owning host. The host stores the key in its own vault, runs a read-only **probe**, grants the worker access and **resumes** the agent.
- The agent then calls `integration.execute`. The host checks the worker, the credential slot and the grant on every call, loads the key from the vault and runs the operation over **HTTP**, **remote MCP** or a **CLI**.

```mermaid
flowchart LR
  subgraph Clients["User devices"]
    D["Desktop app<br/>Tauri: React + Rust"]
    I["iOS app<br/>SwiftUI"]
  end
  subgraph Host["Owning host daemon (Node)"]
    RPC["Link RPC<br/>rpc.mjs"]
    HC["Host commands<br/>host-commands.mjs"]
    MW["Mobile workspace<br/>mobile-workspace.mjs"]
    IC["IntegrationConnections<br/>connections.mjs"]
    CAT["CapabilityCatalog<br/>catalog.mjs"]
    EX["executeManaged<br/>execute.mjs + transport.mjs"]
    BR["Run broker<br/>workers/api.mjs"]
    RT["Worker runtime<br/>runtime.mjs + provider-executor.mjs"]
    OWN["Owner<br/>headless vault or native app"]
  end
  AG["Agent process<br/>Codex / Claude / OMP"]
  P["Provider<br/>HTTP API, MCP server or CLI"]

  D -- "local HTTP, or Link host.command" --> HC
  I -- "Link workspace.mutate" --> RPC --> MW
  HC --> IC
  MW --> IC
  RT -- "spawns with run token" --> AG
  AG -- "harness-host broker ..." --> BR
  BR --> CAT
  BR --> IC
  IC --> CAT
  IC -- "storeSecret / assign" --> OWN
  CAT -- "secretStore.get" --> OWN
  CAT --> EX --> P
  IC -- "submit continuation" --> RT
```

---

## 2. Components

### 2.1 Host daemon

[`daemon.mjs`](../source/host/src/daemon.mjs) builds one host in `createHost`. For integrations it wires these objects together (around lines 330 to 442):

| Object | Created from | Role |
| --- | --- | --- |
| `headlessOwner` | `HeadlessOwner` | Only in `ownerMode === "headless"` (`HARNESS_OWNER_MODE`). The host owns its own vault and registry. |
| `native` adapters | `headlessOwner.adapters()` or `createNativeWorkerAdapters()` | Authorization callbacks and the secret store (`authorizeWorker`, `authorizeIntegrationAccount`, `secretStore`, `integrationAccounts`, `resolveGrants`). |
| `workerCatalog` | `CapabilityCatalog` on `capabilities.db` | Definitions, receipts, execution. |
| `broker` | `createRunBroker({ hostId, catalog, integrationAccounts })` | Agent-facing operations. |
| `context.workerPlatform` | `createWorkerPlatform` | Worker store and runtime. |
| `context.integrationConnections` | `IntegrationConnections` | Connection rows, probe, grants, resume. `broker.setConnections(...)` links it to the broker. |
| `context.integrationApi` | `createOwnerApi(..., "/api/integrations/")` | Local HTTP route for `list`, `connect`, `check`, `disconnect`. |
| `context.mobileWorkspace` | `createMobileWorkspace({ integrationRequest, ... })` | iOS path. `integrationRequest` calls the same `ownerRequest`. |
| `context.hostCommands` | `createHostCommands` | The `host.read` and `host.command` RPC targets. |

Two owner modes exist. Both expose the same `request(action, input)` shape to `IntegrationConnections`:

- **Headless** ([`headless-owner.mjs`](../source/host/src/workers/headless-owner.mjs)): the host keeps secrets in a local SQLite vault and the registry in a JSON file. This mode is for a host without the desktop app. The VPS host is expected to run this way. The code does not say so; this is an assumption.
- **Native** (default): the host calls the desktop app's native binary through `ownerRequest` in `workers/owner-cli.mjs` (not in the snapshot). Secrets go to the desktop app's secret store. In the full repo, `connectors/secrets.rs` uses a Keychain-backed store by default. This is the MacBook host's mode.

The local HTTP server dispatches in a fixed order in [`control.mjs`](../source/host/src/control.mjs) (lines 99 to 104): `clientApi`, `integrationApi`, `ownerApi`, `workerBroker`, `workerApi`, `schedulerApi`. The order matters. The client API runs first, so it can forward a request to a remote host before the local integration API sees it.

### 2.2 Integrations module (`host/src/integrations/`)

| File | Main exports | Role |
| --- | --- | --- |
| [`definition.mjs`](../source/host/src/integrations/definition.mjs) | `integration(definition, options)`, `integrationDefinitionSchema` | Validates a version 2 definition. A definition without `version` falls back to the older HTTP-only `httpIntegration`. See [03](03-integration-definition.md). |
| [`connections.mjs`](../source/host/src/integrations/connections.mjs) | `class IntegrationConnections` | `request`, `canExecute`, `execute`, `ownerRequest`, `apply`, `activate`, `resume`, `view`, `list`. |
| [`mutations.mjs`](../source/host/src/integrations/mutations.mjs) | `class IntegrationMutations` | Durable receipts for `connect`, `check` and `disconnect`. Phases are `started`, `probed` and `complete`. |
| [`execute.mjs`](../source/host/src/integrations/execute.mjs) | `executeManaged` | Runs one operation through the `http`, `cli` or `mcp` transport. Maps failures to a `reason`. Rejects output that contains the credential. |
| [`context.mjs`](../source/host/src/integrations/context.mjs) | `agentIntegrationInstructions`, `integrationContext` | The `<harness_environment>` prompt block and the `integration.context` broker result. |

### 2.3 Capabilities (`host/src/capabilities/`)

| File | Role |
| --- | --- |
| [`catalog.mjs`](../source/host/src/capabilities/catalog.mjs) | `CapabilityCatalog`. Owns `capabilities.db`. `createIntegration` validates and stores a definition under a receipt. `listIntegrations` merges native catalog rows with executable ones. `getIntegration` resolves one executable `id` + `revision`. `execute` authorizes, loads the secret and dispatches. Version 2 goes to `executeManaged`; legacy goes to `executeHttp`. |
| [`validation.mjs`](../source/host/src/capabilities/validation.mjs) | `schema` (the supported JSON Schema subset), `validateValue`, `httpIntegration` (shared field rules), `safeSvg`. |
| [`transport.mjs`](../source/host/src/capabilities/transport.mjs) | `requestIntegration` makes one bounded HTTP(S) call. It pins DNS to public addresses, enforces a deadline, a 256 KiB request limit and a 1 MiB response limit, and re-checks `authorize()` right before sending. `executeHttp` builds the request for one HTTP operation. |

The catalog takes its authorization as constructor adapters (`authorizeWorker`, `authorizeAccount`, `authorizeProject`, `secretStore`). A comment at the top says why: "Adapters must check live ownership and grants, not cached worker state." The native adapter reads `worker-native-registry.json` again on every decision, so a revoked grant takes effect during a running task.

### 2.4 Worker runtime and run broker (`host/src/workers/`)

| File | Role for integrations |
| --- | --- |
| [`platform.mjs`](../source/host/src/workers/platform.mjs) | `createWorkerPlatform` wraps the executor. Each run gets a random 32-byte token. It calls `broker.register(token, context)` and calls `broker.revoke(token)` when the run ends or aborts. |
| [`runtime.mjs`](../source/host/src/workers/runtime.mjs) | `WorkerRuntime.runNext` claims a run. It computes `grants` through `resolveGrants` and builds `checkGrant`. `checkGrant` re-reads the worker on each call. It fails if the run was aborted, the worker was paused, or the provider or model changed. `configure` and `submit` are used by `IntegrationConnections`. |
| [`provider-executor.mjs`](../source/host/src/workers/provider-executor.mjs) | Builds the worker prompt. It always adds the `agentIntegrationInstructions` block. It includes the skill text and sets `HARNESS_RUN_TOKEN` and `HARNESS_BROKER_URL` only when a run token and broker URL exist and `checkGrant("broker")` passes. |
| [`api.mjs`](../source/host/src/workers/api.mjs) | `createRunBroker` serves `POST /api/worker-broker`. It also holds the advertised `definitionSchema` that `discovery` returns. `createWorkerApi` serves owner routes under `/api/capabilities/*`. |
| [`native-adapter.mjs`](../source/host/src/workers/native-adapter.mjs) | `resolveGrants`, `authorizeIntegrationAccount`, `integrationAccounts`, and the native `secretStore` (through the `worker-secret` native command). |
| [`headless-owner.mjs`](../source/host/src/workers/headless-owner.mjs) | Owner actions `assignments`, `assign` (kinds `account`, `workspace`, `project`, `grants`, `secret`) and `storeSecret`. |
| [`owner-api.mjs`](../source/host/src/workers/owner-api.mjs) | `createOwnerApi(owner, home, prefix)`. A token-checked POST router. It is used for `/api/owner/` and for `/api/integrations/`. |

The agent reaches the broker through the `harness-host broker <operation> [json]` command ([`harness-host.mjs`](../source/host/bin/harness-host.mjs), around line 233). It POSTs `{ operation, input }` to `HARNESS_BROKER_URL` with `Authorization: Bearer $HARNESS_RUN_TOKEN`.

Broker operations relevant here (the `discovery` object in `createRunBroker`):

| Operation | Input | Grant checked | Handler |
| --- | --- | --- | --- |
| `discovery` | `{}` | `broker` | Lists commands, plus the integrations this run may execute. Each entry has its `accounts` and operation schemas. |
| `integration.context` | `{}` | `broker` | `integrationContext(...)` |
| `integration.create` | `requestId`, `definition` | `catalog.write` | `catalog.createIntegration`. The request ID is namespaced as `worker:<workerId>:<requestId>`. |
| `integration.request` | `requestId`, `id`, `revision`, `operations` | `catalog.write` | `connections.request` |
| `integration.status` | `{}` | `broker` | `connections.list(identity)` |
| `integration.execute` | `accountId`, `id`, `revision`, `operation`, `input`, `origin` | `id@revision:capability` | `connections.execute` (version 2) or `catalog.execute` (legacy) |

### 2.5 Wire protocol and host RPC (`protocol/`, `host/src/rpc.mjs`)

Clients reach a host over the Link connection. The host side is `dispatch` in [`rpc.mjs`](../source/host/src/rpc.mjs). Integrations use two pairs of methods:

| RPC method | Who uses it | Requirement | Integration actions |
| --- | --- | --- | --- |
| `host.read` / `host.command` | Desktop app talking to a remote host | Device with `access === "owner"` and project scope `all`. Advertised as `host.commands.v1`. | Domain `integrations`: `list`, `connect`, `check`, `disconnect`. Domain `capabilities`: `createIntegration`, `listIntegrations`. Domain `owner`: `assign`, `storeSecret`. Defined in [`protocol/src/host-commands.mjs`](../source/protocol/src/host-commands.mjs). |
| `workspace.read` / `workspace.mutate` | iOS app | A workspace device (`personal.inbox.v1`) | `integrations.list`, `integrations.connect`, `integrations.check`, `integrations.disconnect` (built from the same `HOST_COMMANDS`), plus `catalog.integrations` and the older `credentials.store`. Defined in [`protocol/src/workspace.mjs`](../source/protocol/src/workspace.mjs). |

Both paths end in the same call: `IntegrationConnections.ownerRequest(action, input, requestId)`. For `host.command`, if the input has no `requestId`, the host uses `link:<deviceId>:<idem>` as the key ([`host-commands.mjs`](../source/host/src/host-commands.mjs)). For `workspace.mutate`, the Link `idem` becomes the request ID.

### 2.6 Desktop app

- React: [`managed.ts`](../source/desktop/src/features/connections/managed.ts) calls the Tauri command `worker_host_request` with action `integrations.<action>` and `expectedHostId`. Each mutation gets a fresh `requestId` (`crypto.randomUUID()`). If any row's `hostId` differs from the expected host, the response is rejected with "Invalid integration connection response". [`ManagedConnections.tsx`](../source/desktop/src/features/connections/ManagedConnections.tsx) renders the key field and the Check and Disconnect buttons.
- Rust: [`request.rs`](../source/desktop/src-tauri/src/worker_host/request.rs) maps `integrations.*` to `POST /api/integrations/<action>` on the local daemon. It sends the control token and an `x-harness-host-id` header.
- On the local daemon, [`client/api.mjs`](../source/host/src/client/api.mjs) checks that header. If it is `local`, the request falls through to `integrationApi`. If it names the selected remote host, `hosts.execute(...)` forwards it as a Link `host.command`. If the selected host changed, the request fails with `conflict` ("The selected host changed. Refresh before continuing.").
- Links: [`navigation.ts`](../source/desktop/src/features/connections/navigation.ts) catches clicks on `harness:` anchors and switches to the right host before it opens the view.

### 2.7 iOS app

- [`ManagedIntegrationSections.swift`](../source/ios/Features/PersonalWorkspace/ManagedIntegrationSections.swift) sends `workspace.mutate("integrations.<action>", ...)`. [`WorkspaceIntegrationsView.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceIntegrationsView.swift) reads `integrations.list`.
- [`IntegrationNavigation.swift`](../source/ios/Core/Model/IntegrationNavigation.swift) parses `harness://integration` and `harness://agent` links. `HarnessStore.handleDeepLink` in [`HarnessStore.swift`](../source/ios/App/HarnessStore.swift) selects the link's host first, then navigates. Before this PR, the only link it handled was `harness://pair`.

---

## 3. Where state lives

All files are under the host's home directory, `$HARNESS_HOME`. It defaults to `.harness` in the user's home directory and is created with mode `0700`.

| State | Location | Written by | Notes |
| --- | --- | --- | --- |
| Integration definitions | `capabilities.db`, table `capabilities` (`kind = 'integration'`), key `(user_id, kind, id, revision)` | `CapabilityCatalog.put` | Immutable. The same `id` + `revision` with different content fails with `Revision already exists`. |
| Create receipts | `capabilities.db`, table `capability_receipts` | `CapabilityCatalog.receipt` | Replays the stored result for the same `requestId` and payload. A different payload fails with `Request id collision`. |
| Connection rows | `capabilities.db`, table `integration_connections` (`id`, `user_id`, `worker_id`, `request_id`, `data` JSON). `UNIQUE(user_id, worker_id, request_id)`. | `IntegrationConnections` | `data` holds `integrationId`, `revision`, `accountId` (`connection-<uuid>`), `operations`, `state`, `checkedAt`, `createdAt`, `credentialVersion`, `resumePending`. |
| Connection mutation receipts | `capabilities.db`, table `integration_mutations` (`request_id`, `digest`, `phase`, `result`) | `IntegrationMutations.run` | `digest` is a SHA-256 of `[action, connectionId, secret]`. The secret is never stored here. |
| Worker config, including `integrations` references | `workers.db`, table `workers` | `WorkerRuntime.configure` | `activate` adds `{ id, revision }` for the connected integration. |
| Grants and secret-slot assignments | `worker-native-registry.json`: `grants[workerId]` (strings), `secrets["<workerId>:<integrationId>:<accountId>:<vaultRef>"]` | Owner `assign` | Read again on every authorization decision. |
| Secret values (headless) | `owner/secrets.db`, table `secrets(ref, account, value)`, file mode `0600` | `HeadlessOwner` `storeSecret` | Keyed by `vaultRef` + `accountId`. The value is read back after it is written. |
| Secret values (native) | Desktop app secret store (Keychain-backed by default) | Native `worker-owner` `storeSecret` | Read through the native `worker-secret` command. |
| Run token | In memory (broker `sessions` map) and the agent's `HARNESS_RUN_TOKEN` | `createWorkerPlatform` | Revoked when the run ends. |

What clients hold: no secrets and no definitions. They receive connection views from `IntegrationConnections.view(row)`. A view is the stored row plus `hostId`, `name`, `setup`, `transport`, `probeCost` and three `actions` links. Desktop keeps them in a React Query cache keyed by host.

```mermaid
flowchart TB
  subgraph HOME["$HARNESS_HOME on the owning host"]
    subgraph CDB["capabilities.db"]
      T1["capabilities<br/>definitions"]
      T2["capability_receipts"]
      T3["integration_connections"]
      T4["integration_mutations"]
    end
    W["workers.db<br/>worker.integrations"]
    R["worker-native-registry.json<br/>grants + secret slots"]
    V["owner/secrets.db (headless)<br/>or desktop secret store (native)"]
  end
  T3 -- "integrationId@revision" --> T1
  T3 -- "accountId + vaultRef" --> V
  T3 -- "activate()" --> W
  T3 -- "activate()" --> R
```

---

## 4. Which host owns a connection, and why

**Rule: the owning host is the host where the worker runs.** Everything in the table above sits in that host's `$HARNESS_HOME`. Every `harness://` link it hands out carries its `hostId` (`IntegrationConnections.view` uses `this.hostId`, which comes from `identity.hostId` in `daemon.mjs`).

Why it must be this host:

- **Execution happens there.** The HTTP call, the MCP session or the CLI child process starts from the worker's host. The key must be in that host's vault. A key on the user's laptop does not help an agent on the VPS host.
- **Localhost is relative.** The original OAuth link returned to a loopback address. A loopback address belongs to whichever device opens the browser, not to the host that runs the agent. The prompt block now says so directly: "Localhost belongs to this host."
- **A CLI profile is not a Harness connection.** Sofia's Exa key lived in the VPS Codex config. The search worked, but the catalog stayed empty and Sofia had no grants. Now the CLI runs with a temporary `HOME` and only the key from the vault (`executeCli` in [`execute.mjs`](../source/host/src/integrations/execute.mjs)). Machine-level logins are not visible to it.
- **Grants are per worker on that host.** `resolveGrants` only returns grants for a worker that has a workspace on this host. It keeps only grants that match the worker's assigned `integrations` references.

How the code stops a request from reaching the wrong host:

- The desktop sends `x-harness-host-id`. The client API refuses with `conflict` if the selected host differs. `managed.ts` rejects a response whose rows carry a different `hostId`.
- Desktop `selectIntegrationHost` and iOS `handleDeepLink` switch to the link's `hostId` before they open anything. If that host is not connected, they show an error and do not fall back to another host.
- `IntegrationConnections.row(id, userId)` only finds rows in the local database. A connection ID from another host returns `not_found`.

The connected skill says the same thing to agents: "Never copy access from another machine."

---

## 5. End-to-end request flow

The sequence below shows an agent on the VPS host. The user is on an iPhone or the MacBook. Step numbers match the notes after the diagram.

```mermaid
sequenceDiagram
  autonumber
  participant RT as Worker runtime
  participant AG as Agent (Codex/Claude/OMP)
  participant BR as Run broker
  participant CAT as CapabilityCatalog
  participant IC as IntegrationConnections
  participant OWN as Owner (vault + registry)
  participant CL as Desktop / iOS
  participant P as Provider

  RT->>AG: spawn with prompt + HARNESS_RUN_TOKEN + HARNESS_BROKER_URL
  AG->>BR: integration.context
  BR-->>AG: hostId, machine, worker, transports, definition contract, skill
  AG->>BR: integration.create {requestId, definition}
  BR->>CAT: createIntegration (validate, receipt, put)
  AG->>BR: integration.request {requestId, id, revision, operations}
  BR->>IC: request -> row state needsKey
  IC-->>AG: view with 3 action links
  AG-->>CL: chat bullets with harness:// and provider links
  CL->>IC: integrations.connect {connectionId, secret, requestId}
  IC->>OWN: storeSecret, assign secret slot
  IC->>CAT: execute(probe operation)
  CAT->>OWN: secretStore.get
  CAT->>P: probe call
  P-->>CAT: result
  IC->>RT: activate: configure worker.integrations
  IC->>OWN: assign grants (id@rev:capability)
  IC->>RT: resume: submit continuation message
  IC-->>CL: view state connected
  RT->>AG: new run with the continuation
  AG->>BR: discovery
  BR-->>AG: integrations with accounts + allowed operations
  AG->>BR: integration.execute {accountId, id, revision, operation, input, origin}
  BR->>IC: canExecute + execute
  IC->>CAT: execute (authorize, secret, executeManaged)
  CAT->>P: operation call
  P-->>AG: validated output
```

**Steps 1 to 3: start and context.** `WorkerRuntime.runNext` claims a run. `createWorkerPlatform` registers a run token with the broker. `provider-executor.mjs` adds the `<harness_environment>` block: `hostId`, `hostname`, `platform`, `workerId`, `provider`, `accountId`, `workspace` and `projectId`. If the worker holds the `broker` grant, it also adds the integration skill text and sets the broker variables. `integration.context` returns the same identity, the transports (`http`, `mcp`, `cli`), the auth types (`apiKey`, `bearer`), the definition contract and a five-step workflow.

**Steps 4 and 5: register.** `integration.create` needs `catalog.write`. `CapabilityCatalog.createIntegration` runs `integration(definition, { allowOrigin })` and stores the canonical record in one `BEGIN IMMEDIATE` transaction with its receipt. This step assigns no credential and no grant.

**Steps 6 to 8: request access.** `IntegrationConnections.request` checks that the worker exists and that the definition is version 2. It checks that every requested operation is declared. It sorts and de-duplicates the operations and inserts a row with `state: "needsKey"` and `accountId: "connection-<uuid>"`. A repeated `requestId` returns the same row. The same `requestId` with different `id`, `revision` or `operations` fails with `Connection request id collision`. `view(row)` adds the links:

- `Open this integration`: `harness://integration?hostId=<hostId>&connectionId=<id>`
- `Create your key`: the definition's `setup.guideUrl`
- `Continue with your agent`: `harness://agent?hostId=<hostId>&workerId=<workerId>`

**Step 9: the user acts.** The agent turns the links into bullets. The link opens the Integrations view on the owning host. The key never enters chat.

**Steps 10 to 18: connect.** `ownerRequest("connect", ...)` checks the input and requires a one-line secret of at most 65,536 characters. It then calls `IntegrationMutations.run`, which records a receipt. `apply` then does the following:

1. Bumps `credentialVersion`, sets `resumePending: true` and `state: "checking"`.
2. Calls owner `storeSecret` with `{ integrationId, accountId, secretRef: definition.auth.vaultRef, secret }`.
3. Calls owner `assign` with kind `secret` and `enabled: true`.
4. Runs the probe through `catalog.execute` with the definition's `probe.operation` and `probe.input`. HTTP uses `origins[0]`. The probe's `checkGrant` only passes while the row is still `checking`.
5. Calls `checkpoint(credentialVersion)`, so a retry after a crash skips the probe.
6. Calls `activate`. Activations for one worker run one at a time, so parallel connections cannot drop each other's grants. It adds `{ id, revision }` to the worker's `integrations` through `runtime.configure`. It reads the current owner `assignments` and writes the merged grant list. The list gets `"<id>@<revision>:<capability>"` for each requested operation.
7. Saves `state: "connected"`, then `resume`. Resume submits one message to the worker under the idempotent request ID `integration:<connectionId>:resume:<credentialVersion>`. The message says the probe already passed and must not be repeated. Then it wakes the worker queue.

If the probe fails, the row takes the error's `reason`: `expired` (HTTP 401), `scopeDenied` (403), `quotaReached` (402 or 429), or `unavailable` (anything else). See [04](04-connection-lifecycle.md) for the full state machine and recovery rules.

**Steps 19 to 25: use.** The resumed agent calls `discovery`. For each `worker.integrations` reference, the broker lists the accounts that hold an assigned secret slot (`integrationAccounts`). It keeps only the operations that pass both `checkGrant("<id>@<rev>:<capability>")` and `connections.canExecute(...)`. `integration.execute` then goes through these checks:

1. `connections.canExecute`: exactly one row matches `id`, `revision` and `accountId` for this worker. Its state is `connected` and its `operations` include the requested one. Two operations can share one capability, so this per-operation check matters.
2. `catalog.execute`: `authorizeWorker`, then `authorizeAccount` (the secret slot exists), then `checkGrant`. These run once before the secret is loaded and again after.
3. `secretStore.get` returns a single-line string.
4. `executeManaged` validates the input, runs the transport, calls `authorize()` again, rejects output that contains the secret, and validates the output against `outputSchema`.

If an execution fails with a `reason`, `IntegrationConnections.execute` saves that reason as the row's new state. Desktop and iOS then show the matching recovery text, such as "Replace the expired key."

---

## 6. Security boundaries in the request path

| Boundary | Where | What it enforces |
| --- | --- | --- |
| Run token | `createRunBroker.execute` | The token must belong to a live, non-aborted run that holds `broker`. |
| Input shape | Broker `fields` table; `object()` in the validators | Unknown keys are rejected everywhere, so a definition has no field that could hold a secret. |
| Grants | `runtime.checkGrant`, `native.resolveGrants` | `broker`, `browser`, `catalog.write`, and `id@revision:capability` for assigned integrations only. They are re-checked live. |
| Credential slot | `authorizeIntegrationAccount`, `secretStore.get` | `<workerId>:<integrationId>:<accountId>:<vaultRef>` must be assigned. Disconnect removes it. |
| Network | `requestIntegration` | Exact origin match, public IP addresses only (DNS is resolved and pinned), 10 s deadline, 256 KiB request, 1 MiB response. |
| Process | `executeCli` | No shell, a minimal environment, a temporary `HOME`, process-group kill, input arguments that cannot start with `-`. |
| Output | `executeManaged` | Credential echo rejected, output schema enforced, error messages that contain the secret replaced. |
| Client routing | `client/api.mjs`, `managed.ts`, iOS `handleDeepLink` | Expected host check. Links carry IDs only, never secrets. |

---

## 7. Open points

- **Owner mode per host.** The code supports both modes. It does not record which mode each machine runs. The headless VPS and native MacBook split comes from the delivery notes, not from the code.
- **Native vault internals.** The native secret store and the `worker-owner` and `worker-secret` commands live in desktop Rust files that this PR did not change. They are not in the snapshot. Read `desktop/src-tauri/src/connectors/secrets.rs` in the full repo for details.
- **Who grants `broker` and `catalog.write`.** An agent needs both to register and request integrations. These are owner grants (`assign` with kind `grants`). This page does not trace which app screen sets them.
- **Browser-based OAuth.** The v4 plan keeps browser authentication for cases where it is required. Managed setup here supports only `apiKey` and `bearer`. The repo-level T3 notes say the same: "Supported managed setup currently uses API keys." The older Codex callback login is a separate provider module.
