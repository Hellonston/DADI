# 00 · Glossary, FAQ and known gaps

Read this page first. It defines the words that docs 01 to 08 use, answers the questions a new developer usually asks first, and collects every known gap and follow-up in one list.

Each answer links to the source file or the doc section that proves it. Where a statement comes only from reading the code, and no test covers it, the page says so.

## Contents

- [1. Glossary](#1-glossary)
- [2. How the terms fit together](#2-how-the-terms-fit-together)
- [3. FAQ: getting the code](#3-faq-getting-the-code)
- [4. FAQ: how the feature behaves](#4-faq-how-the-feature-behaves)
- [5. FAQ: changing the feature](#5-faq-changing-the-feature)
- [6. Known gaps and next steps](#6-known-gaps-and-next-steps)

---

## 1. Glossary

### Machines and processes

| Term | Meaning | Where to look |
|---|---|---|
| **Host** | One machine that runs the Harness host daemon (Node). This work involves two hosts: the MacBook host and the VPS host. Each host has a `hostId`, and every connection row and navigation link carries the id of the host that owns it. | [daemon.mjs](../source/host/src/daemon.mjs), [02 §2.1](02-architecture.md#21-host-daemon) |
| **Owning host** | The host where the worker runs. That host stores the key, runs the probe and executes calls. A connection never moves to another host. | [02 §4](02-architecture.md#4-which-host-owns-a-connection-and-why) |
| **Client** | The desktop app (Tauri: React and Rust) or the iOS app (SwiftUI). Clients show state and send user actions. They do not run integrations. | [06](06-clients-desktop-ios-protocol.md) |
| **Link** | The paired connection between a client and a remote host. The host side is `dispatch` in [rpc.mjs](../source/host/src/rpc.mjs). Desktop uses `host.read` / `host.command`. iOS uses `workspace.read` / `workspace.mutate`. | [02 §2.5](02-architecture.md#25-wire-protocol-and-host-rpc-protocol-hostsrcrpcmjs) |
| **Owner** | The component that holds the secret vault and the assignment registry (grants, workspaces, secret slots). It answers `assignments`, `assign` and `storeSecret`. | [headless-owner.mjs](../source/host/src/workers/headless-owner.mjs), [02 §2.1](02-architecture.md#21-host-daemon) |
| **Owner mode** | `headless` (the host keeps its own SQLite vault and JSON registry, set by `HARNESS_OWNER_MODE`) or native (the desktop app is the owner). The code does not record which host uses which mode. | [02 §7](02-architecture.md#7-open-points) |
| **Owner CLI** | `harness-host`. Its `integration <list\|connect\|check\|disconnect>` command reads JSON on stdin and calls `POST /api/integrations/<action>` on the local daemon with the control token. | [harness-host.mjs](../source/host/bin/harness-host.mjs) |

### Agents

| Term | Meaning | Where to look |
|---|---|---|
| **Worker** | A configured agent on one host (for example Sofia). It has a `provider` (Codex, Claude and others), an `accountId`, a workspace, a list of `integrations` references and a set of grants. | [connections.mjs](../source/host/src/integrations/connections.mjs) (`configFields`) |
| **Run** | One turn of a worker. `WorkerRuntime.runNext` claims it, and the provider executor spawns the agent process. | [02 §5](02-architecture.md#5-end-to-end-request-flow) |
| **Run broker** | The loopback endpoint `/api/worker-broker` that only the running agent can call, through `harness-host broker <operation>`. Its integration operations are `integration.context`, `integration.create`, `integration.request`, `integration.status` and `integration.execute`, plus `discovery`. | [workers/api.mjs](../source/host/src/workers/api.mjs), [05](05-agent-context-and-skill.md#the-broker-commands-an-agent-can-call) |
| **Run token** | The per-run token (`HARNESS_RUN_TOKEN`) that identifies the calling worker and run to the broker. It is set only when the worker holds the `broker` grant. | [provider-executor.mjs](../source/host/src/workers/provider-executor.mjs) |
| **Machine context** | The `<harness_environment>` block added to every worker prompt: `hostId`, `hostname`, `platform`, `workerId`, `provider`, `accountId`, `workspace`, `projectId`, plus the rule "Localhost belongs to this host". | `agentIntegrationInstructions` in [context.mjs](../source/host/src/integrations/context.mjs), [05](05-agent-context-and-skill.md#the-machine-context-block) |
| **Skill** | Instruction text for agents. The host ships [host/skills/harness-integrations/SKILL.md](../source/host/skills/harness-integrations/SKILL.md) inside the prompt of workers that hold `broker`. The repo-level skill for coding agents is [.agents/skills/harness-integrations](../source/.agents/skills/harness-integrations/SKILL.md). | [05](05-agent-context-and-skill.md#the-skill-and-how-it-is-discovered) |

### Integrations

| Term | Meaning | Where to look |
|---|---|---|
| **Integration definition** | The JSON an agent writes to describe a provider: `version` 2, `id`, `revision`, `name`, `category`, `svg`, `source`, `origins`, `auth`, `capabilities`, `operations`, `transport`, `setup`, `probe` (and optional `headers`). Harness core contains no provider code; every provider is a definition. | [definition.mjs](../source/host/src/integrations/definition.mjs), [03](03-integration-definition.md) |
| **Revision** | The version label of a definition. An `id` + `revision` pair is immutable: registering different content under the same pair fails with "Revision already exists". | [03 §1](03-integration-definition.md#1-how-a-definition-is-submitted) |
| **Transport** | How an operation runs: `http`, `mcp` (remote MCP over HTTPS) or `cli` (an installed command, no shell). | [execute.mjs](../source/host/src/integrations/execute.mjs), [03 §5](03-integration-definition.md#5-transports-http-mcp-cli) |
| **Operation** | One named, typed action in a definition, with `capability`, `effect` (`read` or `write`), `inputSchema` and `outputSchema`, plus transport fields (`method`/`path`, `tool`, or `args`/`stdin`). | [03 §3](03-integration-definition.md#3-operations) |
| **Capability** | A permission label that one or more operations declare, for example `search.read`. Grants are written per capability. | [03 §6](03-integration-definition.md#6-capabilities-operations-and-grants) |
| **Probe** | A read-only operation named in `probe.operation`, with fixed `input` and a stated `cost`. The owning host runs it after the user enters a key. Only a passing probe makes a connection `connected`. | `apply()` in [connections.mjs](../source/host/src/integrations/connections.mjs) |
| **Managed setup** | The flow for version 2 definitions: request, key in Integrations, probe, grant, resume. It supports `auth.type` `apiKey` and `bearer` only. Legacy definitions (no `version`) cannot use it. | `integrationContext` in [context.mjs](../source/host/src/integrations/context.mjs) |
| **`vaultRef`** | A non-secret name for the key slot, for example `service.key`. Definitions reference the key by this name and never contain it. | [03 §7](03-integration-definition.md#7-credentials-are-referenced-never-inlined) |
| **Catalog** | `CapabilityCatalog` in [catalog.mjs](../source/host/src/capabilities/catalog.mjs). It owns `capabilities.db`, stores definitions and runs `execute` (authorize, load the secret, dispatch). | [02 §2.3](02-architecture.md#23-capabilities-hostsrccapabilities) |

### Connections and access

| Term | Meaning | Where to look |
|---|---|---|
| **Connection** | One row in the `integration_connections` table: one worker, one definition revision, a set of requested `operations`, and a `state`. Its `accountId` is `connection-<uuid>`, so every connection has its own key slot. | `request()` in [connections.mjs](../source/host/src/integrations/connections.mjs) |
| **Connection state** | `needsKey`, `checking`, `connected`, `expired`, `scopeDenied`, `quotaReached`, `unavailable`, `disconnected`. Only `connected` allows execution. | [04 §2](04-connection-lifecycle.md#2-state-machine) |
| **Grant** | A string in the owner registry that allows a worker to do something. Platform grants are `broker`, `browser` and `catalog.write`. Integration grants have the form `<id>@<revision>:<capability>`. `activate()` adds them only for the requested operations. | [05](05-agent-context-and-skill.md#grants-decide-which-tools-a-worker-gets) |
| **Secret assignment** | The owner registry entry that links a worker, an integration, an `accountId` and a `vaultRef`. `connect` enables it. `disconnect` removes it. | `apply()` in [connections.mjs](../source/host/src/integrations/connections.mjs) |
| **Receipt** | A row in `integration_mutations` (`request_id`, `digest`, `phase`, `result`). The phase goes `started`, then `probed`, then `complete`. An exact retry of a `complete` receipt returns the saved result without a new probe. Only a SHA-256 digest of the input is stored, never the key. | [mutations.mjs](../source/host/src/integrations/mutations.mjs), [04 §4](04-connection-lifecycle.md#4-durable-receipts-and-idempotent-retries) |
| **Request id** | The idempotency key of a mutation (`requestId`). Desktop makes a new one per click. iOS reuses the Link `idem`. Reusing an id with different input fails with "Integration request id collision". | [04 §4](04-connection-lifecycle.md#4-durable-receipts-and-idempotent-retries), [06 §10](06-clients-desktop-ios-protocol.md#10-notes-and-open-points) |
| **Credential version** | `credentialVersion`, a counter that `connect` increments before it stores a key. It makes old retries "superseded" and gives each key its own continuation id. | [04 §7](04-connection-lifecycle.md#7-key-replacement-and-expiry) |
| **Continuation** | The message Harness submits to the worker after a successful `connect`, so the agent's saved setup flow resumes. Its request id is `integration:<connectionId>:resume:<credentialVersion>`, and the flag `resumePending` keeps it durable across a crash or restart. | `resume()` in [connections.mjs](../source/host/src/integrations/connections.mjs), [04 §3.6](04-connection-lifecycle.md#36-continuation-resumes-the-agent-resume) |
| **Navigation link** | `harness://integration?hostId=…&connectionId=…` or `harness://agent?hostId=…&workerId=…`. Only the host creates them (`view()`), and both clients accept exactly these two forms. A link cannot carry a key. | [06 §4](06-clients-desktop-ios-protocol.md#4-the-navigation-link-scheme) |
| **Action links** | The three `actions` that every connection view returns: "Open this integration", "Create your key" (`setup.guideUrl`) and "Continue with your agent". Agents put them in chat as short bullets. | `view()` in [connections.mjs](../source/host/src/integrations/connections.mjs) |

### Dossier terms

| Term | Meaning |
|---|---|
| **Carried-along work** | Changes in PR #2 that were already deployed and had to be preserved, but are not part of integrations (mobile workspace, Codex login and models, teams, creator/generation, browser-watch). [08](08-file-index.md) marks each file. |
| **Verification contract** | `.agents/verification.yaml`, which lists the blocking gates and the `agent-built-integrations` journey. See [07 §1](07-testing-verification-delivery.md#1-the-verification-contract). |

---

## 2. How the terms fit together

```mermaid
flowchart TB
  subgraph Host["Owning host"]
    W["Worker<br/>(grants: broker, catalog.write)"]
    D["Definition<br/>id + revision"]
    C["Connection<br/>state, operations,<br/>accountId, credentialVersion"]
    R["Receipt<br/>integration_mutations"]
    V["Owner vault<br/>key under vaultRef + accountId"]
    G["Integration grants<br/>id@revision:capability"]
    K["Continuation<br/>resumePending"]
  end
  U["User in Integrations tab<br/>(desktop or iOS)"]

  W -- "integration.create" --> D
  W -- "integration.request" --> C
  C -- "returns harness:// links" --> U
  U -- "connect(secret, requestId)" --> R
  R --> C
  C -- "storeSecret" --> V
  C -- "probe passes, activate()" --> G
  C -- "resume()" --> K
  K -- "new run" --> W
  W -- "integration.execute" --> C
```

---

## 3. FAQ: getting the code

### How do I get a tree that builds?

`source/` holds only the 215 changed files, so it does not build on its own. You have two options.

**Option A, recommended.** In a Harness checkout, check out the merge commit:

```bash
git checkout 487cf18
```

**Option B.** Apply the full PR diff to the pre-PR baseline. `487cf18^1` is commit `e26169a7`:

```bash
git checkout 487cf18^1
git apply path/to/research-code-daniel/patches/pr-2-merged.diff
```

This was checked for this page. The diff applies cleanly to `487cf18^1` (two "new blank line at EOF" warnings only), and every file in `source/` then matches byte for byte. The result is **still not identical** to `487cf18`. Five paths differ, because the diff leaves out the files listed in [08, "Excluded from the snapshot"](08-file-index.md#excluded-from-the-snapshot):

| Missing or different after Option B | Effect |
|---|---|
| `ios/DesignSystem/Icons.xcassets` | The patched `project.pbxproj` references it. Expect the iOS build to fail without it. |
| `ios/DesignSystem/IconLicenses` | Also referenced by the iOS project. |
| `sources/ledger.json` (stays at the old version) | The `source-provenance` gate (`node scripts/verify-sources.mjs`) will fail, because the ledger does not record the new `desktop/` changes. |
| `sources/patches/harness-agent-built-integrations.patch` | Same content as [patches/agent-built-integrations-core.patch](../patches/agent-built-integrations-core.patch). Needed by the ledger. |
| `.claude/skills/harness-integrations` | A symbolic link to the repo skill. Only agent discovery needs it. |

To fill these in after Option B:

```bash
git checkout 487cf18 -- ios/DesignSystem/Icons.xcassets ios/DesignSystem/IconLicenses \
  sources/ledger.json sources/patches/harness-agent-built-integrations.patch \
  .claude/skills/harness-integrations
```

### What is `agent-built-integrations-core.patch` for? Can I apply it alone?

It is the patch the PR recorded under `sources/patches/` for the vendored `desktop/` subtree. All 28 file diffs in it are under `desktop/`. It also contains carried-along desktop Creator and generation changes, and it contains **no host, protocol or iOS files** ([06 §2](06-clients-desktop-ios-protocol.md#2-integration-work-and-carried-along-work)). It also applies cleanly to `487cf18^1`, but on its own it gives you only the desktop half of the feature. Use the full PR diff for anything you want to run.

### Where should I start reading the code?

Follow the path of one request:

1. [host/src/integrations/context.mjs](../source/host/src/integrations/context.mjs): what the agent is told.
2. [host/src/workers/api.mjs](../source/host/src/workers/api.mjs): the broker operations (`integration.*`, `discovery`).
3. [host/src/integrations/definition.mjs](../source/host/src/integrations/definition.mjs): what a valid definition is.
4. [host/src/integrations/connections.mjs](../source/host/src/integrations/connections.mjs) and [mutations.mjs](../source/host/src/integrations/mutations.mjs): states, receipts, grants, continuation.
5. [host/src/integrations/execute.mjs](../source/host/src/integrations/execute.mjs): the three transports.
6. [desktop/src/features/connections/](../source/desktop/src/features/connections/ManagedConnections.tsx) and [ios/Features/PersonalWorkspace/](../source/ios/Features/PersonalWorkspace/WorkspaceIntegrations.swift): the two Integrations screens.

Then read the tests listed in [07 §2](07-testing-verification-delivery.md#2-new-and-changed-tests). Skip files that [08](08-file-index.md) marks as "Carried-along".

### How do I run only the integration tests?

See [07 §3](07-testing-verification-delivery.md#3-how-to-run-the-checks). Note that `managed-integrations.spec.ts` and the four iOS integration UI tests are **not** in the contract's gate lists, so run them by name ([07 §1.4](07-testing-verification-delivery.md#14-gaps-to-know-about)).

---

## 4. FAQ: how the feature behaves

### Why did "Exa works in Codex" not count as connected?

A key in a provider's own config file is invisible to Harness. There is no definition, no connection row and no grant, so the Integrations tab stays empty and other workers cannot use it. Since this PR, only a `connected` row (after a passing probe on the owning host) counts. The skill states it: "A CLI configuration edit alone does not register a Harness connection." See [01, "The evidence"](01-context-and-research.md#the-evidence) and [04 §11](04-connection-lifecycle.md#11-why-a-cli-only-configuration-no-longer-counts-as-connected).

### Why is a "CLI with an API key" the preferred route?

That was the user's second requirement. The host skill says: "Prefer an existing CLI with an API key when it provides the requested access with less setup." The key still goes through the Integrations tab. The CLI receives it only through `transport.credentialEnv` ([host SKILL.md](../source/host/skills/harness-integrations/SKILL.md), [03 §5](03-integration-definition.md#5-transports-http-mcp-cli)).

### Will a CLI use the login I already have on that machine (for example `gh auth login`)?

No. `executeCli()` gives the child process a fresh temporary directory as `HOME`, `GH_CONFIG_DIR`, `CODEX_HOME` and `CLAUDE_CONFIG_DIR`, and passes only `PATH`, `LANG` and the credential variable. A login stored in the user's real profile is not visible. The command must also be installed and on `PATH` on the owning host. See [04 §9](04-connection-lifecycle.md#9-cli-child-process-cleanup).

### Which machine owns a connection, and why does that matter?

The host where the worker runs. The key, the probe and every call stay on that host. Links carry its `hostId`. Both clients switch to the link's host before they open anything and do not fall back to another host, and the desktop also rejects a response whose rows carry a different `hostId`. This is the fix for the `127.0.0.1` callback problem in [01](01-context-and-research.md#the-oauth-callback-returned-to-127001). See [02 §4](02-architecture.md#4-which-host-owns-a-connection-and-why).

### Where is the key stored? Can it leak into chat or receipts?

In the owner vault, under `vaultRef` + `accountId` (headless: `owner/secrets.db`). Receipts store only a digest. Links accept exactly two query parameters, so they cannot carry a key. Agents never receive the key. See [02 §3](02-architecture.md#3-where-state-lives) and [04 §10](04-connection-lifecycle.md#10-credential-redaction).

### Who gives a worker the `broker` and `catalog.write` grants?

Agent profile setup in [mobile-profile.mjs](../source/host/src/mobile-profile.mjs) always adds `broker` and `browser`, and adds `catalog.write` only when the request has `catalogWrite: true`. On iOS that is the "Allow integration creation" toggle under **Advanced** in the agent editor. Without `catalog.write`, a worker cannot register or request integrations. See [05, grants table](05-agent-context-and-skill.md#grants-decide-which-tools-a-worker-gets).

### What happens if I retry a mutation?

| Situation | Result |
|---|---|
| Same `requestId`, same input, earlier call finished | The saved result is returned. No new probe. |
| Same `requestId`, different input | `conflict` "Integration request id collision". |
| Same `requestId`, earlier call stopped in `started` | `conflict` "Connection outcome is uncertain…". Read the status, then send a new `check` with a new id. |
| Same `requestId`, earlier call stopped after the probe (`probed`) | Recovers: activates and resumes without probing again, unless a newer key superseded it. |

Source: `IntegrationMutations.run()` in [mutations.mjs](../source/host/src/integrations/mutations.mjs). Full table: [04 §4](04-connection-lifecycle.md#4-durable-receipts-and-idempotent-retries).

### Is the GitHub integration done?

No. GitHub was left unconnected on purpose for the user's own acceptance test ("Connect GitHub from scratch", key entered only in Integrations). The GitHub definition in [03 §8.2](03-integration-definition.md#82-github-through-the-gh-cli) is an example, not a shipped integration. The test steps are in [07 §7](07-testing-verification-delivery.md#7-open-acceptance-test-connect-github-from-zero).

---

## 5. FAQ: changing the feature

### How do I change a definition that is already connected?

Register a new `revision`. Revisions are immutable ([03 §1](03-integration-definition.md#1-how-a-definition-is-submitted)). From reading the code (no test covers this):

- A connection is bound to one `integrationId` + `revision`, and `canExecute` matches the revision exactly. The new revision therefore needs a new `integration.request`.
- The new connection gets a new `accountId` (`connection-<uuid>`), which is a new key slot. The user enters the key again.
- `activate()` replaces the worker's reference to that integration id with the new revision. Grants for the old revision stay in the registry, because `activate()` only adds grants.

### Can I add OAuth, a new auth type or a new transport without touching Harness core?

No. That is outside what agents can do alone. The supported transports (`http`, `mcp`, `cli`) and auth types (`apiKey`, `bearer`) are fixed in [definition.mjs](../source/host/src/integrations/definition.mjs) and [execute.mjs](../source/host/src/integrations/execute.mjs), and advertised by `integrationContext()` in [context.mjs](../source/host/src/integrations/context.mjs). A new one needs changes in all three places, plus tests. The v4 plan keeps browser authorization only for cases that require it, and the existing Codex callback login stays a separate provider module ([02 §7](02-architecture.md#7-open-points)).

### Can I remove a definition or a connection row?

No action for this exists. The broker has no delete operation, and the `integrations` domain in [protocol/src/host-commands.mjs](../source/protocol/src/host-commands.mjs) has only `list`, `connect`, `check` and `disconnect`. `disconnect` keeps the row. The old Codex-only Exa entry was removed from the Codex config outside Harness.

### I edited the worker skill. Why do agents still see the old text?

[context.mjs](../source/host/src/integrations/context.mjs) reads `SKILL.md` once, when the module loads. Restart the host daemon. Desktop packaging copies `host/skills` into the worker runtime ([prepare-worker-runtime.mjs](../source/desktop/scripts/prepare-worker-runtime.mjs)), so a desktop build also needs a rebuild to ship the change.

### What must I keep true when I change this code?

These come from the approved plan and the tests that pin them ([04 §13](04-connection-lifecycle.md#13-guarantees-and-the-tests-that-prove-them), [05](05-agent-context-and-skill.md#tests-that-pin-this-behavior)). The first item is a design rule, not a test:

- No provider names in Harness core.
- Keys only in the vault: never in definitions, links, receipts, logs or chat.
- Only a passing probe on the owning host makes a row `connected`.
- Grants only for the requested operations.
- An exact retry never probes again. A crash never loses a continuation.
- A link or response for another host never acts on the selected host.
- Workers without `broker` get no integration tool text.

---

## 6. Known gaps and next steps

Every item below is stated in a linked doc or read directly from the linked source. None is a confirmed bug report.

### Open work

| Item | Detail | Source |
|---|---|---|
| GitHub from-zero acceptance test | Not run yet. It is the user's own end-to-end check. | [07 §7](07-testing-verification-delivery.md#7-open-acceptance-test-connect-github-from-zero) |
| CI never ran on PR #2 | An account billing block stopped CI. The merge relied on local checks and independent reviews. Run CI once it is available. | [07 §6](07-testing-verification-delivery.md#6-ci-billing-block-and-merge) |
| Gate lists miss new tests | `managed-integrations.spec.ts` is not in the `desktop-ui` gate. The iOS integration UI tests run only through `ios/scripts/test.sh`. Adding them to the contract is a small follow-up. | [07 §1.4](07-testing-verification-delivery.md#14-gaps-to-know-about) |
| OAuth or browser login | Not part of managed setup. Only `apiKey` and `bearer`. | [02 §7](02-architecture.md#7-open-points) |
| Remove definitions and connections | No delete action exists. | [protocol/src/host-commands.mjs](../source/protocol/src/host-commands.mjs) |

### Behaviour to know before you rely on it

| Item | Detail | Source |
|---|---|---|
| CLI errors always map to `unavailable` | The state mapping reads an HTTP status, which a CLI does not have. A bad CLI key shows as `unavailable`, not `expired`. | [04 §2](04-connection-lifecycle.md#2-state-machine) |
| Key replacement has no rollback | `storeSecret` overwrites the old key before the probe. A wrong replacement key removes a working one. | [04 §7](04-connection-lifecycle.md#7-key-replacement-and-expiry) |
| `disconnect` is partial | It removes the secret assignment and sets the state. Grants, the worker's integration reference and the vault value stay. | [04 §8](04-connection-lifecycle.md#8-disconnect) |
| One failed agent call blocks the connection | Any transport failure during normal use (including an HTTP output schema mismatch, which `executeHttp` reports inside the transport) moves a `connected` row to a failure state until the user acts. An MCP or CLI output schema mismatch fails the call but leaves the row `connected`. | [04 §14](04-connection-lifecycle.md#14-open-points-for-a-new-developer) |
| Single daemon per database | The `pending` set and `activations` map are in memory. | [04 §14](04-connection-lifecycle.md#14-open-points-for-a-new-developer) |
| Receipts are keyed by `request_id` only | Not by user. Clients use UUIDs, so collisions are unlikely. | [04 §14](04-connection-lifecycle.md#14-open-points-for-a-new-developer) |
| Advertised schema is looser than the validator | `discovery` returns a `definitionSchema` that omits some required fields. `definition.mjs` is the authority. | [03 §10](03-integration-definition.md#10-notes-and-uncertainties) |
| HTTP `GET` operations ignore input | Read from `executeHttp`. No test covers it. | [03 §10](03-integration-definition.md#10-notes-and-uncertainties) |
| `discovery` lists every command | Grants are enforced when a command is called, not by hiding it. | [05](05-agent-context-and-skill.md#open-points-and-uncertainties) |
| iOS integration links open the Agents tab | `navigate(to: .integrations(...))` falls into the `default` case. It is unclear whether this was intended. | [06 §10](06-clients-desktop-ios-protocol.md#10-notes-and-open-points) |
| Desktop shows fewer actions than the host returns | "Open this integration" is not rendered on the screen it would open. | [06 §10](06-clients-desktop-ios-protocol.md#10-notes-and-open-points) |
| Owner mode is not recorded | The headless VPS host and native MacBook host split comes from delivery notes, not code. | [02 §7](02-architecture.md#7-open-points) |
| Saving an agent profile rewrites integration grants | Read from [mobile-profile.mjs](../source/host/src/mobile-profile.mjs), not tested. On save, every `id@revision:` grant is dropped and replaced with **every** capability of each integration in the worker's config, not only the requested ones. For version 2 definitions, `canExecute` still limits execution to the connection's `operations`, so effective access should not widen. Legacy definitions rely on the grant alone. Worth a test. | [mobile-profile.mjs](../source/host/src/mobile-profile.mjs), [connections.mjs](../source/host/src/integrations/connections.mjs) |
| One user | Connection reads default to `userId` `"local"` (`row()` and `list()` in [connections.mjs](../source/host/src/integrations/connections.mjs)). Multi-user hosts would need a review of these defaults. | [connections.mjs](../source/host/src/integrations/connections.mjs) |

### Suggested next steps

1. Run the GitHub acceptance test ([07 §7](07-testing-verification-delivery.md#7-open-acceptance-test-connect-github-from-zero)) and record the result.
2. Run CI on `main` once billing is fixed.
3. Add `managed-integrations.spec.ts` and the iOS integration UI tests to the contract gates.
4. Decide the key-replacement policy: keep the old key until the new one passes its probe, or document the current behaviour in the UI.
5. Give CLI transports a way to report `expired` and `scopeDenied` (for example, exit-code mapping in the definition).
6. Add a test for the agent-profile grant rewrite, and decide whether it should keep operation-specific grants.
7. Add delete actions for definitions and connections, with the same receipt rules as the other mutations.
