# 01 · Context and research

This document explains why the integration work in PR #2 exists. It covers the problem, the evidence, the research into T3 Code, the user's requirements, and how the plan changed from draft 1 to the approved draft 4.

Read this first if you are new to Harness. The later documents describe the code that shipped.

## Contents

- [The problem](#the-problem)
- [The evidence](#the-evidence)
- [T3 Code patterns adopted](#t3-code-patterns-adopted)
- [User requirements timeline](#user-requirements-timeline)
- [How the plan evolved](#how-the-plan-evolved)
- [What v4 commits to](#what-v4-commits-to)
- [From plan to shipped code](#from-plan-to-shipped-code)

## The problem

Harness runs agents ("workers") on more than one machine. A host daemon runs on the MacBook host and on the VPS host. The desktop app and the iOS app talk to those hosts. The user often reads a chat on one device while the agent runs on another.

The user asked for a skill that teaches every agent two things:

- Agents run on different machines. The user's device is not always the agent's machine.
- Agents must integrate new tools (MCP servers, HTTP APIs, CLIs) into Harness itself, not only into the computer they run on. The model was an earlier Codex CLI login-with-callback integration.

Before this work, an agent could make a tool work on its own machine without Harness knowing. The app could not show the connection, Harness could not grant it to a worker, and a callback could land on the wrong device.

## The evidence

Two incidents showed the gap. Plan v1 lists both in its "What the evidence shows" table ([v1](../plans/v1-initial-plan.html)).

### Exa worked at the CLI level, not the Harness level

The agent Sofia, running on the VPS host, added Exa to the VPS Codex account configuration with an API key. A search worked. Harness still had no record of it:

| Observation | What it means |
| --- | --- |
| Sofia reported a successful Exa search after editing the Codex configuration. | A provider connection existed. Harness registration did not. |
| The host capability catalog had zero integration definitions. | The app had nothing to show in Integrations. |
| Sofia had zero integration grants. | Harness could not authorize, scope, or audit the access. |
| Existing host definitions already supported HTTP calls with bearer tokens or API keys. | The catalog was the place to extend, not replace. |

The plan's diagram showed the two paths. The current path ends in a CLI config that "does not sync" to the catalog:

```mermaid
flowchart LR
  subgraph Before["Before: CLI-level only"]
    A1[Phone chat] -->|requests| A2[Sofia on VPS host]
    A2 -->|configures| A3[Codex config<br/>Exa key on VPS]
    A3 --> A4[Direct Exa call]
    A3 -. does not sync .-> A5[Harness catalog<br/>no registered access]
  end
  subgraph After["Proposed: Harness-level"]
    B1[User device<br/>key input] -->|secure link| B2[Owning host<br/>flow and credential]
    B2 -->|registers| B3[Harness module<br/>catalog and grants]
    B3 -->|scoped tools| B4[Agent execution<br/>Codex, Claude, OMP]
  end
```

This finding became a rule in the shipped skill: "A CLI configuration edit alone does not register a Harness connection" ([host-runtime SKILL.md](../skill/host-runtime/SKILL.md)).

### The OAuth callback returned to 127.0.0.1

An earlier Exa authorization link returned to a loopback address. Sofia then reported that Codex was still signed out.

`127.0.0.1` always means "this machine" to whatever resolves it. The browser ran on the user's device, so the callback went to the user's device. The listener was on the VPS host.

```mermaid
sequenceDiagram
  participant U as User device (browser)
  participant P as Provider
  participant V as VPS host (agent + listener)
  V->>U: Authorization link (redirect = 127.0.0.1)
  U->>P: User signs in
  P->>U: Redirect to 127.0.0.1 callback
  Note over U: 127.0.0.1 resolves to the user device.<br/>Nothing listens there.
  Note over V: Listener never receives the code.<br/>Codex stays signed out.
```

Plan v1 states the consequence: "The user device and VPS need an explicit authentication handoff." The shipped worker instructions say "Localhost belongs to this host" and "The user can read this chat on a different machine" ([context.mjs](../source/host/src/integrations/context.mjs), `agentIntegrationInstructions`).

## T3 Code patterns adopted

Before planning, the T3 Code source was researched (v1 cites T3 commit `4549bee918ec8bb877f1e21a82c51d562b178406`). The findings are recorded in [t3-patterns.md](../skill/harness-integrations/references/t3-patterns.md):

| T3 pattern | Source | How Harness applies it |
| --- | --- | --- |
| Provider protocols and account ownership live in adapters. Each provider instance has its own account lifecycle. | [Provider constraints](https://github.com/pingdotgg/t3code/blob/main/docs/internals/providers.md) | Provider details stay in the agent-created definition. Harness core has no provider names. |
| An app-owned MCP endpoint is injected into provider sessions. Its credential is scoped to environment, thread, provider instance, and provider session. | [MCP session design](https://github.com/pingdotgg/t3code/blob/main/docs/orchestration-v2/orchestrator-mcp-server.md) | Agents use the existing worker broker (`harness-host broker ...`). Access is scoped to host, worker, definition revision, and operations. |
| The client returns login callbacks to the owning environment when the provider listens on another machine. | [Provider constraints](https://github.com/pingdotgg/t3code/blob/main/docs/internals/providers.md) | Connections belong to the owning host. Navigation links carry a `hostId` and the clients switch to that host first. |
| External agents discover the environment through its MCP address. Authentication requires HTTPS or host-local localhost. | [Outside agents](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md) | Agents read `integration.context` for host identity and the supported contract. The definition contract asks for HTTPS docs, source, and MCP endpoints. |

The plans also named T3's connection runtime: one connection owner per environment, shared reconnect handling, and no automatic replay of mutations (v1 "Research and draft", v2 "Evidence and draft").

Harness kept the principles, not the code. The research note says Harness applies them "through its existing worker broker, owner credential store, and host connection protocol". It also limits the claim: "Supported managed setup currently uses API keys. Existing Codex callback login remains available through its provider module." The shipped `integrationContext` reports `authentication: ["apiKey", "bearer"]` and `transports: ["http", "mcp", "cli"]` ([context.mjs](../source/host/src/integrations/context.mjs)).

## User requirements timeline

The user gave four requirements in sequence, then approved.

```mermaid
timeline
  title Requirements and plan drafts
  Original request : Skill for multi-machine agents and tool integration : Plan v1 "Harness Integration Standard"
  Requirement 1 : Agents build their own flows, no hard-coded integrations : Plan v2 "Agent Built Integrations"
  Requirement 2 : Prefer CLI + API key, request key in Integrations : Plan v3 "Agent Built Integrations" (CLI first)
  Requirement 3 : Simplicity, clear bullets and links : Plan v4 "Simple Agent Integrations"
  Requirement 4 : Right context, instructions and tools for agents : Addressed before approval
  Approved : Plan v4 approved : Implementation and delivery (PR #2)
```

| # | Requirement | Acceptance the user stated |
| --- | --- | --- |
| 1 | Agents create their own integration flows. Harness must not hard-code integrations. Harness provides shared machinery: credentials, callbacks, permissions, persistence, tool execution. | An agent creates and registers a previously unseen integration without changing Harness core or rebuilding the app. |
| 2 | If a CLI with an API key is easier (as with Sofia and Exa), always prefer it. Request the key in the app's Integrations tab. | A missing key creates a credential request in Integrations. Entering it resumes the agent's saved setup flow. |
| 3 | Prefer simplicity. Always give the user clear bullet points and links for every action and for app navigation. | Links go to the app page, the provider's setup page, and the next action. Integration links needed a shared route; iOS handled only pairing links. |
| 4 | Agents get the right context, instructions, and tools: host, machine and account, app navigation, available capabilities, granted access, and the integration workflow. | Not stated as a separate test in the plans (see note below). |

> **Note on requirement 4.** The dossier contains four plan files. Requirement 4 has no separate plan file here. The v4 text covers it only with "Include the integration skill in every Codex, Claude, and OMP worker start". It is not clear whether a later revision was produced and not exported, or whether the user approved v4 with requirement 4 folded in. The shipped code does implement it (see [From plan to shipped code](#from-plan-to-shipped-code)).

## How the plan evolved

All four drafts are dated 2026-11-08. Each draft page shows the status "Awaiting approval", because that was its state when exported. v4 is the one the user approved. See [plans/README.md](../plans/README.md) for how to open them.

### v1 · Harness Integration Standard

[v1-initial-plan.html](../plans/v1-initial-plan.html). Response to the original request.

- **Idea:** one supported Harness method to connect tools on the correct host. Harness builds the integrations.
- **Scope:** a versioned definition; a host integration module extending the capability catalog and broker; authentication transactions for API keys, device flows, and OAuth callbacks; an MCP transport for remote HTTP and approved local processes; a credential lifecycle with refresh.
- **Providers:** two acceptance providers, built by Harness. Exa: import the existing credential into the host store, grant Sofia search, prove a search through Harness. GitHub: start from an empty profile and use the GitHub CLI device flow ("Managed GitHub CLI device flow" was the recommended option over a new GitHub App).
- **Skill placement:** general machine guidance at user scope. Harness procedures in `.agents/skills/harness-integrations/`, included in every worker start for Codex, Claude, and OMP.
- **Cleanup:** remove only the migrated Exa entry from the managed Codex profile after verification.
- **Problem with v1 (per requirement 1):** each provider would be Harness work. Agents could not add new integrations themselves.

### v2 · Agent Built Integrations

[v2-agent-built-flows.html](../plans/v2-agent-built-flows.html). Triggered by requirement 1.

- **Ownership flips.** A new "Who creates each part" table: Harness provides discovery, registration, credential storage, consent, callback delivery, scoped execution, durable state, and receipts. The agent researches the provider, builds the integration, registers it, and tests it. The user supplies keys or consent.
- **Integration package.** A versioned package with identity and source, transport, connection flow, provider logic (declarative, or versioned adapter entry points for custom code), tools and effects, discovery and recovery, and verification.
- **New rule:** "Adding a provider must not require a new Harness provider branch, custom screen, or application rebuild."
- **New decision:** "Register versioned integration packages" (recommended) against "Generate a Harness patch for every provider" (rejected: it needs a platform release per provider).
- **New acceptance:** an extra provider fixture that the runtime did not anticipate must work without changes to Harness core. Exa and GitHub must use the same package interface as future agents.
- **Callback rule made explicit:** "A loopback callback resolves on the user device. Use a supported helper or secure submission when the owning host differs."

### v3 · Agent Built Integrations, CLI and API key first

[v3-cli-api-key-first.html](../plans/v3-cli-api-key-first.html). Triggered by requirement 2. Same structure as v2.

- **Setup preference:** "Prefer the simplest supported CLI setup with an API key when it provides the requested access."
- **New package section, "Credential request":** protected fields, required access, and the official key creation link, bound to one integration and owning host.
- **Integrations tab:** missing keys are requested there, stored on the owning host, and the saved flow resumes.
- **OAuth demoted:** OAuth or a device flow only "when required, explicitly requested, or simpler for the requested access".
- **Secret handling:** "API keys do not enter chat, agent arguments, logs, or receipts. The agent receives a credential reference and connection result."
- **New acceptance:** an API-key test requests the key in Integrations and continues without browser authorization. An invalid key shows an actionable error, and replacing the key resumes the same saved flow.
- **Exa acceptance changed:** "the simplest supported CLI setup" with the existing credential imported.

### v4 · Simple Agent Integrations (approved)

[v4-approved-simple-integrations.html](../plans/v4-approved-simple-integrations.html). Triggered by requirement 3. The plan is shorter: 7 sections instead of 8, and the package and decision tables are gone.

- **"Package" becomes "definition".** "Agents use existing tools and create only the integration definition they need." Adapter code only "when existing tools cannot supply the required behavior".
- **Reuse over new machinery.** "Reuse the existing catalog, credential store, and run broker." Use existing CLI and MCP clients.
- **New section, "Every user action has a destination":** five standard action links (see below), one shared app route for navigation links, and a check of their destinations on desktop and iOS.
- **iOS gap named:** "The inspected iOS handler currently supports pairing links. Integration navigation requires implementation and testing before agents can promise those links."
- **Decisions reduced to one.** Earlier decisions (packages vs patches, skill placement) are recorded as the user's instructions. Only the delivery endpoint is left to choose.

### Change summary

| Topic | v1 | v2 | v3 | v4 |
| --- | --- | --- | --- | --- |
| Who builds a provider | Harness | Agent (package) | Agent (package) | Agent (definition) |
| Provider-specific code | Inside Harness adapters | Package adapter entry points | Package adapter entry points | Only if existing tools cannot do it |
| Preferred auth | API key, device flow, OAuth | Generic methods | CLI + API key first | CLI + API key first |
| Where keys are entered | Not specified | "Consent or key input" on user device | Integrations tab | Integrations tab |
| User guidance | Status and recovery in clients | Progress and prompts from package | Errors in selected integration view | Five standard action links via one shared route |
| GitHub test | Device flow from empty profile | Agent creates GitHub package | Key entry or consent in Integrations | No saved GitHub package or credentials |
| Unseen-provider fixture | No | Yes | Yes | Yes |
| Open decisions | 3 | 3 | 3 | 1 (delivery endpoint) |

## What v4 commits to

### Scope

From "Small implementation scope" and "What changes":

- Extend the existing catalog with a versioned integration definition and lifecycle commands.
- Agents register definitions with no provider branch, custom screen, or app rebuild.
- A definition supplies metadata, setup, credential fields, tools, a live probe, and recovery actions. Existing tools run its flow.
- Bind credential requests, grants, connection state, and receipts to the owning host and integration.
- Resume the saved connection flow when the user enters a key in Integrations.
- Browser authentication only when required, explicitly requested, or simpler.
- Reuse credential renewal and transport recovery. Check outcomes before retrying uncertain mutations.
- Include the integration skill in every Codex, Claude, and OMP worker start.
- General machine guidance stays at user scope. Harness procedures and provider definitions stay in the owning project.

### The five user actions

| Action | Destination |
| --- | --- |
| Open this integration | The selected integration on its owning host |
| Create your key | The official provider page, with the required permissions |
| Enter your key | The protected field in Integrations |
| Check the connection | The app action, with its result |
| Continue with your agent | The relevant conversation after setup |

Show only the actions the user needs. Status and errors must name the next action. Credentials never enter chat, links, logs, or receipts.

### Acceptance tests ("Done when")

1. A fresh agent creates and registers an integration through the skill without changing Harness core.
2. Sofia uses Exa through Harness with the simplest supported setup. App status shows the same connection.
3. The user's GitHub test starts with no saved Harness GitHub package or credentials.
4. An additional provider fixture works without runtime changes.
5. API-key setup requests the key in Integrations and resumes without unnecessary browser authorization.
6. User instructions are clear bullets. Every app and provider link reaches its stated destination on the user device.
7. Wrong-host links cannot open or change another connection. Secrets never appear in links or conversation history.
8. Access survives a new agent session, client reconnect, and controlled host restart. Revocation blocks the next call.
9. Invalid keys, callback replay, cancellation, expiry, missing permissions, quotas, and transport failure show actionable recovery.
10. The same definition works through Codex, Claude, and OMP with the required project and worker grants.

Process gates: extend `.agents/verification.yaml` with these journeys and keep existing blocking gates; run Node, Rust, TypeScript, Swift, client, and compatibility checks at the delivered revision; independent behavior and maintainability review; native iOS evidence through device tools; record any missing credential, device, check, or review as an explicit delivery blocker.

### Delivery decision

- **Recommended and chosen:** deliver to the existing installation: reviewed source to main, updated Mac and iOS packages, and the dedicated VPS identity. Keep pairing and conversations.
- **Alternative:** a reviewable branch only.

### Non-goals and limits

v4 has no "non-goals" heading. These limits are stated in its text:

- No provider branch, custom screen, or app rebuild per provider.
- No new adapter code when existing CLI or MCP tools are enough.
- No browser authorization when an API key is enough.
- Live acceptance is limited to one bounded Exa search and GitHub identity and repository reads.
- The GitHub test "does not authorize changes to GitHub repositories".

### Risks

v4 has no "risks" heading either. The risks it names in its text:

| Risk | Plan response |
| --- | --- |
| Exa can charge for its search. | One bounded search only. |
| iOS handled only pairing links. | Build and test integration navigation before agents promise those links. |
| A link opens or changes a connection on the wrong host. | Wrong-host links must fail (acceptance test 7). |
| Secrets leak into chat, links, logs, or receipts. | Agents get only a credential reference and a connection result. |
| A retried mutation runs twice. | Check outcomes before retrying uncertain mutations. |
| A required credential, device, or check is missing at delivery. | Stop and record it as an explicit blocker. |

## From plan to shipped code

This is a short map. Later documents go into detail.

- **Requirement 1 (agent-built):** agents call `integration.create` with a version 2 definition, then `integration.request` and `integration.execute` through the worker broker ([api.mjs](../source/host/src/workers/api.mjs), [definition.mjs](../source/host/src/integrations/definition.mjs)). Transports are `http`, `mcp`, and `cli`.
- **Requirement 2 (API key in Integrations):** `integration.request` creates a connection row in state `needsKey` and returns navigation links, never credentials ([connections.mjs](../source/host/src/integrations/connections.mjs)). Other states in that file include `checking`, `connected`, `unavailable`, `quotaReached`, `scopeDenied`, `expired`, and `disconnected`.
- **Requirement 3 (links):** a shared `harness://integration?hostId=…&connectionId=…` and `harness://agent?hostId=…&workerId=…` route. iOS parses it in [IntegrationNavigation.swift](../source/ios/Core/Model/IntegrationNavigation.swift) and `HarnessStore.handleDeepLink` ([HarnessStore.swift](../source/ios/App/HarnessStore.swift)), which before the PR accepted only `harness://pair`. Desktop parses it in [navigationTarget.ts](../source/desktop/src/features/connections/navigationTarget.ts) and switches host in `selectIntegrationHost` ([navigation.ts](../source/desktop/src/features/connections/navigation.ts)).
- **Requirement 4 (context):** `agentIntegrationInstructions` adds a `<harness_environment>` block to worker starts with host, platform, worker, provider, account, workspace, and project. It includes the skill only when the broker is available to that turn. `integrationContext` answers `integration.context` with the same identity, the supported transports and authentication, the definition contract, and the workflow steps ([context.mjs](../source/host/src/integrations/context.mjs)).
- **Narrowed from v4:** v4 allowed browser authentication "when required". The shipped contract advertises only `apiKey` and `bearer`. Codex callback login stays in its own provider module ([t3-patterns.md](../skill/harness-integrations/references/t3-patterns.md)).
- **Acceptance status:** Sofia's Exa definition was created through the new broker, one bounded search passed, and the connection survived a service restart. The old Codex-only Exa entry was removed. GitHub was left unconnected on purpose for the user's "Connect GitHub from scratch" test.
