# 04 · Connection lifecycle

This document follows one integration connection from start to finish. An agent registers a definition. The user enters a key in the Integrations tab. The owning host probes the provider and grants access. The agent resumes and calls the tool.

It also covers the details that keep this path safe across retries, crashes, concurrent requests and key changes.

Most of the logic lives in a few host files:

| File | Role |
| --- | --- |
| [connections.mjs](../source/host/src/integrations/connections.mjs) | `IntegrationConnections`: the connection rows, state machine, probe, grant activation and continuation |
| [mutations.mjs](../source/host/src/integrations/mutations.mjs) | `IntegrationMutations`: durable receipts for `connect`, `check` and `disconnect` |
| [definition.mjs](../source/host/src/integrations/definition.mjs) | `integration()`: validates a version 2 definition, including its `setup` and `probe` |
| [execute.mjs](../source/host/src/integrations/execute.mjs) | `executeManaged()`: runs one operation over HTTP, remote MCP or a CLI, then filters the result |
| [api.mjs](../source/host/src/workers/api.mjs) | `createRunBroker()`: the agent-facing broker (`integration.create`, `integration.request`, `discovery`, `integration.execute`) |
| [runtime.mjs](../source/host/src/workers/runtime.mjs) / [store.mjs](../source/host/src/workers/store.mjs) | Worker runs, per-run grant checks, and the idempotent `receipt()` used by `configure` and `submit` |
| [catalog.mjs](../source/host/src/capabilities/catalog.mjs) | Stores definitions and performs the authorized `execute()` that reads the secret |
| [headless-owner.mjs](../source/host/src/workers/headless-owner.mjs) | The owner service: credential vault (`storeSecret`), secret assignments and worker grants (`assign`, `assignments`) |

The behaviour described here is proven by [integration-connections.test.mjs](../source/host/test/integration-connections.test.mjs). A table at the end maps each guarantee to its test.

---

## 1. The big picture

A connection is a row in the `integration_connections` SQLite table, inside the capability catalog database on the owning host. The table is created by the `IntegrationConnections` constructor. Each row binds:

- one **worker** (the agent that asked),
- one **integration definition** (`integrationId` + `revision`),
- the **operations** the agent asked for (sorted, de-duplicated),
- a per-connection **account** id (`connection-<uuid>`), which names the credential slot in the vault,
- a **state**, a `credentialVersion`, a `resumePending` flag, `checkedAt` and `createdAt`.

The row never contains the credential. The key lives only in the owner vault.

```mermaid
flowchart LR
  subgraph Host["Owning host (MacBook host or VPS host)"]
    Agent["Agent run<br/>(worker)"] -->|broker calls| Broker["Run broker<br/>api.mjs"]
    Broker --> Catalog["Capability catalog<br/>definitions"]
    Broker --> Conn["IntegrationConnections<br/>connection rows"]
    Conn --> Mut["IntegrationMutations<br/>receipts"]
    Conn --> Owner["Owner service<br/>vault + grants"]
    Conn --> Runtime["WorkerRuntime<br/>configure / submit"]
    Catalog -->|executeManaged| Provider[(Provider API,<br/>MCP server or CLI)]
  end
  App["Integrations tab<br/>desktop or iOS"] -->|"integrations.connect / check / disconnect"| Conn
```

Clients reach the same code on the host:

- **Desktop** calls the `worker_host_request` Tauri command with `integrations.<action>` and a fresh `requestId` per click ([managed.ts](../source/desktop/src/features/connections/managed.ts)).
- **iOS and the paired workspace** send `integrations.<action>` through the mobile workspace, which forwards the call and its receipt id to `ownerRequest` ([mobile-workspace.mjs](../source/host/src/mobile-workspace.mjs)).
- **The host CLI / owner API** mounts the same `ownerRequest` at `/api/integrations/` ([daemon.mjs](../source/host/src/daemon.mjs)).

The host command list declares `integrations.list` as a read and `connect`, `check` and `disconnect` as mutations ([host-commands.mjs](../source/protocol/src/host-commands.mjs)).

---

## 2. State machine

The states are the same on the host, desktop and iOS. The desktop client rejects any other value ([managed.ts](../source/desktop/src/features/connections/managed.ts)).

```mermaid
stateDiagram-v2
  [*] --> needsKey: integration.request
  needsKey --> checking: connect(secret)
  disconnected --> checking: connect(secret)

  checking --> connected: probe passed, grant activated
  checking --> expired: probe HTTP 401
  checking --> scopeDenied: probe HTTP 403
  checking --> quotaReached: probe HTTP 402 or 429
  checking --> unavailable: any other failure, activation error, or host restart

  connected --> checking: check, or connect with a new key
  expired --> checking: connect with a new key, or check
  scopeDenied --> checking: check, or connect
  quotaReached --> checking: check, or connect
  unavailable --> checking: check, or connect

  connected --> expired: agent call returns 401
  connected --> scopeDenied: agent call returns 403
  connected --> quotaReached: agent call returns 402 or 429
  connected --> unavailable: agent call fails another way

  connected --> disconnected: disconnect
  note right of disconnected
    disconnect is accepted from any state.
    It removes the secret assignment.
  end note
```

| State | Set by | What it means | Desktop label ([ManagedConnections.tsx](../source/desktop/src/features/connections/ManagedConnections.tsx)) |
| --- | --- | --- | --- |
| `needsKey` | `request()` | The agent asked for access. No key yet. No provider call has been made. | "Enter your key to continue." |
| `checking` | `apply()` | A key was stored or a check started. The probe or grant activation is running. | "Checking access…" |
| `connected` | `apply()` | The live probe passed and the grant is active. Only this state allows execution. | "Connected" |
| `expired` | probe or agent call with HTTP 401 | The provider rejected the key. | "Replace the expired key." |
| `scopeDenied` | HTTP 403 | The key lacks a permission. | "Check the key's permissions." |
| `quotaReached` | HTTP 402 or 429 | Payment or rate limit. | "Check your provider quota, then retry." |
| `unavailable` | any other failure | Network, CLI, MCP, schema or timeout failure. Also the recovery state after a crash during `checking`. | "Check your key and provider connection, then retry." |
| `disconnected` | `disconnect` | The user removed access. | "Disconnected" |

The mapping from failure to state is in `executeManaged()` ([execute.mjs](../source/host/src/integrations/execute.mjs)). It reads `error.status`, which the HTTP transport sets on any non-2xx response ([transport.mjs](../source/host/src/capabilities/transport.mjs)). CLI failures carry no HTTP status, so a CLI with a bad key ends in `unavailable`, not `expired`.

### Which action is allowed in which state

`apply()` in [connections.mjs](../source/host/src/integrations/connections.mjs) enforces these rules:

- **`connect`** is accepted in every state. It always stores a new key and runs a probe.
- **`check`** is accepted only from `connected`, `unavailable`, `quotaReached`, `scopeDenied` or `expired`. From `needsKey` or `disconnected` it fails with "Enter a credential before checking this connection".
- **`disconnect`** is accepted in every state.
- Only one action per connection runs at a time. A second one fails with `conflict` "Connection setup is already running" (in-memory `pending` set).

The desktop shows "Retry connection check" for `unavailable`, `quotaReached` and `scopeDenied`, and "Check connection" plus "Disconnect" for `connected`. The key form is shown in every state except `connected`.

---

## 3. The full flow, step by step

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent run (worker)
  participant B as Run broker (api.mjs)
  participant Cat as Catalog
  participant C as IntegrationConnections
  participant U as User in Integrations tab
  participant M as IntegrationMutations
  participant O as Owner (vault + grants)
  participant P as Provider
  participant R as WorkerRuntime

  A->>B: integration.context
  B-->>A: hostId, machine, worker, definition contract, skill
  A->>B: integration.create {requestId, definition}
  B->>Cat: createIntegration (receipt id prefixed with worker id)
  A->>B: integration.request {requestId, id, revision, operations}
  B->>C: request()
  C-->>A: row state needsKey + action links
  A-->>U: short bullets with the links
  U->>C: integrations.connect {connectionId, secret, requestId}
  C->>M: run(requestId), receipt phase started
  M->>C: apply("connect")
  C->>C: save credentialVersion+1, resumePending, state checking
  C->>O: storeSecret, assign secret (enabled)
  C->>Cat: execute(probe) with checkGrant = state is checking
  Cat->>P: declared read operation
  P-->>Cat: ok
  C->>M: checkpoint, receipt phase probed
  C->>R: configure (add integration ref)
  C->>O: assignments, then assign grants (union)
  C->>C: save state connected
  C->>R: submit continuation (request id includes credentialVersion)
  M-->>U: receipt phase complete, view returned
  R->>A: new run starts with the continuation message
  A->>B: discovery
  B-->>A: integrations with accounts and granted operations
  A->>B: integration.execute {id, revision, accountId, operation, input}
  B->>C: canExecute + execute
  C->>Cat: execute (grant, account and secret checks)
  Cat->>P: operation
  P-->>A: filtered, schema-checked result
```

### 3.1 Registration: `integration.create`

The agent reads `integration.context` first. It returns the host id, machine, worker identity, supported transports (`http`, `mcp`, `cli`), auth types (`apiKey`, `bearer`), the full definition contract and the shipped skill ([context.mjs](../source/host/src/integrations/context.mjs)).

`integration.create` requires the `catalog.write` grant. The broker prefixes the request id as `worker:<workerId>:<requestId>`, and the catalog saves the definition through its own receipt ([api.mjs](../source/host/src/workers/api.mjs), [catalog.mjs](../source/host/src/capabilities/catalog.mjs)). The broker describes this call as "does not assign credentials or execution grants". Registration alone gives the agent nothing to execute.

`integration()` in [definition.mjs](../source/host/src/integrations/definition.mjs) validates version 2 definitions. The parts that matter for the lifecycle:

- `setup` needs a `label`, an HTTPS `guideUrl` without credentials or fragment, and up to 50 `permissions`. These drive the Integrations card.
- `probe` names an operation, its `input` and a human-readable `cost`. **The probe operation must have `effect: "read"`**, and its input must match that operation's schema.
- Every operation declares `effect` (`read` or `write`) and a `capability`.
- MCP endpoints must sit inside a declared origin and carry no user, password, query or fragment.
- CLI `command` must be a bare name, and `credentialEnv` must match `^[A-Z][A-Z0-9_]{0,100}_(?:TOKEN|KEY|SECRET)$`. So `NODE_OPTIONS` or `PATH` cannot be used as the credential variable.

### 3.2 Credential request: `integration.request`

The broker accepts `integration.request` only when the run holds the `catalog.write` grant. `request()` in [connections.mjs](../source/host/src/integrations/connections.mjs) then:

1. Checks that the worker exists (`runtime.store.worker`). A removed worker fails here.
2. Loads the definition and requires `version === 2` ("This definition does not describe managed setup").
3. Requires 1 to 100 declared operations ("Choose declared integration operations"). It sorts and de-duplicates them.
4. Looks for an existing row with the same `(user_id, worker_id, request_id)`. If one exists with the same integration, revision and operations, it returns that row. If anything differs, it fails with `conflict` "Connection request id collision".
5. Otherwise it inserts a new row in state `needsKey`, with a new connection id and `accountId: connection-<uuid>`.

The returned view (`view()`) adds the host id, the definition's `name`, `setup`, `transport`, `probeCost`, and three action links:

| Label | URL |
| --- | --- |
| Open this integration | `harness://integration?hostId=<host>&connectionId=<id>` |
| Create your key | the definition's `setup.guideUrl` |
| Continue with your agent | `harness://agent?hostId=<host>&workerId=<worker>` |

The links carry the host id, so they open the connection on its owning host and not on whichever device runs the browser. No link contains a credential. The agent passes these links to the user as bullets.

### 3.3 The user enters the key: `connect`

`ownerRequest("connect", {connectionId, secret, requestId})`:

- Rejects unknown input fields, a secret longer than 65,536 characters, and any secret with a CR or LF ("The credential must fit on one line"). This check happens **before** a receipt is written, so a rejected key leaves no trace and does not change the row.
- Passes the call to `IntegrationMutations.run()` (see section 4).

Inside `apply("connect")`:

1. If the call is not a recovery, it saves the row with `credentialVersion + 1`, `resumePending: true` and state `checking`.
2. It calls the owner `storeSecret` with `integrationId`, `accountId`, `secretRef: definition.auth.vaultRef` and the secret. The headless owner upserts the vault entry and reads it back to confirm. The native owner's vault code is not in the snapshot.
3. It calls the owner `assign` with `kind: "secret"`, `enabled: true`. This links the slot `<workerId>:<integrationId>:<accountId>:<vaultRef>` to the worker. Without this assignment `secretStore.get` refuses to return the key.

### 3.4 The probe on the owning host

`apply()` then runs the declared probe through `catalog.execute()`. It passes `checkGrant: () => this.row(row.id).state === "checking"`. The probe therefore runs **before** the worker has any grant for this integration. The probe is authorized by the connection being in `checking`, plus the normal worker and account checks in the catalog.

If the probe throws, the row moves to `error.reason ?? "unavailable"` with `checkedAt` set, and the call **returns** the view (it does not throw). The mutation receipt is then `complete` with the failed state as its result.

### 3.5 Checked connection and grant: `activate()`

After a successful probe:

1. `checkpoint(credentialVersion)` moves the receipt to phase `probed`. From here on a retry never repeats the probe.
2. `activate(row, definition)`:
   - Reads the worker's current config and writes it back with this integration's reference (`{id, revision}`) added. Any older revision of the same integration id is replaced. The `configure` request id is `integration:<connectionId>:configure:<sha256 of config>`, so a replay of the same config is a no-op receipt in the worker store.
   - Reads current grants with owner `assignments`, adds one grant per requested operation in the form `<integrationId>@<revision>:<capability>`, and writes the union back with owner `assign` (`kind: "grants"`).
3. The row is saved as `connected`, with `checkedAt` set.

### 3.6 Continuation resumes the agent: `resume()`

`resumePending` stays `true` after a successful `connect`. It also stays `true` after a `check` if an earlier `connect` left it pending. `resume()` then:

- calls `runtime.submit()` with request id `integration:<connectionId>:resume:<credentialVersion>`, and a message saying that Harness connected the integration on this host, that the probe already passed, and that the agent must not repeat the probe or credential setup;
- saves `resumePending: false`;
- schedules `wake()` on a microtask, which drains the worker platform so the new run starts.

`submit()` goes through the worker store's `receipt()` ([store.mjs](../source/host/src/workers/store.mjs)). The same request id with the same payload returns the original result and creates no second run. This makes the continuation exactly-once per credential version.

A `check` that only confirms an already resumed connection does not resume the agent again.

Grants are captured when a run is claimed: `runNext()` freezes `grants` and `checkGrant` requires the grant to be in that frozen list ([runtime.mjs](../source/host/src/workers/runtime.mjs)). The run that called `integration.request` therefore cannot use the new grant. The continuation is a new run, so it sees the grant.

### 3.7 Tool execution

In the continuation run the agent calls `discovery`. For a version 2 definition, the broker lists an operation only if **both** are true ([api.mjs](../source/host/src/workers/api.mjs)):

- the run holds the grant `<id>@<revision>:<capability>`, and
- `connections.canExecute({ ..., operation: name })` is true for one of the worker's assigned accounts.

`canExecute()` requires exactly one row for this worker, integration, revision and account, in state `connected`, whose `operations` include the requested operation.

`integration.execute` then runs a chain of checks. Each check can stop the call:

1. Broker: the definition is version 2 and `canExecute` passes, or the call fails with `forbidden` "Connect this integration in the Integrations tab first".
2. `IntegrationConnections.execute()` runs `canExecute` again.
3. `catalog.execute()` checks the worker (`authorizeWorker`), the integration account (`authorizeAccount`), and the run's grant for the operation's capability. The owner's `secretStore.get` also requires the secret assignment. It reads the secret, then checks authorization again.
4. `executeManaged()` validates the input against the operation's `inputSchema`, applies a deadline (`AbortSignal.timeout(deadlineMs)`), runs the transport, checks authorization a third time after the call, rejects any credential in the result, and validates the `outputSchema`.

If the call fails with a `reason`, `IntegrationConnections.execute()` moves the row to that state (`expired`, `scopeDenied`, `quotaReached` or `unavailable`). `canExecute` is then false, so the agent loses access until the user checks or replaces the key.

---

## 4. Durable receipts and idempotent retries

There are three separate idempotency layers.

| Layer | Key | Where | Protects |
| --- | --- | --- | --- |
| Connection request | `(user_id, worker_id, request_id)` unique index | `integration_connections` | A repeated `integration.request` returns the same row |
| Connection mutation | `request_id` primary key | `integration_mutations` ([mutations.mjs](../source/host/src/integrations/mutations.mjs)) | A repeated `connect`, `check` or `disconnect` never probes twice |
| Worker effects | `(user_id, request_id)` | `receipts` in the worker store | Deterministic `configure` and `submit` ids make activation and continuation replay-safe |

### The mutation receipt

`IntegrationMutations.run(requestId, action, input, execute)` stores one row per request id:

- `digest`: SHA-256 of `[action, connectionId, secret ?? null]`. The secret itself is never stored. The file comment says: "Persist only an input digest and public outcomes. Credentials stay in the owner vault."
- `phase`: `started`, then `probed`, then `complete`.
- `result`: the checkpointed `{credentialVersion}` in `probed`, or the returned connection view in `complete`.

```mermaid
stateDiagram-v2
  [*] --> started: first call with this requestId
  started --> probed: probe passed (checkpoint)
  started --> complete: probe failed (failure state is the result), or disconnect finished
  probed --> complete: activation finished, now or on a retry without a new probe
  complete --> complete: same requestId and digest replays the result
```

How `run()` treats a request id it has seen before:

| Previous receipt | Same digest? | Result |
| --- | --- | --- |
| any | no | `conflict` "Integration request id collision" |
| any, still running in this process | yes | `conflict` "Integration request is already running" |
| `complete` | yes | Returns the stored result. No probe, no new run. |
| `probed` | yes | Calls `apply()` with `recovered: true` and the checkpointed `credentialVersion` |
| `started` | yes | `conflict` "Connection outcome is uncertain. Check its status before a new connection check." |

A `started` receipt means the earlier attempt stopped before the probe was confirmed. The host cannot know whether the provider saw the call, so it refuses to guess. The user or agent reads the status and sends a new request (the desktop uses a new UUID for each click).

### The recovered path

When `apply()` runs with `recovered: true`:

- It fails with `conflict` "This connection request was superseded" if the row's `credentialVersion` changed since the checkpoint, or if the row is now `disconnected`. A newer key or a disconnect always wins over an old retry.
- It skips storing the key and skips the probe.
- It runs activation, saves `connected` and resumes the agent. The deterministic continuation id prevents a second run.

---

## 5. Crash and restart recovery

The `IntegrationConnections` constructor scans every row when the host starts:

- **A row left in `checking`** becomes `unavailable` with `checkedAt: null`. The UI then offers "Retry connection check". Because the key was already stored and assigned, a `check` probes again with the saved key.
- **A `connected` row with `resumePending: true`** is resumed. This covers a crash between saving `connected` and submitting the continuation. If the resume throws again, the row stays pending for a later restart or `check`.

Inside `apply()`, two more safety nets exist:

- Any error thrown after the row entered `checking` (for example, a failed `activate`) moves the row to `unavailable` in the outer `catch`. The error is then re-thrown.
- A failure of `resume()` itself is caught. The row is still saved as `connected` with `resumePending: true`, and recovery happens on restart or on the next `check`.

Three crash points and their outcomes:

| Crash point | Receipt phase | Row after restart | Next step |
| --- | --- | --- | --- |
| During the probe | `started` | `unavailable` | Same request id: "uncertain" conflict. New `check`: probes again and resumes the agent, because `resumePending` is still true. |
| After the probe, during activation | `probed` | `unavailable` | Same request id: recovered path, no new probe, activation finishes, agent resumes once. |
| After `connected`, before the continuation was queued | `probed` or `complete` | `connected`, `resumePending: true` | The constructor submits the continuation once. |

---

## 6. Concurrent connections and grant preservation

Two connections for the same worker can finish at the same time. Each `activate()` performs a read-modify-write of two shared values: the worker's `integrations` list and the owner's grant list for that worker. Without coordination, the second write could erase the first.

`activate()` chains activations per `JSON.stringify([userId, workerId])` in the in-memory `activations` map. Each activation:

- waits for the previous one (and ignores its failure),
- re-reads the **current** worker config and the **current** grants inside the chain,
- writes the union back.

The owner also serializes its own `assign` writes with a promise tail ([headless-owner.mjs](../source/host/src/workers/headless-owner.mjs)), but that alone cannot protect a read in one call and a write in another. The per-worker chain closes that gap.

Separately, the `pending` set allows only one `apply()` per connection at a time.

Both maps are in-memory and per process. They assume one host daemon owns the catalog database.

---

## 7. Key replacement and expiry

Each `connect` increments `credentialVersion` before it stores the key. The continuation id contains that version. The result:

- **Replacing a key on a `connected` row** stores the new key, probes, and, on success, queues a fresh continuation for the new version.
- **A wrong key followed by a correct key** produces exactly one new run. The failed attempt sets `resumePending: true` and ends in a failure state, then the successful attempt resumes once.
- **An old retry after a newer key** fails as "superseded" (section 4).

Things to know about the current behaviour:

- `storeSecret` overwrites the vault entry **before** the probe. If a replacement key is wrong, the earlier working key is gone, and the row shows the failure state. There is no rollback to the previous key.
- `check` is allowed from `expired`. It probes with the same stored key, which helps only if the provider fixed the problem on its side.
- An `expired` (or other failure) state reached during normal agent use blocks further calls until the user acts in Integrations.

---

## 8. Disconnect

`apply("disconnect")`:

1. Saves the row as `disconnected` with `checkedAt`.
2. Calls owner `assign` with `kind: "secret"` and `enabled: false`, which deletes the secret assignment from the registry.

After this, `canExecute` is false and the owner's `authorizeIntegrationAccount` returns false for that account, so the next call fails. Notes from reading the code:

- The worker's integration reference and its capability grants are **not** removed. Access is blocked by the connection state and the missing secret assignment.
- The vault value is not deleted by `disconnect`. The owner's `assign` with `enabled: false` removes only the assignment entry. A later `connect` overwrites the vault value.

---

## 9. CLI child-process cleanup

`executeCli()` in [execute.mjs](../source/host/src/integrations/execute.mjs) treats the CLI as untrusted:

- **No shell.** It calls `spawn(command, args, { shell: false })`. Arguments are either fixed strings from the definition or scalar inputs. An input value cannot start with `-` or contain NUL, CR or LF ("CLI input cannot change command options").
- **Private environment.** The child gets only `PATH`, `LANG`, the credential in `definition.transport.credentialEnv`, and a fresh temporary directory as `HOME`, `GH_CONFIG_DIR`, `CODEX_HOME` and `CLAUDE_CONFIG_DIR`.
- **Own process group.** The child is spawned with `detached: true`. `killGroup(child, 50)` from [runner.mjs](../source/host/src/scheduler/runner.mjs) sends `SIGTERM` to the whole group, then `SIGKILL` after 50 ms.
- **Cleanup on every path.** The group is killed when the child closes normally, when the signal aborts (deadline or cancellation), and when stdout exceeds 1 MiB. The `finally` block waits for that termination, then deletes the temporary profile.
- Authorization is checked once more right before the spawn.

The test "managed CLI completion and cancellation stop descendants before they can cause a late effect" starts a CLI that spawns a grandchild. The grandchild writes a marker file after 500 ms. In both the success and the cancel case, the marker file never appears.

---

## 10. Credential redaction

The key must never appear in chat, links, logs, receipts or results. The code enforces this at several points:

| Point | Mechanism | File |
| --- | --- | --- |
| Entry | One line, at most 65,536 characters, validated before any receipt | [connections.mjs](../source/host/src/integrations/connections.mjs) |
| Receipts | Only a SHA-256 digest of the input is stored | [mutations.mjs](../source/host/src/integrations/mutations.mjs) |
| Connection rows and views | No secret field. Views add only public definition data and links. | [connections.mjs](../source/host/src/integrations/connections.mjs) |
| Transport errors | If an error message contains the secret, it becomes "Integration request failed" | [execute.mjs](../source/host/src/integrations/execute.mjs) |
| Results | `containsCredential()` walks the parsed result, all string values and all object keys. Any match fails the call with "Integration returned a credential". | [execute.mjs](../source/host/src/integrations/execute.mjs) |
| Clients | The desktop key input is `type="password"` and is cleared on submit | [ManagedConnections.tsx](../source/desktop/src/features/connections/ManagedConnections.tsx) |

**JSON-escaped values.** A key that contains `"`, `\` or a tab looks different in raw JSON text (`\"`, `\\`, `\t`). A search over the raw output would miss it. `containsCredential()` runs on the **parsed** value, where the escape sequences are already decoded, so the original key matches. The CLI test checks this with the secrets `escaped"fixture`, `escaped\fixture` and `escaped<TAB>fixture`.

Note: the receipt digest is a plain SHA-256 of the action, connection id and secret. It is not the secret, but it is also not a keyed hash.

---

## 11. Why a CLI-only configuration no longer counts as connected

The starting incident: Sofia added an Exa key to the VPS host's Codex configuration, and a search worked. But the Harness catalog stayed empty, and Sofia had no integration grants ([v1 plan](../plans/v1-initial-plan.html)). The app had no way to show, check or revoke that access.

The PR makes a Harness connection a specific, checkable thing:

- **Only a `connected` row grants execution.** `canExecute()` is the gate for both `discovery` and `integration.execute` on version 2 definitions. A row reaches `connected` only after a key was stored through Integrations and a live probe passed on the owning host.
- **The managed CLI cannot see the host's own CLI config.** `executeCli()` points `HOME`, `CODEX_HOME`, `GH_CONFIG_DIR` and `CLAUDE_CONFIG_DIR` at an empty temporary profile. The only credential the CLI receives is the vault key in `credentialEnv`. A key that sits in a CLI config file therefore has no effect on a Harness connection.
- **Agents are told so.** The shipped skill says: "A CLI configuration edit alone does not register a Harness connection." It also says to request missing keys in the Integrations tab and never in chat ([host skill](../source/host/skills/harness-integrations/SKILL.md), [worker copy](../skill/host-runtime/SKILL.md)).

After delivery, the old Codex-only Exa entry was removed, and Sofia's Exa access now runs through this path.

---

## 12. Error reference

Errors thrown to callers (not states):

| Message | Code | Raised by | Cause |
| --- | --- | --- | --- |
| Integration connection not found | `not_found` | `row()` | Unknown connection id for this user |
| This definition does not describe managed setup | invalid | `request()` | Definition is not version 2 |
| Choose declared integration operations | invalid | `request()` | Empty, too many or undeclared operations |
| Connection request id collision | `conflict` | `request()` | Same request id, different integration, revision or operations |
| The credential must fit on one line | invalid | `ownerRequest()` | CR or LF in the key |
| Integration request id collision | `conflict` | `IntegrationMutations.run()` | Same receipt id, different action, connection or key |
| Integration request is already running | `conflict` | `IntegrationMutations.run()` | Same receipt id in flight |
| Connection outcome is uncertain. Check its status before a new connection check. | `conflict` | `IntegrationMutations.run()` | Earlier attempt stopped in phase `started` |
| This connection request was superseded | `conflict` | `apply()` | Recovery after a newer key or a disconnect |
| Connection setup is already running | `conflict` | `apply()` | Another action on the same connection is in flight |
| Enter a credential before checking this connection | invalid | `apply()` | `check` from `needsKey`, `disconnected` or `checking` |
| Connect this integration in the Integrations tab first | `forbidden` | broker, `execute()` | No single `connected` row covers this operation |
| Capability is not authorized | `forbidden` | catalog, `executeManaged()` | Worker, account or grant check failed, before or after the call |
| Integration credential unavailable | invalid | catalog | Vault returned no usable key |
| Integration returned a credential | invalid | `executeManaged()` | Result contains the key |
| Integration request failed | invalid | `executeManaged()` | Transport error whose message contained the key |
| MCP tool reported an error / MCP tool is unavailable / Unsupported MCP protocol version | invalid | `executeMcp()` | MCP-specific failures |
| Integration CLI failed. Check its installation and credential. / Integration CLI did not return JSON / Integration response is too large | invalid | `executeCli()` | CLI-specific failures |

During a probe, any error from `catalog.execute` becomes a row state (section 2) and the call returns normally. During agent execution, the error is thrown to the agent. The row state is updated only when the error carries a `reason`, which `executeManaged()` attaches to transport failures.

---

## 13. Guarantees and the tests that prove them

All tests are in [integration-connections.test.mjs](../source/host/test/integration-connections.test.mjs) unless noted.

| Guarantee | Test |
| --- | --- |
| An agent registers a previously unseen definition and requests access through the broker, with no change to Harness core | "a worker creates an unknown integration, requests its key in the app, resumes, survives restart and loses access on revoke" |
| A new request starts in `needsKey` and makes no provider call | same test (`observed.state === "needsKey"`, `providerCalls === 0`) |
| Action links carry the owning host id | same test (`hostId` search param) |
| Repeating `integration.request` returns the same row; changed operations conflict | same test |
| A wrong key ends in `expired`; the right key ends in `connected` and the agent resumes and executes | same test |
| Grants are per operation even when operations share one capability (`erase` is hidden and rejected, `identity` works) | same test |
| Replacing a key queues exactly one fresh continuation | same test (`runsBeforeReplacement + 1`) |
| The key does not appear in connection views, the worker view or the owner registry file | same test |
| A connection stays `connected` after the catalog is reopened, and `check` still passes | same test |
| Disconnect blocks `canExecute` and the owner account authorization | same test |
| Remote MCP runs `initialize`, `notifications/initialized`, paginated `tools/list` and `tools/call`, and rejects tool errors | "remote MCP checks initialization, tools/list, a real call and tool errors" |
| CLI input stays a literal argument, the key arrives only by environment variable, and credential output is rejected, including JSON-escaped keys | "a managed CLI receives its key privately, keeps input typed and rejects credential output" |
| CLI execution stops when authorization fails; `NODE_OPTIONS` cannot be the credential variable | same test |
| Two parallel connections for one worker keep both integration references and both grants | "parallel connections for one worker preserve both integration references and grants" |
| A continuation lost before enqueue is submitted once on restart, and a later `check` adds no run | "restart recovers one saved continuation and a failed probe can recover through Check" |
| A failed probe after `connect` recovers through `check` and then resumes the agent | same test |
| A multi-line key is rejected without changing the row | same test |
| CLI descendants are killed on completion and on cancellation | "managed CLI completion and cancellation stop descendants before they can cause a late effect" |
| The same receipt probes and resumes once and replays the stored result | "the same workspace receipt probes and resumes once, including recovery after the probe" |
| The same receipt with a different key conflicts | same test |
| A crash after the probe recovers with the same receipt and no second probe | same test (`probes` stays 2) |
| Receipts never contain the key, including a key with a `"` | same test |
| The workspace route never returns the entered key | "mobile connection actions use the owning integration module and never return the entered key" ([mobile-workspace.test.mjs](../source/host/test/mobile-workspace.test.mjs)) |
| The desktop card requests the key on the selected host, shows the links and clears the field on submit | "requests the key on the selected host, shows action links, and clears the protected field on submit" ([ManagedConnections.test.tsx](../source/desktop/src/features/connections/ManagedConnections.test.tsx)) |

---

## 14. Open points for a new developer

These come from reading the code. They are not known bugs, but they are worth knowing before you change this area:

- A failed key replacement leaves the earlier key overwritten (section 7).
- `disconnect` leaves grants, the worker's integration reference and the vault value in place. Access is blocked by state and the removed assignment (section 8).
- Any transport failure during normal agent use moves a `connected` row to a failure state and blocks the agent until the user acts. This includes an HTTP output schema mismatch, because `executeHttp` reports it as "Invalid integration response" inside the transport. An output schema mismatch or a credential echo from an MCP or CLI operation is thrown after the transport step without a `reason`, so it fails the call but leaves the row `connected`.
- `pending` and `activations` are in-memory. They assume one host daemon per catalog database.
- `integration_mutations` keys receipts by `request_id` alone, not by user. Clients generate UUIDs, so collisions are unlikely, but a reused id from another caller conflicts.
