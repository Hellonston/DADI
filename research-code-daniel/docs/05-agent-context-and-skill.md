# 05 · Agent context and the integration skill

This document explains what an agent ("worker") knows when it starts a turn, and how it learns to build integrations. It covers:

- the machine context and instructions the host puts into every prompt,
- the grants that decide which tools a worker gets,
- the `harness-integrations` skill and where each copy lives,
- a step-by-step playbook for connecting a new provider from zero, using GitHub as the example,
- the rule for user-facing messages, and the `harness://` link format.

This is requirement 4 from the user ("agents get the right context, instructions and tools"), plus the user-message rule from requirement 3. See [01 · Context and research](01-context-and-research.md) for the background.

## Contents

- [The short version](#the-short-version)
- [How a worker prompt is built](#how-a-worker-prompt-is-built)
- [The machine context block](#the-machine-context-block)
- [Grants decide which tools a worker gets](#grants-decide-which-tools-a-worker-gets)
- [The broker commands an agent can call](#the-broker-commands-an-agent-can-call)
- [What integration.context returns](#what-integrationcontext-returns)
- [The skill and how it is discovered](#the-skill-and-how-it-is-discovered)
- [Playbook: connect a new provider from zero (GitHub)](#playbook-connect-a-new-provider-from-zero-github)
- [User-facing messages and harness:// links](#user-facing-messages-and-harness-links)
- [Tests that pin this behavior](#tests-that-pin-this-behavior)
- [Open points and uncertainties](#open-points-and-uncertainties)

## The short version

- Every worker turn gets a `<harness_environment>` block. It names the host, machine, worker, model account, workspace and project. It also says that the user may read the chat on another machine and that "localhost" means this host.
- A worker gets the platform tools only when it holds the `broker` grant. Only then does the prompt include the integration skill, and only then does the process get a run token for `harness-host broker`.
- Creating a definition and requesting a connection also need the `catalog.write` grant. Running an integration operation needs a per-operation grant that Harness adds only after a successful connection check.
- The skill tells the agent to prefer a CLI with an API key, to request the key in the Integrations tab (never in chat), and to give the user short bullets with the links that Harness returns.
- The host returns three links for each connection. Two of them are `harness://` links: `harness://integration?hostId=…&connectionId=…` and `harness://agent?hostId=…&workerId=…`. Desktop and iOS parse both with the same strict rules.

## How a worker prompt is built

The prompt is assembled in [`createWorkerProviderExecutor`](../source/host/src/workers/provider-executor.mjs). The same executor serves every provider (Codex, Claude, OMP), because it hands the finished prompt to the shared runner (`createRunnerExecutor`). Plan v4 asks for exactly this: "Include the integration skill in every Codex, Claude, and OMP worker start" ([v4](../plans/v4-approved-simple-integrations.html)).

The parts, in order:

| # | Part | Source |
|---|------|--------|
| 1 | The worker's own `instructions` | Worker config |
| 2 | `Role: … Mode: …` plus one line for the mode (`normal`, `plan`, `operator`, `orchestrate`, `draft`) | `modeInstructions` in [provider-executor.mjs](../source/host/src/workers/provider-executor.mjs) |
| 3 | "Continue the existing conversation and respond to the latest user message below…" | provider-executor.mjs |
| 4 | Broker line: tools available, or tools not assigned | `brokerInstructions` in provider-executor.mjs |
| 5 | The `<harness_environment>` block, with the skill inside it when the broker is available | `agentIntegrationInstructions` in [context.mjs](../source/host/src/integrations/context.mjs) |
| 6 | One line for each assigned project skill: "Read the assigned skill instructions at …" | `resolveSkills` |
| 7 | Earlier conversation history, after `CONTINUATION_PREFIX` | `history` |
| 8 | `Latest user message:` followed by the message | `message.content` |

```mermaid
flowchart TD
  R[WorkerRuntime.runNext<br/>runtime.mjs] -->|grants, checkGrant| P[scopedExecutor<br/>platform.mjs]
  P -->|new random run token<br/>broker.register| B[(Run broker<br/>api.mjs)]
  P -->|brokerToken| E[createWorkerProviderExecutor<br/>provider-executor.mjs]
  E --> Q{brokerToken and brokerUrl<br/>and checkGrant broker?}
  Q -- yes --> Y["'Harness platform tools are available…'<br/>+ environment block + skill<br/>+ HARNESS_RUN_TOKEN, HARNESS_BROKER_URL"]
  Q -- no --> N["'Harness platform tools are not assigned…'<br/>+ environment block, no skill<br/>no token in env"]
  Y --> C[Runner: Codex / Claude / OMP]
  N --> C
```

Points worth knowing:

- **Per-run token.** `createWorkerPlatform` in [platform.mjs](../source/host/src/workers/platform.mjs) creates a fresh 32-byte token for each execution, registers it with the broker, and revokes it when the execution ends or is aborted.
- **Clean environment.** The executor deletes `HARNESS_HOST_TOKEN`, `HARNESS_CONTROL_TOKEN`, `HARNESS_RUN_TOKEN` and `HARNESS_BROKER_URL` from the child environment. It sets the last two again only when the broker is available. `HARNESS_BROKER_URL` points at the host's own loopback `/api/worker-broker` endpoint ([daemon.mjs](../source/host/src/daemon.mjs)).
- **The `harness-host` command is on PATH.** `prepareWorkerCli(home)` writes a small `harness-host` shim into a `worker-tools` directory and puts it first on `PATH`. This file did not change in the PR; read it with `git show 487cf18:host/src/workers/tool-cli.mjs` in the Harness repo.
- **Each turn decides again.** A long conversation can carry old "tools are available" text in its history. When the grant is gone, the broker line says "Do not call harness-host broker, including discovery. Earlier platform setup instructions do not apply to this turn." The test [worker-broker-prompt.test.mjs](../source/host/test/worker-broker-prompt.test.mjs) checks this.

Before the PR, the broker paragraph appeared only when a run token and broker URL were present, and it was empty otherwise. The prompt had no machine context, no skill and no "Continue the existing conversation" line. You can compare with `git show 487cf18^1:host/src/workers/provider-executor.mjs`.

## The machine context block

`agentIntegrationInstructions({ hostId, worker, cwd, brokerAvailable })` in [context.mjs](../source/host/src/integrations/context.mjs) builds this block. The daemon passes the `hostId` through `hostContext: () => ({ hostId: identity.hostId })` ([daemon.mjs](../source/host/src/daemon.mjs)).

The block looks like this (values are placeholders):

```text
<harness_environment>

{"hostId":"<host id>","hostname":"<os hostname>","platform":"darwin|linux",
 "workerId":"<worker id>","provider":"codex","accountId":"default",
 "workspace":"<worker workspace path>","projectId":null}

You execute on this host. The user can read this chat on a different machine. Localhost belongs to this host.

Discover tools with harness-host broker discovery. Read harness-host broker integration.context before developing or connecting an integration.

Credential requests appear in the app's Integrations tab. Use returned action links and short bullets to guide the user.

<full text of host/skills/harness-integrations/SKILL.md>

</harness_environment>
```

What each field means:

| Field | Meaning |
|-------|---------|
| `hostId` | The Harness identity of the host daemon that runs this worker. Links use it to reach the right computer. |
| `hostname`, `platform` | From Node's `os.hostname()` and `os.platform()`. They tell the agent whether it runs on the MacBook host or the VPS host. |
| `workerId` | This worker. |
| `provider`, `accountId` | The **model** account (for example Codex `default`). This is not an integration account. Integration accounts are named `connection-<uuid>` and appear later in discovery. |
| `workspace` | The resolved working directory for this worker on this host. |
| `projectId` | The project binding, or `null` for a personal worker. |

When the worker has no `broker` grant, the block keeps the machine context and the "Credential requests appear…" line. The discovery line changes to "Platform integration tools are not assigned to this turn. Use only the tools assigned to this turn." and the skill text is left out. So every worker knows where it runs, but only workers with the grant get tool instructions.

This block is the fix for the 127.0.0.1 incident described in [01](01-context-and-research.md): the agent is told that a localhost address belongs to the host, not to the device where the user reads the chat.

## Grants decide which tools a worker gets

Grants are plain strings stored per worker by the owner, in `grants[workerId]` of `worker-native-registry.json`. In headless mode the headless owner writes it ([headless-owner.mjs](../source/host/src/workers/headless-owner.mjs), `registry.grants`). In native mode the desktop app's owner writes it. In both modes [native-adapter.mjs](../source/host/src/workers/native-adapter.mjs) reads it. The delivery notes suggest the VPS host runs headless and the MacBook host runs native; the code does not record this.

| Grant | What it unlocks | Who sets it |
|-------|-----------------|-------------|
| `broker` | Any `harness-host broker` call, the run token, and the skill text in the prompt | Agent profile setup ([mobile-profile.mjs](../source/host/src/mobile-profile.mjs) always adds it) |
| `browser` | `browser.*` broker commands | Agent profile setup |
| `catalog.write` | `integration.create` and `integration.request` | The "Allow integration creation" toggle under **Advanced** in the agent editor ([WorkspaceAgentEditor.swift](../source/ios/Features/PersonalWorkspace/WorkspaceAgentEditor.swift)); sent as `catalogWrite` |
| `<id>@<revision>:<capability>` | Running operations of one integration revision that use that capability | `IntegrationConnections.activate` after a successful probe ([connections.mjs](../source/host/src/integrations/connections.mjs)). Saving an agent profile from the app ([mobile-profile.mjs](../source/host/src/mobile-profile.mjs)) also rebuilds these grants for every capability of each integration in the worker's `integrations` list. For a version 2 integration, `canExecute` still limits execution to the requested operations. |

How the grants are checked:

- `resolveGrants({ userId, workerId, integrations })` in native-adapter.mjs returns the stored grants. It keeps `broker`, `browser` and `catalog.write`, and keeps an `id@revision:` grant only when that integration revision is in the worker's `integrations` list.
- `WorkerRuntime.grants()` in [runtime.mjs](../source/host/src/workers/runtime.mjs) can narrow them further with `parentGrants` (for delegated work).
- `checkGrant` in `runNext` checks the grant again **at call time**. It returns false when the run was aborted, the attempt is no longer active, the worker is paused, or the provider or model changed. Then it reads the current grants again. So revoking a grant blocks the next call, not only the next run.
- A capability grant alone is not enough for a version 2 integration. `integration.execute` and `discovery` also call `connections.canExecute`, which requires exactly one matching connection in state `connected` whose `operations` list includes the operation. This is the review fix for "operation-specific grants when operations share one capability".

## The broker commands an agent can call

The agent calls `harness-host broker <operation> '<json>'`. The CLI in [harness-host.mjs](../source/host/bin/harness-host.mjs) posts `{ operation, input }` to `HARNESS_BROKER_URL` with `Authorization: Bearer $HARNESS_RUN_TOKEN` and prints `result` as JSON.

The broker is `createRunBroker` in [api.mjs](../source/host/src/workers/api.mjs). Every call first needs a live session and the `broker` grant. Unknown input keys are rejected with `invalid_params`.

| Operation | Input | Extra grant | What it does |
|-----------|-------|-------------|--------------|
| `discovery` | `{}` | none | Lists all broker `commands`, the worker's usable `integrations` (accounts and allowed operations with schemas), `context` (`hostId`, `workerId`, `provider`, `accountId`) and this worker's `connections` |
| `integration.context` | `{}` | none | Returns host, machine, worker, supported transports and auth, the skill text, the definition contract and the workflow (see next section) |
| `integration.create` | `{ requestId, definition }` | `catalog.write` | Saves one definition. The request ID is stored as `worker:<workerId>:<requestId>`. It does **not** add credentials or execution grants |
| `integration.request` | `{ requestId, id, revision, operations }` | `catalog.write` | Creates (or replays) a connection in state `needsKey` and returns its view with action links. Never returns credentials |
| `integration.status` | `{}` | none | Lists this worker's connections with state and action links |
| `integration.execute` | `{ accountId, id, revision, operation, input, origin? }` | `<id>@<revision>:<capability>` | Runs one operation. `origin` is required for HTTP and left out for CLI and MCP |
| `skills.resolve` | `{ projectId }` | none | Reads assigned pinned skills |
| `browser.open`, `browser.resume`, `browser.execute`, `browser.close`, `browser.artifact` | see discovery | `browser` | Browser sessions, not part of this feature |

## What integration.context returns

`integrationContext({ hostId, worker, identity })` in [context.mjs](../source/host/src/integrations/context.mjs) returns version 2 of the contract:

- `hostId` and `machine` (`hostname`, `platform`).
- `worker`: `id`, `provider`, `accountId`, `projectId`.
- `transports`: `["http", "mcp", "cli"]`.
- `authentication`: `["apiKey", "bearer"]`.
- `instructions`: the full skill text.
- `definition`: the list of `required` fields and a short description of each field: `source`, `auth`, `transport`, `setup`, `operations`, `probe`.
- `workflow`: five steps, from `integration.create` to `integration.execute`.

The required fields are `version`, `id`, `revision`, `name`, `category`, `svg`, `source`, `origins`, `auth`, `capabilities`, `operations`, `transport`, `setup` and `probe`. This list matches what the validator in [definition.mjs](../source/host/src/integrations/definition.mjs) requires, so an agent can write a valid definition from `integration.context` alone. The `integration.create` entry in `discovery` also carries a JSON input schema (`definitionSchema` in api.mjs). That schema is looser than the validator: its `required` list leaves out `version`, `transport`, `setup` and `probe`, and it does not require `effect`. See [03 · §10](03-integration-definition.md#10-notes-and-uncertainties).

The validator adds rules that the short contract does not spell out. The most useful ones:

- `svg` must be inert markup: no `href`, `style`, `url(`, event handlers or entities ([validation.mjs](../source/host/src/capabilities/validation.mjs)).
- Each `origins` entry must be a bare HTTPS origin.
- `auth.vaultRef` matches `^[A-Za-z0-9._@-]+$`. An `apiKey` auth needs a safe `header`. A `bearer` auth does not.
- CLI: `transport.command` is a bare command name (no path, no shell). `transport.credentialEnv` must end in `_TOKEN`, `_KEY` or `_SECRET`. Each operation needs `args` (strings or `{ "input": "<property>" }`) and `stdin` (`json` or `none`).
- MCP: `transport.endpoint` must be on a declared origin, with no credentials, query or fragment. Each operation needs a `tool`.
- `setup.guideUrl` must be HTTPS.
- `probe.operation` must be a declared operation with `effect: "read"`, and `probe.input` must match its input schema. `probe.cost` says what one check costs.

## The skill and how it is discovered

There are two skills with the same name. They serve different readers.

| Copy in this dossier | Path in the Harness repo | Reader | How it is found |
|----------------------|--------------------------|--------|-----------------|
| [skill/host-runtime/SKILL.md](../skill/host-runtime/SKILL.md) | `host/skills/harness-integrations/SKILL.md` ([source copy](../source/host/skills/harness-integrations/SKILL.md)) | Every worker that has the `broker` grant | The host reads it with `readFileSync` when [context.mjs](../source/host/src/integrations/context.mjs) loads, and embeds the text in the prompt and in `integration.context.instructions` |
| [skill/harness-integrations/SKILL.md](../skill/harness-integrations/SKILL.md) and [references/t3-patterns.md](../skill/harness-integrations/references/t3-patterns.md) | `.agents/skills/harness-integrations/` ([source copy](../source/.agents/skills/harness-integrations/SKILL.md)) | Coding agents that work **on the Harness repo itself** | `.agents/skills/` is the shared skill folder. `.claude/skills/harness-integrations` is a symlink to `../../.agents/skills/harness-integrations`, so Claude Code finds the same files |

The worker copy is shipped with the host, so it reaches workers on the MacBook host and on the VPS host when the host is updated. It does not depend on what is installed in the worker's own CLI profile. Because the file is read once at module load, a changed skill most likely needs a host restart to take effect (this is an inference from the code, not a tested claim).

### What the worker skill says

[skill/host-runtime/SKILL.md](../skill/host-runtime/SKILL.md) has five parts:

1. **Start.** Read `harness-host broker integration.context` first. The user's device can differ from the host. Localhost belongs to the host that resolves it.
2. **Choose the simplest setup.** Prefer an existing CLI with an API key. Use current official provider docs. Use HTTP or MCP when that is simpler. Keep provider details out of Harness core. Discover supported methods before promising a flow.
3. **Register and request access.** Register a version 2 definition with `integration.create`. Request access with `integration.request`. Return the action links as short bullets. Request keys in the Integrations tab, never in chat. A CLI config edit alone is not a Harness connection.
4. **Guide the user.** State the status and the next action in plain words. Link to the integration, the official key page and the conversation. Use only app-provided links.
5. **Execute and check.** Read `discovery` after connecting. Call `integration.execute` with the returned account and revision. Do not repeat the probe after Harness reports success. Treat bad keys, missing permissions, quotas and network failures as separate cases. Keep credentials out of definitions, commands, logs, receipts and chat. Never copy access from another machine. Keep a stable `requestId` on retries.

### What the repo skill says

[skill/harness-integrations/SKILL.md](../skill/harness-integrations/SKILL.md) is short. It points developers to the worker skill and says "Update it when the supported interface changes." It names the code to reuse (`host/src/integrations/`, `host/src/capabilities/`, the run broker, the owner credential interface). It says a new provider must not need a Harness core branch or an app rebuild, and it asks developers to check the journeys in `.agents/verification.yaml` (the relevant one is `agent-built-integrations`). Its link to the worker skill (`../../../host/skills/…`) is relative to the file's place in the repo. In this dossier it resolves only from the copy under `source/.agents/skills/`, not from the copy under `skill/`.

[references/t3-patterns.md](../skill/harness-integrations/references/t3-patterns.md) records the T3 Code research (dated 2026-11-08) and how Harness applies it:

- provider adapters own account lifecycles,
- app-owned tool endpoints with session-scoped credentials (in Harness: the run broker and per-run token),
- login callbacks go back to the owning environment,
- a local CLI config alone is not Harness access,
- managed setup currently supports API keys only. The existing Codex callback login stays in its own provider module.

## Playbook: connect a new provider from zero (GitHub)

This is the flow the user planned to test by hand ("Connect GitHub from scratch"). GitHub was left unconnected on purpose, so **the GitHub definition below is an example written for this document. It is not a definition that shipped or ran.** The commands and fields are the ones the code accepts. An agent must check the provider details (CLI flags, token page, permissions) against current GitHub docs, as the skill requires.

### Preconditions

- The worker has the `broker` and `catalog.write` grants ("Allow integration creation" is on).
- The provider CLI (`gh`) is installed on the host that runs the worker. The executor runs the bare command name from the host's `PATH`.

### Overview

```mermaid
sequenceDiagram
  autonumber
  participant U as User (desktop or iPhone)
  participant A as Agent (worker on the host)
  participant B as Run broker (host)
  participant C as IntegrationConnections (host)
  participant O as Owner vault (host)
  participant G as gh CLI

  A->>B: integration.context
  B-->>A: hostId, machine, contract, workflow
  A->>B: integration.create {requestId, definition}
  B-->>A: saved definition (no grants yet)
  A->>B: integration.request {requestId, id, revision, operations}
  B->>C: request()
  C-->>A: state needsKey + 3 action links
  A-->>U: short bullets with the links
  U->>C: Integrations tab: key, "Connect and continue" (owner action connect)
  C->>O: storeSecret + assign secret slot
  C->>G: probe operation with key in credentialEnv
  G-->>C: JSON result
  C->>O: assign grants id@revision:capability
  C->>A: resume message: "Harness connected … Do not repeat the probe"
  A->>B: discovery
  B-->>A: integration with accounts and allowed operations
  A->>B: integration.execute {accountId, id, revision, operation, input}
  B->>G: run operation
  G-->>A: result
```

### Step 1. Read the host context

```sh
harness-host broker integration.context '{}'
```

Use the result to answer two questions before doing anything else:

- **Which machine am I on?** Read `hostId` and `machine.platform`. The connection and the key will live on this host only.
- **What can Harness do?** Check `transports` and `authentication`. If the provider needs something not listed (for example OAuth with a callback), say so instead of promising it.

### Step 2. Choose the simplest setup

The user's rule (requirement 2): if a CLI with an API key gives the access, use it. For GitHub that is the `gh` CLI with a personal access token in `GH_TOKEN`.

Why this works safely: `executeCli` in [execute.mjs](../source/host/src/integrations/execute.mjs) starts the command with `shell: false` and a clean environment. It sets `HOME`, `GH_CONFIG_DIR`, `CODEX_HOME` and `CLAUDE_CONFIG_DIR` to a fresh temporary directory, plus `PATH`, `LANG` and the credential variable. So `gh` cannot use a machine-level login. Only the key stored in Harness is used. This is the opposite of the Exa incident, where the key lived only in a CLI profile.

Do **not** edit a CLI config file or run `gh auth login` as a substitute. The skill says: "A CLI configuration edit alone does not register a Harness connection."

### Step 3. Register a definition

Example definition (illustrative):

```json
{
  "requestId": "github-cli-v1",
  "definition": {
    "version": 2,
    "id": "github",
    "revision": "2026-12-06",
    "name": "GitHub",
    "category": "Developer tools",
    "svg": "<svg viewBox=\"0 0 24 24\"><circle cx=\"12\" cy=\"12\" r=\"10\"/></svg>",
    "source": {
      "docsUrl": "https://cli.github.com/manual/",
      "sourceUrl": "https://github.com/cli/cli",
      "version": "gh, researched 2026-12-06"
    },
    "origins": ["https://api.github.com"],
    "auth": { "type": "bearer", "vaultRef": "github.token" },
    "capabilities": ["user.read", "repo.read"],
    "transport": { "kind": "cli", "command": "gh", "credentialEnv": "GH_TOKEN" },
    "setup": {
      "label": "GitHub personal access token",
      "guideUrl": "https://github.com/settings/personal-access-tokens/new",
      "permissions": ["Repository metadata: read"]
    },
    "operations": {
      "viewer": {
        "capability": "user.read",
        "effect": "read",
        "args": ["api", "user"],
        "stdin": "none",
        "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
        "outputSchema": { "type": "object", "properties": {}, "additionalProperties": true }
      },
      "repository": {
        "capability": "repo.read",
        "effect": "read",
        "args": ["repo", "view", { "input": "repository" }, "--json", "name,description,visibility"],
        "stdin": "none",
        "inputSchema": {
          "type": "object",
          "properties": { "repository": { "type": "string" } },
          "required": ["repository"],
          "additionalProperties": false
        },
        "outputSchema": { "type": "object", "properties": {}, "additionalProperties": true }
      }
    },
    "probe": { "operation": "viewer", "input": {}, "cost": "One GitHub API read, no charge" }
  }
}
```

```sh
harness-host broker integration.create '<the JSON above>'
```

Notes on this example:

- The CLI must print JSON on stdout. `executeCli` fails with "Integration CLI did not return JSON" otherwise.
- `{ "input": "repository" }` takes a scalar from the operation input. A value that starts with `-` or contains a newline is rejected, so input cannot add command options.
- If the parsed output contains the secret in any value or key, the call fails with "Integration returned a credential". The check runs after JSON parsing, so escaped characters are already decoded.
- `origins` is required for every definition, including CLI ones. Here it only documents the API the CLI talks to.
- The `revision` is immutable. To change the definition later, register a new revision.

### Step 4. Request access

```sh
harness-host broker integration.request '{"requestId":"connect-github","id":"github","revision":"2026-12-06","operations":["viewer","repository"]}'
```

`IntegrationConnections.request` in [connections.mjs](../source/host/src/integrations/connections.mjs):

- checks that the definition is version 2 and that every listed operation exists,
- returns the existing row if the same `requestId` was already used with the same inputs, and returns a `conflict` if it was used with different ones,
- otherwise creates a row with `state: "needsKey"` and `accountId: "connection-<uuid>"`.

The response is the connection **view**: the row plus `hostId`, `name`, `setup`, `transport`, `probeCost` and `actions`.

Request only the operations the task needs. Harness grants only those operations, even if other operations share the same capability.

### Step 5. Tell the user what to do

Turn `actions` into bullets. For example:

> GitHub is not connected on the VPS host yet. To connect it:
>
> - [Create your key](https://github.com/settings/personal-access-tokens/new) with read access to repository metadata.
> - [Open this integration](harness://integration?hostId=HOST&connectionId=CONNECTION), paste the key, and choose **Connect and continue**.
> - [Continue with your agent](harness://agent?hostId=HOST&workerId=WORKER) when it says Connected.
>
> Harness runs one GitHub read to check the key. I will continue on my own after that.

Rules from the skill:

- Never ask for the key in chat. The key is typed only in the Integrations tab.
- Use the links exactly as returned. Do not build routes by hand.
- Show only the actions the user needs, and say what happens next.

### Step 6. The user enters the key, Harness checks it

The user's client calls the owner action `connect` with `{ requestId, connectionId, secret }`. Desktop uses `managedConnections(hostId, "connect", …)` ([managed.ts](../source/desktop/src/features/connections/managed.ts)). From a terminal on the host the same action is `harness-host integration connect` with JSON on stdin. It reaches `/api/integrations/connect` and then `IntegrationConnections.ownerRequest`.

`apply("connect")` then:

1. rejects a key with a line break,
2. sets `state: "checking"`, `resumePending: true`, and increments `credentialVersion`,
3. stores the key with the owner action `storeSecret`, and assigns the secret slot (`kind: "secret"`) to this worker, integration, account and `vaultRef`,
4. runs the declared `probe` once on this host,
5. on success, writes the `probed` checkpoint, calls `activate()` (adds the integration revision to the worker config and adds one `id@revision:capability` grant for each requested operation), and sets `state: "connected"`,
6. calls `resume()`, which submits a new message to the worker and wakes it.

The mutation is wrapped in `IntegrationMutations.run` ([mutations.mjs](../source/host/src/integrations/mutations.mjs)). Its receipt stores only a digest of the input and the public result, never the key. An exact retry of a completed request replays the result with no new probe.

### Step 7. Resume and verify

The worker receives this message from Harness (from `resume()`):

> Harness connected GitHub on host … Harness already completed the declared live connection probe successfully. Do not repeat the probe or credential setup. Read harness-host broker discovery and report completion with the app link, then continue only other unfinished user work.

So the agent:

```sh
harness-host broker discovery '{}'
```

It finds `github` in `integrations`, with `accounts: ["connection-<uuid>"]` and the allowed operations and their schemas. Then it runs the real task:

```sh
harness-host broker integration.execute '{"accountId":"connection-<uuid>","id":"github","revision":"2026-12-06","operation":"repository","input":{"repository":"OWNER/REPO"}}'
```

No `origin` here, because the transport is CLI. For an HTTP definition, pass one of the declared origins.

The skill's rule: do not claim success before a live probe passed, and do not repeat the probe after Harness reports it.

### Step 8. Recover from failures

When a probe or call fails, Harness sets the connection state from the error. In [execute.mjs](../source/host/src/integrations/execute.mjs) the HTTP status maps to a reason: 401 → `expired`, 403 → `scopeDenied`, 402 or 429 → `quotaReached`, anything else → `unavailable`. A CLI failure has no HTTP status, so as far as the code shows it becomes `unavailable`.

| State | Desktop label ([ManagedConnections.tsx](../source/desktop/src/features/connections/ManagedConnections.tsx)) | What the agent tells the user |
|-------|-------------------------|--------------------------------|
| `needsKey` | "Enter your key to continue." | Create a key, then enter it in Integrations |
| `checking` | "Checking access…" | Wait. Read `integration.status` before acting again |
| `connected` | "Connected" | Nothing. Continue the task |
| `expired` | "Replace the expired key." | Create a new key and enter it in Integrations. A new key queues a fresh continuation |
| `scopeDenied` | "Check the key's permissions." | Add the permissions listed in `setup.permissions`, then **Check** |
| `quotaReached` | "Check your provider quota, then retry." | Check the provider plan or wait, then **Check** |
| `unavailable` | "Check your key and provider connection, then retry." | Check that the CLI is installed on that host and the provider is reachable, then **Check** |
| `disconnected` | "Disconnected" | Enter a key again to reconnect |

Other recovery rules from the code:

- If the host restarts during a check, the row is set from `checking` to `unavailable` on start-up. A connected row with `resumePending` resumes the agent once.
- If a mutation receipt is stuck in `started`, the owner gets "Connection outcome is uncertain. Check its status before a new connection check." The agent should read `integration.status` and never retry blindly.
- A second `connect` on the same connection while one runs returns "Connection setup is already running".
- `integration.execute` on a connection that is not `connected` returns "Connect this integration in the Integrations tab first".

## User-facing messages and harness:// links

### The rule

From requirement 3 and the skill: every user-facing instruction is a few short bullets, and each bullet has a working link. Plan v4 lists the destinations: open the integration, create the key (official provider page, with the permissions), enter the key, check the connection, continue with the agent. In the shipped code, `IntegrationConnections.view()` returns three links. Entering the key and **Check connection** are buttons on the screen that the first link opens.

| Label (`actions[].label`) | URL | Where it goes |
|---------------------------|-----|---------------|
| Open this integration | `harness://integration?hostId=<hostId>&connectionId=<connectionId>` | Integrations tab, this connection, on the owning host |
| Create your key | `definition.setup.guideUrl` (HTTPS) | Official provider key page |
| Continue with your agent | `harness://agent?hostId=<hostId>&workerId=<workerId>` | The agent's conversation |

### The link format

Both clients accept only this exact shape. See `parseIntegrationLink` in [navigationTarget.ts](../source/desktop/src/features/connections/navigationTarget.ts) and `IntegrationNavigation` in [IntegrationNavigation.swift](../source/ios/Core/Model/IntegrationNavigation.swift):

- scheme `harness:`, and host `integration` or `agent`,
- no user, password, port, path or fragment,
- exactly two query parameters: `hostId`, plus `connectionId` (for `integration`) or `workerId` (for `agent`),
- each value matches `[A-Za-z0-9_-]{1,128}`.

Anything else is rejected, for example a repeated `hostId`, an extra `secret=` parameter, a path such as `/other`, or `../` in an ID. So a credential cannot ride in a link. The pairing link (`harness://pair?code=…` on iOS) is a separate, older route.

### How each client opens a link

```mermaid
flowchart LR
  L[Agent message with markdown link] --> D{Client}
  D -->|Desktop| M[harnessMarkdownLinks keeps valid harness: links<br/>through the Markdown sanitizer]
  M --> S[useIntegrationNavigation catches the click]
  S --> H[selectIntegrationHost: local host or a connected host]
  H --> V[Integrations view or Messages view]
  D -->|iOS| I[HarnessStore.handleDeepLink]
  I --> J[selectHost if hostId differs]
  J --> K[.integrations connectionId or .workspaceChat agent]
```

- **Desktop.** The Markdown sanitizer would drop custom schemes, so [markdownLinks.ts](../source/desktop/src/features/connections/markdownLinks.ts) encodes valid `harness:` links and `appMarkdownHref` decodes them again. [navigation.ts](../source/desktop/src/features/connections/navigation.ts) switches to the link's host. If that host is not connected, it shows "Could not open this link. Check that its computer is connected."
- **iOS.** `handleDeepLink` in [HarnessStore.swift](../source/ios/App/HarnessStore.swift) selects the host first, then navigates. On failure it shows "Could not open this link. Connect its computer in Settings first." Before this PR, iOS handled only pairing links.

Because the link carries the `hostId`, a link written by an agent on the VPS host opens the VPS connection even when the user taps it on the MacBook or the iPhone. A link for another host cannot open or change a connection by accident.

## Tests that pin this behavior

| Test | What it proves |
|------|----------------|
| [worker-broker-prompt.test.mjs](../source/host/test/worker-broker-prompt.test.mjs) | With and without the `broker` grant: the prompt says tools are available or not, the run token and broker URL reach the child only with the grant, the "Earlier platform setup instructions do not apply" line appears without it, and the user message stays last |
| [integration-connections.test.mjs](../source/host/test/integration-connections.test.mjs) | A worker reads `integration.context`, creates an unseen provider, requests its key, gets action links, resumes after the key is entered, cannot run an operation it did not request (even with the same capability), survives restart, and loses access on revoke. Also: remote MCP, managed CLI with a private key, parallel connections, crash recovery and receipt replay |
| [navigation.test.ts](../source/desktop/src/features/connections/navigation.test.ts) and [IntegrationNavigationTests.swift](../source/ios/Tests/IntegrationNavigationTests.swift) | The same accepted and rejected `harness://` links on desktop and iOS |
| [AgentMarkdown.test.ts](../source/desktop/src/features/sessions/ui/AgentMarkdown.test.ts) | A `harness://integration` link in an agent message renders as a real link |

The verification journey `agent-built-integrations` in [.agents/verification.yaml](../source/.agents/verification.yaml) states the expected outcomes, including "User instructions contain clear bullets and links to the correct host and integration".

## Open points and uncertainties

- **GitHub is untested.** The GitHub definition in this document is an example. The live proof in the PR used Exa (Sofia generated the definition through the broker). GitHub was left for the user's own acceptance test.
- **Managed setup is API key or bearer only.** OAuth or browser login is not part of the managed flow. The existing Codex callback login stays in its own provider module.
- **CLI failure reasons.** The status-to-reason mapping relies on an HTTP status. A failing CLI most likely always reports `unavailable`, so `scopeDenied` and `expired` may not appear for CLI integrations. This is read from the code, not tested.
- **Skill reload.** The worker skill is read when the host module loads. Assume a host restart is needed after editing it.
- **`discovery` lists every command.** Its `commands` map is the same for all workers. Grants are enforced when a command is called, not by hiding it from the list.
