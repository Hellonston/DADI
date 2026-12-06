# 08 · File index

This page lists every file in [`../source/`](../source/): 215 files, all added or modified by Harness PR #2 (merge commit `487cf18`). For each file it gives the status, a category and a one-line purpose. It also lists the three deleted files and the files that the snapshot leaves out.

## How to read this index

- **Status** comes from `git diff --name-status 487cf18^1 487cf18`. *Added* means the file is new in the PR. *Modified* means it existed before.
- **Category** tells you whether a file belongs to the integrations feature or was carried along:
  - **Integrations core**: host-side definitions, connections, receipts, execution, routing and the owner CLI.
  - **Agent context & skill**: what each worker receives (the `<harness_environment>` block, the skill, the packaged skill).
  - **Integrations UI**: desktop and iOS connection cards, the Integrations screen, `harness://` navigation links.
  - **Protocol**: wire contracts that carry integration commands (`host.command`, `host.read`, `workspace.*`).
  - **Tests**: tests and test support for the integrations feature, plus the verification contract.
  - **Carried-along: …**: work that was already deployed and had to be kept in the same PR. It is grouped by topic: mobile workspace, Codex login/models, teams, creator/generation, browser-watch, other. Tests for carried-along work use their topic's category, and their purpose starts with "Test:" or "UI test:".
- **Mixed files.** Some files contain both integration changes and carried-along changes. They are put under the category of their integration change, and the purpose ends with "(mixed)". Examples: [`daemon.mjs`](../source/host/src/daemon.mjs), [`workers/api.mjs`](../source/host/src/workers/api.mjs), [`harness-host.mjs`](../source/host/bin/harness-host.mjs), [`HarnessStore.swift`](../source/ios/App/HarnessStore.swift), [`RootView.swift`](../source/ios/App/RootView.swift).
- Categories were assigned by reading each file's diff, not from its name. One example: [`scheduler/runner.mjs`](../source/host/src/scheduler/runner.mjs) is *Integrations core*, because the PR exports `killGroup` from it for managed CLI cleanup.

Totals: **127 Added, 88 Modified.**

## Summary by category

| Category | Files |
|---|---:|
| Integrations core | 16 |
| Agent context & skill | 6 |
| Integrations UI | 20 |
| Protocol | 10 |
| Tests | 12 |
| Carried-along: mobile workspace | 78 |
| Carried-along: Codex login/models | 9 |
| Carried-along: teams | 7 |
| Carried-along: creator/generation | 42 |
| Carried-along: browser-watch | 10 |
| Carried-along: other | 5 |
| **Total** | **215** |

The integration feature itself (the first five rows) is **64 files**. The rest is carried-along work. If you are new, start with the *Integrations core* and *Agent context & skill* rows, then *Integrations UI*.

## Summary by area

| Area | Files | Added | Modified |
|---|---:|---:|---:|
| Repository agent files (`.agents/`) | 3 | 2 | 1 |
| Host: `host/src/integrations/` | 5 | 5 | 0 |
| Host: CLI and shipped skill | 2 | 1 | 1 |
| Host: other `host/src/` modules | 29 | 7 | 22 |
| Host: tests and test support | 17 | 15 | 2 |
| Desktop: native Rust (`desktop/src-tauri/`) | 10 | 2 | 8 |
| Desktop: packaging scripts | 1 | 0 | 1 |
| Desktop: React frontend (`desktop/src/`) | 11 | 5 | 6 |
| Desktop: tests and test support | 6 | 3 | 3 |
| Protocol (`protocol/`) | 24 | 11 | 13 |
| iOS: app shell (`ios/App/`) | 4 | 1 | 3 |
| iOS: core (`ios/Core/`) | 17 | 10 | 7 |
| iOS: personal workspace (`ios/Features/PersonalWorkspace/`) | 14 | 14 | 0 |
| iOS: other features (`ios/Features/`) | 39 | 31 | 8 |
| iOS: HarnessLink package | 3 | 1 | 2 |
| iOS: unit tests and fixtures (`ios/Tests/`) | 12 | 12 | 0 |
| iOS: UI tests (`ios/UITests/`) | 14 | 7 | 7 |
| iOS: project files and README | 4 | 0 | 4 |

## Files

### Repository agent files (`.agents/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`.agents/skills/harness-integrations/SKILL.md`](../source/.agents/skills/harness-integrations/SKILL.md) | Added | Agent context & skill | Repo-level developer skill: points to the worker skill, says where integration code lives (`host/src/integrations/`, `host/src/capabilities/`) and to check the contract journeys (copy in skill/harness-integrations). |
| [`.agents/skills/harness-integrations/references/t3-patterns.md`](../source/.agents/skills/harness-integrations/references/t3-patterns.md) | Added | Agent context & skill | T3 Code research notes: adapter-owned accounts, session-scoped app MCP endpoint, callbacks returned to the owning environment, and how Harness applies them. |
| [`.agents/verification.yaml`](../source/.agents/verification.yaml) | Modified | Tests | Verification contract. This PR adds `integrations_extension_approval` and the `agent-built-integrations` journey. |

### Host: `host/src/integrations/`

| File | Status | Category | Purpose |
|---|---|---|---|
| [`host/src/integrations/connections.mjs`](../source/host/src/integrations/connections.mjs) | Added | Integrations core | `IntegrationConnections`: connection rows, states, action links, key entry, probe, grants, continuation and restart recovery. |
| [`host/src/integrations/context.mjs`](../source/host/src/integrations/context.mjs) | Added | Agent context & skill | `agentIntegrationInstructions` (per-turn host context block) and `integrationContext` (broker `integration.context` result). |
| [`host/src/integrations/definition.mjs`](../source/host/src/integrations/definition.mjs) | Added | Integrations core | Version 2 definition validator and `integrationDefinitionSchema` for `http`, `mcp` and `cli` transports. |
| [`host/src/integrations/execute.mjs`](../source/host/src/integrations/execute.mjs) | Added | Integrations core | `executeManaged`: runs HTTP, remote MCP or managed CLI operations, maps errors to states, rejects credential echoes, kills CLI process groups. |
| [`host/src/integrations/mutations.mjs`](../source/host/src/integrations/mutations.mjs) | Added | Integrations core | `IntegrationMutations`: durable receipts (`integration_mutations`) with input digest and phases `started`/`probed`/`complete`. |

### Host: CLI and shipped skill

| File | Status | Category | Purpose |
|---|---|---|---|
| [`host/bin/harness-host.mjs`](../source/host/bin/harness-host.mjs) | Modified | Integrations core | Adds the `integration <list\|connect\|check\|disconnect>` owner command (JSON on stdin) and table-driven `workspace`/`team` owner commands (mixed). |
| [`host/skills/harness-integrations/SKILL.md`](../source/host/skills/harness-integrations/SKILL.md) | Added | Agent context & skill | Skill text shipped to workers and returned by `integration.context` (copy in skill/host-runtime/SKILL.md). |

### Host: other `host/src/` modules

| File | Status | Category | Purpose |
|---|---|---|---|
| [`host/src/browser/engine.d.ts`](../source/host/src/browser/engine.d.ts) | Modified | Carried-along: browser-watch | Types for `BrowserObservation` and `observe()`. |
| [`host/src/browser/engine.mjs`](../source/host/src/browser/engine.mjs) | Modified | Carried-along: browser-watch | Records browser activity and adds `observe()`, a JPEG frame read that does not take the input lease. |
| [`host/src/browser/owner.mjs`](../source/host/src/browser/owner.mjs) | Modified | Carried-along: browser-watch | Adds the owner `watch` action and a clear retryable error when the browser cannot open. |
| [`host/src/capabilities/catalog.mjs`](../source/host/src/capabilities/catalog.mjs) | Modified | Integrations core | Validates definitions through `integrations/definition.mjs` and sends version 2 definitions to `executeManaged`. |
| [`host/src/capabilities/transport.mjs`](../source/host/src/capabilities/transport.mjs) | Modified | Integrations core | Splits out `requestIntegration` (origin-checked HTTP with streaming completion) so HTTP and MCP share one client. |
| [`host/src/capabilities/validation.mjs`](../source/host/src/capabilities/validation.mjs) | Modified | Integrations core | Renames the version 1 validator to `httpIntegration` and keeps `integration` as an alias. |
| [`host/src/client/api.mjs`](../source/host/src/client/api.mjs) | Modified | Integrations core | Maps `/api/integrations/*` to the `integrations` client group. |
| [`host/src/control.mjs`](../source/host/src/control.mjs) | Modified | Integrations core | Mounts `integrationApi` on the control server and adds `/api/host/status`. |
| [`host/src/daemon.mjs`](../source/host/src/daemon.mjs) | Modified | Integrations core | Wires `IntegrationConnections`, host ID into broker and executor, `/api/integrations/` owner API; also wires mobile workspace, Codex login and models (mixed). |
| [`host/src/generation-submit.mjs`](../source/host/src/generation-submit.mjs) | Modified | Carried-along: creator/generation | Forwards `handoffId` and `submissionId` and drops the old catalog `sample` sentinel. |
| [`host/src/host-commands.mjs`](../source/host/src/host-commands.mjs) | Modified | Integrations core | Adds the `integrations` domain to `host.command`/`host.read`, calling `ownerRequest` with a request ID. |
| [`host/src/mobile-creator.mjs`](../source/host/src/mobile-creator.mjs) | Added | Carried-along: creator/generation | Phone Creator actions forwarded to the desktop owner with project-scoped uploads and stable version receipts. |
| [`host/src/mobile-profile.mjs`](../source/host/src/mobile-profile.mjs) | Added | Carried-along: mobile workspace | `saveMobileProfile`: phone agent profile create/configure with workspace and grant assignment. |
| [`host/src/mobile-schedules.mjs`](../source/host/src/mobile-schedules.mjs) | Added | Carried-along: mobile workspace | Phone schedule list/save/pause/resume/remove/run for personal agents. |
| [`host/src/mobile-workspace.mjs`](../source/host/src/mobile-workspace.mjs) | Added | Carried-along: mobile workspace | `createMobileWorkspace`: dispatcher for `workspace.read`/`workspace.mutate` actions, including `integrations.*` forwarded to `IntegrationConnections`. |
| [`host/src/providers/codex-login.mjs`](../source/host/src/providers/codex-login.mjs) | Added | Carried-along: Codex login/models | `CodexLogin`: phone-started Codex CLI login with a validated callback and private account binding. |
| [`host/src/providers/codex-models.mjs`](../source/host/src/providers/codex-models.mjs) | Added | Carried-along: Codex login/models | Codex model discovery per registered account, with coalesced reads. |
| [`host/src/providers/durable-workers.mjs`](../source/host/src/providers/durable-workers.mjs) | Modified | Carried-along: Codex login/models | `createSession` accepts a chosen provider, account and model `target`. |
| [`host/src/rpc.mjs`](../source/host/src/rpc.mjs) | Modified | Carried-along: mobile workspace | Adds `workspace.read`/`workspace.mutate` Link methods and rechecks device pairing and scope before each request. |
| [`host/src/scheduler/runner.mjs`](../source/host/src/scheduler/runner.mjs) | Modified | Integrations core | Exports `killGroup` and makes it awaitable, so managed CLI runs can stop child processes. |
| [`host/src/workers/api.mjs`](../source/host/src/workers/api.mjs) | Modified | Integrations core | Run broker adds `integration.context`, `integration.request`, `integration.status`, operation-level grant checks, the version 2 definition schema; also workspace and team routes (mixed). |
| [`host/src/workers/headless-owner.mjs`](../source/host/src/workers/headless-owner.mjs) | Modified | Carried-along: Codex login/models | Tolerates a missing account file and adds `modelAccounts` (default Codex/Claude config folders). |
| [`host/src/workers/native-adapter.mjs`](../source/host/src/workers/native-adapter.mjs) | Modified | Carried-along: mobile workspace | Creates a private workspace for unbound Inbox agents with a clear help message on failure; adds `modelAccounts`. |
| [`host/src/workers/owner-api.mjs`](../source/host/src/workers/owner-api.mjs) | Modified | Integrations core | `createOwnerApi` takes a path prefix so the same owner API can serve `/api/integrations/`. |
| [`host/src/workers/platform.mjs`](../source/host/src/workers/platform.mjs) | Modified | Carried-along: teams | Creates and recovers `TeamRuntime` with the worker platform. |
| [`host/src/workers/provider-executor.mjs`](../source/host/src/workers/provider-executor.mjs) | Modified | Agent context & skill | Adds the per-turn `<harness_environment>` block and grant-limited broker instructions to each worker prompt. |
| [`host/src/workers/runtime.mjs`](../source/host/src/workers/runtime.mjs) | Modified | Carried-along: mobile workspace | Adds worker `remove` and turns workspace setup failures into a blocked run with a help message. |
| [`host/src/workers/store.mjs`](../source/host/src/workers/store.mjs) | Modified | Carried-along: mobile workspace | Soft-removes workers with a receipt, cancels their runs and stores `workspace_setup` notices. |
| [`host/src/workers/teams.mjs`](../source/host/src/workers/teams.mjs) | Added | Carried-along: teams | `TeamRuntime`: teams, team turns and member dispatch with restart recovery. |

### Host: tests and test support

| File | Status | Category | Purpose |
|---|---|---|---|
| [`host/test-support/device-link.mjs`](../source/host/test-support/device-link.mjs) | Added | Carried-along: mobile workspace | Test helper `DeviceLink`: a paired encrypted Link client for end-to-end tests. |
| [`host/test/browser-watch.test.mjs`](../source/host/test/browser-watch.test.mjs) | Added | Carried-along: browser-watch | Test: watch follows an agent across runs without the input lease; a failed open stays retryable. |
| [`host/test/codex-login.test.mjs`](../source/host/test/codex-login.test.mjs) | Added | Carried-along: Codex login/models | Test: Codex login sessions, callback validation, cancellation, expiry and account restore. |
| [`host/test/generations.test.mjs`](../source/host/test/generations.test.mjs) | Modified | Carried-along: creator/generation | Test: adds a scope recheck before a cached `generation.select` result is returned. |
| [`host/test/integration-connections.test.mjs`](../source/host/test/integration-connections.test.mjs) | Added | Tests | Main feature test: unknown definition, key request, resume, restart, revoke, MCP, CLI, parallel grants, crash recovery, receipt replay. |
| [`host/test/link.e2e.test.mjs`](../source/host/test/link.e2e.test.mjs) | Modified | Carried-along: mobile workspace | Test: Link pairing end to end, refactored to use the shared `DeviceLink` helper. |
| [`host/test/mobile-creator.test.mjs`](../source/host/test/mobile-creator.test.mjs) | Added | Carried-along: creator/generation | Test: Creator resolves only project-owned uploads and forwards a stable version receipt. |
| [`host/test/mobile-profile-cloud.test.mjs`](../source/host/test/mobile-profile-cloud.test.mjs) | Added | Carried-along: mobile workspace | Test: phone profile edits keep or reject workspaces correctly across restarts. |
| [`host/test/mobile-workspace.test.mjs`](../source/host/test/mobile-workspace.test.mjs) | Added | Carried-along: mobile workspace | Test: phone agents, teams, schedules, revoked devices; one case checks `integrations.*` never returns the key. |
| [`host/test/provider-models.test.mjs`](../source/host/test/provider-models.test.mjs) | Added | Carried-along: Codex login/models | Test: model discovery, coalescing, chosen account sessions, retry after a failed catalog read. |
| [`host/test/teams-owner-api.test.mjs`](../source/host/test/teams-owner-api.test.mjs) | Added | Carried-along: teams | Test: owner API and CLI create teams and reject forged identity. |
| [`host/test/teams.test.mjs`](../source/host/test/teams.test.mjs) | Added | Carried-along: teams | Test: team message dispatch, pause, membership edits, archive, uncertain delivery. |
| [`host/test/worker-broker-prompt.test.mjs`](../source/host/test/worker-broker-prompt.test.mjs) | Added | Tests | Test: each turn replaces stale broker instructions; only granted workers get platform tools and the context block. |
| [`host/test/workers-codex-conversation.test.mjs`](../source/host/test/workers-codex-conversation.test.mjs) | Added | Carried-along: other | Test: Codex follow-up turns resume native context after host reopen. |
| [`host/test/workers-lifecycle.test.mjs`](../source/host/test/workers-lifecycle.test.mjs) | Added | Carried-along: mobile workspace | Test: private workspace creation, workspace failure help, revoked workspace, agent removal. |
| [`host/test/workspace-link.e2e.test.mjs`](../source/host/test/workspace-link.e2e.test.mjs) | Added | Carried-along: teams | Test: encrypted Link serves live Teams and rechecks paired scope before replay. |
| [`host/test/workspace-owner-api.test.mjs`](../source/host/test/workspace-owner-api.test.mjs) | Added | Carried-along: mobile workspace | Test: host CLI exposes typed workspace actions and requires mutation receipts. |

### Desktop: native Rust (`desktop/src-tauri/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`desktop/src-tauri/src/control.rs`](../source/desktop/src-tauri/src/control.rs) | Modified | Carried-along: creator/generation | Routes `generation.catalog`, `generation.prepare` and `generation.start` control actions to the new generation link handler. |
| [`desktop/src-tauri/src/creative/generation/engine.rs`](../source/desktop/src-tauri/src/creative/generation/engine.rs) | Modified | Carried-along: creator/generation | Adds `start_confirmed`, which refuses to queue a job when the estimate changed since preparation. |
| [`desktop/src-tauri/src/creative/generation/link.rs`](../source/desktop/src-tauri/src/creative/generation/link.rs) | Added | Carried-along: creator/generation | New Link-facing generation handler: catalog, prepare and confirmed start with request receipts and handoff references. |
| [`desktop/src-tauri/src/creative/generation/mod.rs`](../source/desktop/src-tauri/src/creative/generation/mod.rs) | Modified | Carried-along: creator/generation | Registers the `link` module. |
| [`desktop/src-tauri/src/creative/generation/types.rs`](../source/desktop/src-tauri/src/creative/generation/types.rs) | Modified | Carried-along: creator/generation | Makes `JobRequest` serializable so prepared requests can be stored and compared. |
| [`desktop/src-tauri/src/creative/handoff.rs`](../source/desktop/src-tauri/src/creative/handoff.rs) | Modified | Carried-along: creator/generation | Adds `create_with_request`: a request ID gives a deterministic handoff ID and an exact retry returns the stored package. |
| [`desktop/src-tauri/src/worker_host/creator_owner.rs`](../source/desktop/src-tauri/src/worker_host/creator_owner.rs) | Added | Carried-along: creator/generation | New owner-CLI `creator` action (assets, import, briefs, handoffs) for the phone Creator workspace. |
| [`desktop/src-tauri/src/worker_host/mod.rs`](../source/desktop/src-tauri/src/worker_host/mod.rs) | Modified | Carried-along: creator/generation | Registers the `creator_owner` module. |
| [`desktop/src-tauri/src/worker_host/owner_cli.rs`](../source/desktop/src-tauri/src/worker_host/owner_cli.rs) | Modified | Carried-along: creator/generation | Adds the `creator` action to owner discovery and dispatch. |
| [`desktop/src-tauri/src/worker_host/request.rs`](../source/desktop/src-tauri/src/worker_host/request.rs) | Modified | Integrations core | Native routing: maps `integrations.list/connect/check/disconnect` to `POST /api/integrations/<action>` on the host. |

### Desktop: packaging scripts

| File | Status | Category | Purpose |
|---|---|---|---|
| [`desktop/scripts/prepare-worker-runtime.mjs`](../source/desktop/scripts/prepare-worker-runtime.mjs) | Modified | Agent context & skill | Copies `host/skills` into the bundled worker runtime so the packaged Mac app ships the integration skill to workers. |

### Desktop: React frontend (`desktop/src/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`desktop/src/app/App.tsx`](../source/desktop/src/app/App.tsx) | Modified | Integrations UI | Handles `harness://` integration links: selects the owning host, opens Inbox on the Integrations or Messages view, shows link errors. |
| [`desktop/src/features/connections/Integrations.tsx`](../source/desktop/src/features/connections/Integrations.tsx) | Modified | Integrations UI | Integrations tab: renders managed connections above the catalog, treats `http`/`mcp`/`cli` drivers as executable, hides catalog rows that have a managed connection. |
| [`desktop/src/features/connections/ManagedConnections.tsx`](../source/desktop/src/features/connections/ManagedConnections.tsx) | Added | Integrations UI | Connection cards: state text, required access, "Create your key" link, protected key field, Connect/Check/Disconnect buttons, "Continue with your agent" link. |
| [`desktop/src/features/connections/managed.ts`](../source/desktop/src/features/connections/managed.ts) | Added | Integrations UI | Types and IPC calls for `integrations.list/connect/check/disconnect` with request IDs and the expected host. |
| [`desktop/src/features/connections/markdownLinks.ts`](../source/desktop/src/features/connections/markdownLinks.ts) | Added | Integrations UI | Rehype plugin and href mapping that keep `harness://` links clickable in agent Markdown. |
| [`desktop/src/features/connections/navigation.ts`](../source/desktop/src/features/connections/navigation.ts) | Added | Integrations UI | `selectIntegrationHost` and `useIntegrationNavigation`: intercepts `harness:` link clicks and switches to the owning host. |
| [`desktop/src/features/connections/navigationTarget.ts`](../source/desktop/src/features/connections/navigationTarget.ts) | Added | Integrations UI | `parseIntegrationLink`: strict parser for `harness://integration` and `harness://agent` links. |
| [`desktop/src/features/personal-inbox/InboxEntry.tsx`](../source/desktop/src/features/personal-inbox/InboxEntry.tsx) | Modified | Integrations UI | Widens `requestedView` to carry `messages`, `connectionId` and `workerId` from a navigation link. |
| [`desktop/src/features/personal-inbox/WorkerInbox.tsx`](../source/desktop/src/features/personal-inbox/WorkerInbox.tsx) | Modified | Integrations UI | Selects the linked agent or connection and renders assistant messages with `AgentMarkdown`, so action bullets become links. |
| [`desktop/src/features/sessions/ui/AgentMarkdown.tsx`](../source/desktop/src/features/sessions/ui/AgentMarkdown.tsx) | Modified | Integrations UI | Adds the `harnessMarkdownLinks` plugin and `appMarkdownHref` so sanitizing keeps app links. |
| [`desktop/src/platform/tauri/workerHost.ts`](../source/desktop/src/platform/tauri/workerHost.ts) | Modified | Integrations UI | Widens the catalog `driver` type to `native`, `http`, `mcp` and `cli`. |

### Desktop: tests and test support

| File | Status | Category | Purpose |
|---|---|---|---|
| [`desktop/src/features/connections/Integrations.test.tsx`](../source/desktop/src/features/connections/Integrations.test.tsx) | Modified | Tests | Adds a check that a CLI or MCP connection with a matching catalog definition shows one "Connected" row, not a duplicate. |
| [`desktop/src/features/connections/ManagedConnections.test.tsx`](../source/desktop/src/features/connections/ManagedConnections.test.tsx) | Added | Tests | Checks the key request on the selected host, the action links, the password field and that the field clears after submit. |
| [`desktop/src/features/connections/navigation.test.ts`](../source/desktop/src/features/connections/navigation.test.ts) | Added | Tests | Checks that integration links keep host and target together and reject duplicates, secrets and other destinations. |
| [`desktop/src/features/sessions/ui/AgentMarkdown.test.ts`](../source/desktop/src/features/sessions/ui/AgentMarkdown.test.ts) | Modified | Tests | Checks that integration action bullets render as clickable `harness://` links. |
| [`desktop/src/test-support/ipcMocks.ts`](../source/desktop/src/test-support/ipcMocks.ts) | Modified | Tests | Browser test IPC mock returns an empty list for `integrations.list`. |
| [`desktop/tests/ui/managed-integrations.spec.ts`](../source/desktop/tests/ui/managed-integrations.spec.ts) | Added | Tests | Headless WebKit journey: agent-created connection asks for a protected key, shows host links, connects and never shows the key. |

### Protocol (`protocol/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`protocol/bin/link-client.mjs`](../source/protocol/bin/link-client.mjs) | Modified | Carried-along: creator/generation | Link CLI: `generation.catalog/prepare/start` commands and a required `--idem` for mutations. |
| [`protocol/schema/envelope.schema.json`](../source/protocol/schema/envelope.schema.json) | Modified | Protocol | Generated envelope schema; grows with the workspace and integration methods. |
| [`protocol/schema/methods/generation.catalog.result.schema.json`](../source/protocol/schema/methods/generation.catalog.result.schema.json) | Modified | Carried-along: creator/generation | Drops the required `sample` field. |
| [`protocol/schema/methods/generation.prepare.params.schema.json`](../source/protocol/schema/methods/generation.prepare.params.schema.json) | Modified | Carried-along: creator/generation | Adds optional `handoffId`. |
| [`protocol/schema/methods/generation.start.params.schema.json`](../source/protocol/schema/methods/generation.start.params.schema.json) | Modified | Carried-along: creator/generation | Adds `handoffId` and `submissionId`. |
| [`protocol/schema/methods/host.command.params.schema.json`](../source/protocol/schema/methods/host.command.params.schema.json) | Modified | Protocol | Adds `integrations` `connect`, `check` and `disconnect` commands. |
| [`protocol/schema/methods/host.read.params.schema.json`](../source/protocol/schema/methods/host.read.params.schema.json) | Modified | Protocol | Adds the `integrations` `list` read. |
| [`protocol/schema/methods/workspace.mutate.params.schema.json`](../source/protocol/schema/methods/workspace.mutate.params.schema.json) | Added | Protocol | Generated params schema for `workspace.mutate` (includes `integrations.*` mutations). |
| [`protocol/schema/methods/workspace.mutate.result.schema.json`](../source/protocol/schema/methods/workspace.mutate.result.schema.json) | Added | Protocol | Generated result schema for `workspace.mutate`. |
| [`protocol/schema/methods/workspace.read.params.schema.json`](../source/protocol/schema/methods/workspace.read.params.schema.json) | Added | Protocol | Generated params schema for `workspace.read` (includes `integrations.list`). |
| [`protocol/schema/methods/workspace.read.result.schema.json`](../source/protocol/schema/methods/workspace.read.result.schema.json) | Added | Protocol | Generated result schema for `workspace.read`. |
| [`protocol/src/browser-observation.mjs`](../source/protocol/src/browser-observation.mjs) | Added | Carried-along: browser-watch | `BROWSER_OBSERVATION_SCHEMA` shared by host and phone. |
| [`protocol/src/host-commands.mjs`](../source/protocol/src/host-commands.mjs) | Modified | Protocol | Declares the `integrations` host commands: `list`, `connect` (with `secret`), `check`, `disconnect`. |
| [`protocol/src/methods.mjs`](../source/protocol/src/methods.mjs) | Modified | Protocol | Adds `WORKSPACE_METHODS`, generation receipt fields and the capabilities `personal.models.v1`, `personal.inbox.v1`, `creator.workspace.v1` (mixed). |
| [`protocol/src/provider-models.mjs`](../source/protocol/src/provider-models.mjs) | Added | Carried-along: Codex login/models | Model target schema and live chat actions. |
| [`protocol/src/provider-setup.mjs`](../source/protocol/src/provider-setup.mjs) | Added | Carried-along: Codex login/models | Provider setup (Codex login) workspace actions. |
| [`protocol/src/teams.mjs`](../source/protocol/src/teams.mjs) | Added | Carried-along: teams | `TEAM_ACTIONS` and `TEAM_OWNER_ACTIONS` contracts. |
| [`protocol/src/workspace.mjs`](../source/protocol/src/workspace.mjs) | Added | Protocol | `WORKSPACE_ACTIONS`: the phone's typed action table, with `integrations.*` built from the host commands, plus agents, teams, schedules, browser and Creator. |
| [`protocol/test-support/fixtures.mjs`](../source/protocol/test-support/fixtures.mjs) | Modified | Carried-along: other | Schema fixture generator handles union `type` arrays. |
| [`protocol/test/pairing-envelope-backoff.test.mjs`](../source/protocol/test/pairing-envelope-backoff.test.mjs) | Modified | Carried-along: mobile workspace | Test: updated method and capability counts (50 methods, 24 capabilities). |
| [`protocol/test/relay-adapter.test.mjs`](../source/protocol/test/relay-adapter.test.mjs) | Modified | Carried-along: creator/generation | Test: generation CLI requires a reusable `--idem` receipt. |
| [`protocol/test/schema.test.mjs`](../source/protocol/test/schema.test.mjs) | Modified | Carried-along: mobile workspace | Test: maps `workspace.read`/`workspace.mutate` to `personal.inbox.v1`. |
| [`protocol/test/workspace.test.mjs`](../source/protocol/test/workspace.test.mjs) | Added | Carried-along: mobile workspace | Test: workspace outputs match the phone contract; identity injection and misplaced mutations are rejected. |
| [`protocol/vectors/workspace.json`](../source/protocol/vectors/workspace.json) | Added | Carried-along: mobile workspace | Shared wire vector for workspace results. |

### iOS: app shell (`ios/App/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`ios/App/HarnessStore.swift`](../source/ios/App/HarnessStore.swift) | Modified | Integrations UI | Opens `harness://integration` and `harness://agent` links on the right host; also adds `PersonalWorkspaceStore` and per-suite workspaces (mixed). |
| [`ios/App/RootView.swift`](../source/ios/App/RootView.swift) | Modified | Integrations UI | Route table: `.integrations(connectionId:)` and the Integrations zone always open `WorkspaceIntegrationsView`; also the new suite layout (mixed). |
| [`ios/App/SuiteHeader.swift`](../source/ios/App/SuiteHeader.swift) | Added | Carried-along: mobile workspace | Root header with suite selector and Settings icon. |
| [`ios/App/WorkspaceState.swift`](../source/ios/App/WorkspaceState.swift) | Modified | Integrations UI | Adds `HarnessRoute.integrations(connectionId:)` and other workspace routes, plus per-destination navigation paths (mixed). |

### iOS: core (`ios/Core/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`ios/Core/Link/DemoLinkClient+GenerationSubmission.swift`](../source/ios/Core/Link/DemoLinkClient+GenerationSubmission.swift) | Added | Carried-along: creator/generation | Demo client fixture for generation catalog, prepare and start. |
| [`ios/Core/Link/DemoLinkClient+Workspace.swift`](../source/ios/Core/Link/DemoLinkClient+Workspace.swift) | Added | Carried-along: mobile workspace | Demo client workspace fixture, including fake `integrations.list/connect/check/disconnect`. |
| [`ios/Core/Link/DemoLinkClient.swift`](../source/ios/Core/Link/DemoLinkClient.swift) | Modified | Carried-along: mobile workspace | Demo client: workspace capabilities and fixture delays used by UI tests (the delayed hello backs a catalog test). |
| [`ios/Core/Link/LinkClient+Defaults.swift`](../source/ios/Core/Link/LinkClient+Defaults.swift) | Modified | Carried-along: mobile workspace | Default implementations for the new transport protocols. |
| [`ios/Core/Link/LinkClient.swift`](../source/ios/Core/Link/LinkClient.swift) | Modified | Carried-along: mobile workspace | `LinkClient` now also conforms to `WorkspaceTransport` and `GenerationSubmissionTransport`. |
| [`ios/Core/Link/LiveLinkClient+GenerationSubmission.swift`](../source/ios/Core/Link/LiveLinkClient+GenerationSubmission.swift) | Added | Carried-along: creator/generation | Live Link calls for generation catalog, prepare and start. |
| [`ios/Core/Link/LiveLinkClient+Workspace.swift`](../source/ios/Core/Link/LiveLinkClient+Workspace.swift) | Added | Carried-along: mobile workspace | Live Link calls for `workspace.read` and `workspace.mutate`. |
| [`ios/Core/Link/LiveLinkClient.swift`](../source/ios/Core/Link/LiveLinkClient.swift) | Modified | Carried-along: mobile workspace | Makes `call` internal so the workspace and generation extensions can use it. |
| [`ios/Core/Model/GenerationSubmission.swift`](../source/ios/Core/Model/GenerationSubmission.swift) | Added | Carried-along: creator/generation | Models for generation submission request, catalog and preparation. |
| [`ios/Core/Model/IntegrationNavigation.swift`](../source/ios/Core/Model/IntegrationNavigation.swift) | Added | Integrations UI | Strict parser for `harness://integration` and `harness://agent` links (host plus connection or agent). |
| [`ios/Core/Model/ManagedIntegration.swift`](../source/ios/Core/Model/ManagedIntegration.swift) | Added | Integrations UI | `ManagedIntegration` connection model and list/action responses. |
| [`ios/Core/Store/AgentBrowserStore.swift`](../source/ios/Core/Store/AgentBrowserStore.swift) | Added | Carried-along: browser-watch | Polls `browser.watch` and handles take-control and return. |
| [`ios/Core/Store/AssetUploadStore.swift`](../source/ios/Core/Store/AssetUploadStore.swift) | Modified | Carried-along: creator/generation | Adds `AssetUploadUse` so Creator imports and versions use their own upload queue. |
| [`ios/Core/Store/CreativeStore.swift`](../source/ios/Core/Store/CreativeStore.swift) | Modified | Carried-along: creator/generation | Adds `generationHandoffs` for Creator handoffs into generation. |
| [`ios/Core/Store/GenerationSubmissionStore.swift`](../source/ios/Core/Store/GenerationSubmissionStore.swift) | Added | Carried-along: creator/generation | Prepare/confirm/start flow with stable submission receipts. |
| [`ios/Core/Store/StudioStore.swift`](../source/ios/Core/Store/StudioStore.swift) | Modified | Carried-along: mobile workspace | Per-session chat history state, refresh on session change, launch drafts and scroll anchors. |
| [`ios/Core/Store/VerifiedAssetFile.swift`](../source/ios/Core/Store/VerifiedAssetFile.swift) | Added | Carried-along: creator/generation | Downloads an asset and checks its SHA-256 before use. |

### iOS: personal workspace (`ios/Features/PersonalWorkspace/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`ios/Features/PersonalWorkspace/ManagedIntegrationSections.swift`](../source/ios/Features/PersonalWorkspace/ManagedIntegrationSections.swift) | Added | Integrations UI | iOS connection cards: state, required access, `SecureField` key entry, Connect/Check/Disconnect, "Continue with your agent". |
| [`ios/Features/PersonalWorkspace/PersonalWorkspaceStore.swift`](../source/ios/Features/PersonalWorkspace/PersonalWorkspaceStore.swift) | Added | Carried-along: mobile workspace | Store for live agents, teams, schedules, skills and catalog integrations over Link, with a cache. |
| [`ios/Features/PersonalWorkspace/WorkspaceAgentEditor.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceAgentEditor.swift) | Added | Carried-along: mobile workspace | Live agent profile editor: model, workspace, skill and integration selection, and the "Allow integration creation" toggle. |
| [`ios/Features/PersonalWorkspace/WorkspaceBrowserView.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceBrowserView.swift) | Added | Carried-along: browser-watch | Wrapper that opens the agent browser from the workspace. |
| [`ios/Features/PersonalWorkspace/WorkspaceCatalogView.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceCatalogView.swift) | Added | Carried-along: mobile workspace | Skills and integrations catalog with skill and credential editors. |
| [`ios/Features/PersonalWorkspace/WorkspaceChatView.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceChatView.swift) | Added | Carried-along: mobile workspace | Live agent and team chat screen. |
| [`ios/Features/PersonalWorkspace/WorkspaceConversationStore.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceConversationStore.swift) | Added | Carried-along: mobile workspace | Conversation cache and polling for live chats. |
| [`ios/Features/PersonalWorkspace/WorkspaceInboxView.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceInboxView.swift) | Added | Carried-along: mobile workspace | Live Inbox list, plus `WorkspaceConnectionView` shown when no computer with live Inbox is paired. |
| [`ios/Features/PersonalWorkspace/WorkspaceIntegrations.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceIntegrations.swift) | Added | Integrations UI | Catalog rows from the bundled seed plus installed items, status mapping and a bounded troubleshooting prompt. |
| [`ios/Features/PersonalWorkspace/WorkspaceIntegrationsView.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceIntegrationsView.swift) | Added | Integrations UI | Canonical iOS Integrations screen: managed connections plus catalog; stays visible without pairing. |
| [`ios/Features/PersonalWorkspace/WorkspaceModelPicker.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceModelPicker.swift) | Added | Carried-along: Codex login/models | Model picker for live agents. |
| [`ios/Features/PersonalWorkspace/WorkspaceModels.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceModels.swift) | Added | Carried-along: mobile workspace | Codable models for workspace agents, targets, appearance and grants. |
| [`ios/Features/PersonalWorkspace/WorkspaceScheduleEditor.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceScheduleEditor.swift) | Added | Carried-along: mobile workspace | Schedule editor for personal agents. |
| [`ios/Features/PersonalWorkspace/WorkspaceTeamEditor.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceTeamEditor.swift) | Added | Carried-along: teams | Team editor (members). |

### iOS: other features (`ios/Features/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`ios/Features/Browser/AgentBrowserView.swift`](../source/ios/Features/Browser/AgentBrowserView.swift) | Added | Carried-along: browser-watch | Watch view for the agent browser with take-control and return. |
| [`ios/Features/Chat/AgentAvatar.swift`](../source/ios/Features/Chat/AgentAvatar.swift) | Added | Carried-along: mobile workspace | Agent avatar view (shape, color, image). |
| [`ios/Features/Chat/ChatBrowserButton.swift`](../source/ios/Features/Chat/ChatBrowserButton.swift) | Added | Carried-along: browser-watch | "Open agent browser" button in chat. |
| [`ios/Features/Chat/ChatComposer.swift`](../source/ios/Features/Chat/ChatComposer.swift) | Added | Carried-along: mobile workspace | Native chat composer. |
| [`ios/Features/Chat/ChatHistoryState.swift`](../source/ios/Features/Chat/ChatHistoryState.swift) | Added | Carried-along: mobile workspace | Loading, loaded and failed states for chat history. |
| [`ios/Features/Chat/ChatIdentity.swift`](../source/ios/Features/Chat/ChatIdentity.swift) | Added | Carried-along: mobile workspace | Chat identity and entry models. |
| [`ios/Features/Chat/ChatLoadingView.swift`](../source/ios/Features/Chat/ChatLoadingView.swift) | Added | Carried-along: mobile workspace | Chat loading placeholder. |
| [`ios/Features/Chat/ChatTranscript.swift`](../source/ios/Features/Chat/ChatTranscript.swift) | Added | Carried-along: mobile workspace | Message transcript view. |
| [`ios/Features/Chat/SessionConversationView.swift`](../source/ios/Features/Chat/SessionConversationView.swift) | Added | Carried-along: mobile workspace | Conversation screen for project sessions. |
| [`ios/Features/Creator/CreatorBriefView.swift`](../source/ios/Features/Creator/CreatorBriefView.swift) | Added | Carried-along: creator/generation | Creator brief list and detail. |
| [`ios/Features/Creator/CreatorCaption.swift`](../source/ios/Features/Creator/CreatorCaption.swift) | Added | Carried-along: creator/generation | Timed caption model and validation. |
| [`ios/Features/Creator/CreatorHandoffView.swift`](../source/ios/Features/Creator/CreatorHandoffView.swift) | Added | Carried-along: creator/generation | Creator handoff list and detail. |
| [`ios/Features/Creator/CreatorMediaEditor.swift`](../source/ios/Features/Creator/CreatorMediaEditor.swift) | Added | Carried-along: creator/generation | Native image, text, audio and video edit screen. |
| [`ios/Features/Creator/CreatorMediaThumbnail.swift`](../source/ios/Features/Creator/CreatorMediaThumbnail.swift) | Added | Carried-along: creator/generation | Cached media thumbnails. |
| [`ios/Features/Creator/CreatorMediaTransform.swift`](../source/ios/Features/Creator/CreatorMediaTransform.swift) | Added | Carried-along: creator/generation | Image and time edit transforms. |
| [`ios/Features/Creator/CreatorVideoExport.swift`](../source/ios/Features/Creator/CreatorVideoExport.swift) | Added | Carried-along: creator/generation | Portrait video export. |
| [`ios/Features/Creator/CreatorWorkspaceView.swift`](../source/ios/Features/Creator/CreatorWorkspaceView.swift) | Added | Carried-along: creator/generation | Creator workspace screen. |
| [`ios/Features/Creator/PreparedGenerationForm.swift`](../source/ios/Features/Creator/PreparedGenerationForm.swift) | Added | Carried-along: creator/generation | Prepared generation form with estimate confirmation. |
| [`ios/Features/Inbox/InboxAgentEditor.swift`](../source/ios/Features/Inbox/InboxAgentEditor.swift) | Added | Carried-along: mobile workspace | Agent and team editors for the local Inbox. |
| [`ios/Features/Inbox/InboxAutomation.swift`](../source/ios/Features/Inbox/InboxAutomation.swift) | Added | Carried-along: mobile workspace | Inbox automation model. |
| [`ios/Features/Inbox/InboxConversationView.swift`](../source/ios/Features/Inbox/InboxConversationView.swift) | Added | Carried-along: mobile workspace | Inbox conversation screen. |
| [`ios/Features/Inbox/InboxCreationView.swift`](../source/ios/Features/Inbox/InboxCreationView.swift) | Added | Carried-along: mobile workspace | Sheet to create an agent, team or automation. |
| [`ios/Features/Inbox/InboxSamples.swift`](../source/ios/Features/Inbox/InboxSamples.swift) | Added | Carried-along: mobile workspace | Sample Inbox data. |
| [`ios/Features/Inbox/InboxStore.swift`](../source/ios/Features/Inbox/InboxStore.swift) | Added | Carried-along: mobile workspace | Local Inbox store for agents, messages and conversations. |
| [`ios/Features/Inbox/InboxView.swift`](../source/ios/Features/Inbox/InboxView.swift) | Added | Carried-along: mobile workspace | Inbox list screen. |
| [`ios/Features/Projects/AgentHistoryView.swift`](../source/ios/Features/Projects/AgentHistoryView.swift) | Added | Carried-along: mobile workspace | Agent run history view. |
| [`ios/Features/Projects/AgentLauncherView.swift`](../source/ios/Features/Projects/AgentLauncherView.swift) | Added | Carried-along: mobile workspace | Start a new agent session in a project. |
| [`ios/Features/Projects/ProjectContextBar.swift`](../source/ios/Features/Projects/ProjectContextBar.swift) | Added | Carried-along: mobile workspace | Project context bar. |
| [`ios/Features/Projects/ProjectToolsView.swift`](../source/ios/Features/Projects/ProjectToolsView.swift) | Added | Carried-along: mobile workspace | Project tools screen. |
| [`ios/Features/Projects/ProjectsViews.swift`](../source/ios/Features/Projects/ProjectsViews.swift) | Modified | Carried-along: mobile workspace | Projects list adjusted after `HomeView` was removed (own relative-time helper, `showHome()`). |
| [`ios/Features/Projects/WorkspaceZones.swift`](../source/ios/Features/Projects/WorkspaceZones.swift) | Added | Carried-along: mobile workspace | Workspace zones bar (automations, integrations, skills). |
| [`ios/Features/Settings/SettingsView.swift`](../source/ios/Features/Settings/SettingsView.swift) | Modified | Integrations UI | Adds an "Integrations" button and keeps device details visible while loading (mixed). |
| [`ios/Features/Studio/AssetsFeatureView.swift`](../source/ios/Features/Studio/AssetsFeatureView.swift) | Modified | Carried-along: creator/generation | Asset list and detail changes for Creator. |
| [`ios/Features/Studio/ComposerView.swift`](../source/ios/Features/Studio/ComposerView.swift) | Modified | Carried-along: mobile workspace | Old composer reduced after the move to `ChatComposer`. |
| [`ios/Features/Studio/CreatorView.swift`](../source/ios/Features/Studio/CreatorView.swift) | Added | Carried-along: creator/generation | Creator surface with copilot chat. |
| [`ios/Features/Studio/GenerationsFeatureView.swift`](../source/ios/Features/Studio/GenerationsFeatureView.swift) | Modified | Carried-along: creator/generation | Generation list with confirmation sheet. |
| [`ios/Features/Studio/MarkdownView.swift`](../source/ios/Features/Studio/MarkdownView.swift) | Modified | Carried-along: mobile workspace | Small chat Markdown change (44 pt minimum height for code block controls). |
| [`ios/Features/Studio/MessageViews.swift`](../source/ios/Features/Studio/MessageViews.swift) | Modified | Carried-along: mobile workspace | Message bubble and tool chip changes. |
| [`ios/Features/Studio/StudioView.swift`](../source/ios/Features/Studio/StudioView.swift) | Modified | Carried-along: mobile workspace | Studio screen reduced after the chat move. |

### iOS: HarnessLink package

| File | Status | Category | Purpose |
|---|---|---|---|
| [`ios/Packages/HarnessLink/Sources/HarnessLink/LinkPeer.swift`](../source/ios/Packages/HarnessLink/Sources/HarnessLink/LinkPeer.swift) | Modified | Carried-along: mobile workspace | Moves request encoding to `LinkRequestEncoder`. |
| [`ios/Packages/HarnessLink/Sources/HarnessLink/LinkRequestEncoder.swift`](../source/ios/Packages/HarnessLink/Sources/HarnessLink/LinkRequestEncoder.swift) | Added | Carried-along: mobile workspace | Encodes requests and adds idempotency keys for mutating methods, now including `workspace.mutate` and `generation.prepare`. |
| [`ios/Packages/HarnessLink/Tests/HarnessLinkTests/HarnessLinkConformanceTests.swift`](../source/ios/Packages/HarnessLink/Tests/HarnessLinkTests/HarnessLinkConformanceTests.swift) | Modified | Carried-along: mobile workspace | Test: mutation encoding keeps preparation and workspace receipts. |

### iOS: unit tests and fixtures (`ios/Tests/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`ios/Tests/AgentBrowserTests.swift`](../source/ios/Tests/AgentBrowserTests.swift) | Added | Carried-along: browser-watch | Test: browser watch store behavior. |
| [`ios/Tests/ChatExperienceTests.swift`](../source/ios/Tests/ChatExperienceTests.swift) | Added | Carried-along: mobile workspace | Test: chat identity and transcript behavior. |
| [`ios/Tests/ConversationLoadingTests.swift`](../source/ios/Tests/ConversationLoadingTests.swift) | Added | Carried-along: mobile workspace | Test: conversation loading and cache. |
| [`ios/Tests/CreatorExportTests.swift`](../source/ios/Tests/CreatorExportTests.swift) | Added | Carried-along: creator/generation | Test: Creator video export. |
| [`ios/Tests/Fixtures/generation-submission.json`](../source/ios/Tests/Fixtures/generation-submission.json) | Added | Carried-along: creator/generation | Fixture for generation submission tests. |
| [`ios/Tests/Fixtures/workspace.json`](../source/ios/Tests/Fixtures/workspace.json) | Added | Carried-along: mobile workspace | Shared workspace fixture; must equal `protocol/vectors/workspace.json`. |
| [`ios/Tests/GenerationSubmissionTests.swift`](../source/ios/Tests/GenerationSubmissionTests.swift) | Added | Carried-along: creator/generation | Test: generation submission flow and receipts. |
| [`ios/Tests/InboxCreationTests.swift`](../source/ios/Tests/InboxCreationTests.swift) | Added | Carried-along: mobile workspace | Test: Inbox creation sheet. |
| [`ios/Tests/IntegrationNavigationTests.swift`](../source/ios/Tests/IntegrationNavigationTests.swift) | Added | Tests | Test: iOS link parser keeps host identity and rejects ambiguous or secret links. |
| [`ios/Tests/PersonalWorkspaceTests.swift`](../source/ios/Tests/PersonalWorkspaceTests.swift) | Added | Carried-along: mobile workspace | Test: personal workspace store. |
| [`ios/Tests/ProjectWorkTests.swift`](../source/ios/Tests/ProjectWorkTests.swift) | Added | Carried-along: mobile workspace | Test: project work views. |
| [`ios/Tests/WorkspaceIntegrationTests.swift`](../source/ios/Tests/WorkspaceIntegrationTests.swift) | Added | Tests | Test: iOS catalog merge, status labels for `cli`/`mcp`, cache on refresh failure, bounded troubleshooting prompt. |

### iOS: UI tests (`ios/UITests/`)

| File | Status | Category | Purpose |
|---|---|---|---|
| [`ios/UITests/ChatLayoutUITests.swift`](../source/ios/UITests/ChatLayoutUITests.swift) | Added | Carried-along: mobile workspace | UI test: chat layout. |
| [`ios/UITests/ChatLoadingUITests.swift`](../source/ios/UITests/ChatLoadingUITests.swift) | Added | Carried-along: mobile workspace | UI test: chat loading. |
| [`ios/UITests/ChatNavigation.swift`](../source/ios/UITests/ChatNavigation.swift) | Added | Carried-along: mobile workspace | UI test helper for chat navigation. |
| [`ios/UITests/ChatUITests.swift`](../source/ios/UITests/ChatUITests.swift) | Modified | Carried-along: mobile workspace | UI test: chat, updated for the new navigation. |
| [`ios/UITests/CombinedReleaseUITests.swift`](../source/ios/UITests/CombinedReleaseUITests.swift) | Added | Tests | UI tests: catalog plus browser watch in one build, protected key field, catalog without pairing, catalog during startup. |
| [`ios/UITests/HarnessUITests.swift`](../source/ios/UITests/HarnessUITests.swift) | Modified | Carried-along: mobile workspace | UI test: main app flows, updated for the new navigation. |
| [`ios/UITests/LayoutStabilityUITests.swift`](../source/ios/UITests/LayoutStabilityUITests.swift) | Added | Carried-along: mobile workspace | UI test: layout stability. |
| [`ios/UITests/LiveGenerationTests.swift`](../source/ios/UITests/LiveGenerationTests.swift) | Modified | Carried-along: creator/generation | Live-host UI test for generation, updated. |
| [`ios/UITests/LiveProjectsTests.swift`](../source/ios/UITests/LiveProjectsTests.swift) | Modified | Carried-along: mobile workspace | Live-host UI test for projects, updated. |
| [`ios/UITests/LiveSessionsTests.swift`](../source/ios/UITests/LiveSessionsTests.swift) | Modified | Carried-along: mobile workspace | Live-host UI test for sessions, updated. |
| [`ios/UITests/LiveSupport.swift`](../source/ios/UITests/LiveSupport.swift) | Modified | Carried-along: mobile workspace | Live-host UI test support, updated. |
| [`ios/UITests/LiveUsageTests.swift`](../source/ios/UITests/LiveUsageTests.swift) | Modified | Carried-along: mobile workspace | Live-host UI test for usage, updated. |
| [`ios/UITests/PreparedGenerationUITests.swift`](../source/ios/UITests/PreparedGenerationUITests.swift) | Added | Carried-along: creator/generation | UI test: prepared generation form. |
| [`ios/UITests/WorkspaceInboxUITests.swift`](../source/ios/UITests/WorkspaceInboxUITests.swift) | Added | Carried-along: mobile workspace | UI test: live workspace Inbox. |

### iOS: project files and README

| File | Status | Category | Purpose |
|---|---|---|---|
| [`ios/DesignSystem/ModeStyle.swift`](../source/ios/DesignSystem/ModeStyle.swift) | Modified | Carried-along: mobile workspace | Removes suite titles and taglines from the Action/Creative styles for the new header. |
| [`ios/Harness.xcodeproj/project.pbxproj`](../source/ios/Harness.xcodeproj/project.pbxproj) | Modified | Carried-along: other | Generated Xcode project: adds every new Swift file, test and fixture. |
| [`ios/README.md`](../source/ios/README.md) | Modified | Carried-along: other | Documents the chat interface, personal workspace, Creator and `bash ios/scripts/test.sh`. |
| [`ios/project.yml`](../source/ios/project.yml) | Modified | Carried-along: other | XcodeGen spec: build 8 (version 1.1), bundles the desktop catalog seed and test fixtures. |

## Deleted files

From [patches/deleted-files.txt](../patches/deleted-files.txt). These files were removed by the PR, so they are not in `source/`. All three belong to the old iOS home screen and its drawer, which the carried-along mobile workspace UI replaced (suite header, workspace zones, Inbox and Agents).

| File | Category | Note |
|---|---|---|
| `ios/Features/Projects/HomeView.swift` | Carried-along: mobile workspace | Old iOS home screen. [`ProjectsViews.swift`](../source/ios/Features/Projects/ProjectsViews.swift) now has its own relative-time helper instead of `HomeView.relative`. |
| `ios/Features/Projects/RailView.swift` | Carried-along: mobile workspace | Old side drawer (rail). `HarnessStore.isRailPresented` was removed with it. |
| `ios/Tests/HomeDrawerTests.swift` | Carried-along: mobile workspace | Tests for the removed home drawer. |

To read their last version: `git show 487cf18^1:<path>` in a Harness checkout.

## Excluded from the snapshot

The PR touched 246 paths: 154 added, 89 modified, 3 deleted. The snapshot holds 215 of the 243 added or modified paths. The other 28 are left out:

| Excluded path(s) | Count | Why |
|---|---:|---|
| `ios/DesignSystem/Icons.xcassets/**`: the app icon (`AppIcon.png`), the `DesktopBrowser`, `DesktopInbox` and `DesktopRobot` image sets, and the `Integration-exa`, `-github`, `-magnific`, `-mercado-libre`, `-meta`, `-shopify` logo sets, each with its `Contents.json` | 21 | Image assets only. They contain no logic, and the provider logos are third-party marks. The integration logos match the bundled seed catalog that [`WorkspaceIntegrations.swift`](../source/ios/Features/PersonalWorkspace/WorkspaceIntegrations.swift) loads. They are not icons for agent-built integrations, which carry their own `svg` in the definition. |
| `ios/DesignSystem/IconLicenses/*`: three third-party icon license texts and a `sources.json` that records each icon's origin and SHA-256 | 4 | Third-party license files that go with the excluded icons. Not part of the feature. |
| `sources/ledger.json` | 1 | The vendored-code license ledger. `desktop/` is a vendored subtree, and the `source-provenance` gate (`node scripts/verify-sources.mjs`) requires every change to it to be recorded as a patch with hashes. The ledger is bookkeeping for that gate. |
| `sources/patches/harness-agent-built-integrations.patch` | 1 | Not lost. It is the same file, byte for byte, as [patches/agent-built-integrations-core.patch](../patches/agent-built-integrations-core.patch). It records every `desktop/` change in this PR for the ledger. It includes the desktop integration UI and the carried-along desktop Creator/generation changes (`link.rs`, `creator_owner.rs`, `control.rs`), so it is not integrations-only. |
| `.claude/skills/harness-integrations` | 1 | A symbolic link to `../../.agents/skills/harness-integrations`, so Claude-based agents find the same skill. The target is in the snapshot, and a copy is in [skill/harness-integrations](../skill/harness-integrations). |

To get any excluded file: `git show 487cf18:<path>` in a Harness checkout. The full diff in [patches/pr-2-merged.diff](../patches/pr-2-merged.diff) leaves out the same files.
