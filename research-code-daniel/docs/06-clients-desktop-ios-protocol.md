# 06 · Clients and protocol: desktop, iOS and the wire contract

This document covers the client side of PR #2: what the desktop app (Tauri), the iOS app (SwiftUI) and the shared `protocol/` package do with agent-built integrations. It also covers the `harness://` navigation links that agents put in chat so the user lands on the right host and the right integration.

The host side (connection records, the broker, receipts, worker context) is documented elsewhere in this dossier. This page starts where the host returns a connection row to a client.

> All file links point at the snapshot in [`../source`](../source). It was taken at the merge commit, so it shows the merged state.

---

## 1. What the clients had to deliver

The approved plan ([v4](../plans/v4-approved-simple-integrations.html)) sets four requirements for the clients:

- Request missing keys **in the Integrations tab**, never in chat.
- Give the user **short action bullets with direct app links and official provider links**.
- **Generate navigation links through one shared app route. Check their destinations on desktop and iOS.** The plan also notes: *"The inspected iOS handler currently supports pairing links. Integration navigation requires implementation and testing before agents can promise those links."*
- **Wrong-host links cannot open or change another connection. Secrets never appear in links or conversation history.**

The worker skill shipped to agents ([host-runtime SKILL.md](../skill/host-runtime/SKILL.md)) gives agents the matching rules: *"Return the provided action links as short user-facing bullets"*, *"Request missing keys in the Integrations tab. Never ask for a key in chat"*, and *"Use app-provided navigation links. Do not invent routes or expose credentials in links."*

---

## 2. Integration work and carried-along work

PR #2 also included work that had already been deployed and had to be kept (mobile primary-source UI, Codex callback login, model selection, teams, creator and generation submission). Many client files in the diff belong to that work, not to integrations. Use this table to tell them apart.

| Area | Integration feature (this PR's purpose) | Carried-along work |
|---|---|---|
| Desktop React | `features/connections/*` (managed connections, navigation, Markdown links), `App.tsx` link wiring, `WorkerInbox`/`InboxEntry` requested view, `AgentMarkdown` link plugin, `workerHost.ts` driver type, `ipcMocks.ts` | — |
| Desktop Rust | `worker_host/request.rs` (`integrations.*` route) | `control.rs` generation routes, `worker_host/creator_owner.rs`, `worker_host/owner_cli.rs` creator action, `creative/generation/link.rs`, `creative/generation/engine.rs`, `creative/handoff.rs` |
| Desktop build | `scripts/prepare-worker-runtime.mjs` now copies `host/skills` into the bundled worker runtime (this ships the worker skill) | — |
| iOS | `ManagedIntegration.swift`, `IntegrationNavigation.swift`, `ManagedIntegrationSections.swift`, the integration parts of `WorkspaceIntegrationsView.swift` and `WorkspaceIntegrations.swift`, `HarnessStore.handleDeepLink`, the `.integrations(connectionId:)` route, Demo client `integrations.*` fixtures, integration tests | Personal workspace (Inbox, agents, teams, chat cache), agent chooser and profile, browser watch, Creator, generation submission, `SuiteHeader`, `WorkspaceZones`, Rail/Home removal |
| Protocol | `integrations` commands in `host-commands.mjs`, `integrations.*` and `catalog.integrations` in `workspace.mjs`, the matching JSON schemas | `provider-setup.mjs` (Codex callback login), `provider-models.mjs` (model selection), `teams.mjs`, `browser-observation.mjs`, generation `handoffId`/`submissionId`, `bin/link-client.mjs` generation commands |

Two notes:

- The recorded core patch ([agent-built-integrations-core.patch](../patches/agent-built-integrations-core.patch)) also contains the desktop Rust creator/generation changes (`control.rs`, `generation/link.rs`, `engine.rs`, `handoff.rs`). It is therefore not a pure integration patch. It contains no iOS or protocol files. Those are only in the full [PR diff](../patches/pr-2-merged.diff).
- Many iOS files (for example `WorkspaceIntegrationsView.swift`) are new files in this PR that hold both kinds of code. The split above is by content, not by file.

---

## 3. Architecture: how a client reaches the owning host

A connection lives on the host that owns the agent (for example, Sofia on the VPS host). Every client action goes to **that** host, and every row it returns carries that host's `hostId`.

```mermaid
flowchart LR
  subgraph Desktop["Desktop app (MacBook)"]
    UI["ManagedConnections.tsx<br/>managed.ts"] -->|"invoke worker_host_request<br/>action integrations.*<br/>expectedHostId"| RS["Rust request.rs<br/>route() → POST /api/integrations/{action}"]
  end
  RS -->|"loopback HTTP + control token<br/>x-harness-host-id header"| LD["Local host daemon<br/>client/api.mjs"]
  LD -->|"header = local"| LOCAL["Local integration owner API<br/>integrationConnections.ownerRequest"]
  LD -->|"header = selected remote host<br/>hosts.execute(…, 'integrations', action)"| LINK1["Link RPC<br/>host.read / host.command"]
  subgraph Phone["iOS app"]
    IOS["ManagedIntegrationSections<br/>WorkspaceIntegrationsView"] -->|"PersonalWorkspaceStore.read/mutate"| LL["LiveLinkClient.workspaceRequest<br/>workspace.read / workspace.mutate"]
  end
  LINK1 --> REMOTE["Owning host (e.g. VPS)<br/>rpc.mjs → integrationConnections.ownerRequest"]
  LL -->|"Link RPC, idem = receipt ULID"| REMOTE
```

What this shows:

- **Desktop** calls the Tauri command `worker_host_request` with `action: "integrations.list" | "integrations.connect" | "integrations.check" | "integrations.disconnect"`. [request.rs](../source/desktop/src-tauri/src/worker_host/request.rs) allows only those four actions and maps them to `POST /api/integrations/{action}` with `wrapped: true` (the client reads `body.result`). The local daemon either handles the call itself (header `local`) or forwards it to the selected remote host. If the header does not match the daemon's selected host, the daemon rejects the call with *"The selected host changed. Refresh before continuing."*
- **iOS** sends `workspace.read` (for `integrations.list`) or `workspace.mutate` (for connect, check and disconnect) over the encrypted Link session to the paired host. The host's `mobile-workspace.mjs` sends `integrations.*` to `integrationRequest`, and the Link `idem` becomes the `requestId`.

### The connection row (shared by both clients)

The desktop type `ManagedConnection` in [managed.ts](../source/desktop/src/features/connections/managed.ts) and the iOS struct `ManagedIntegration` in [ManagedIntegration.swift](../source/ios/Core/Model/ManagedIntegration.swift) decode the same shape. The host builds it in `view()` in [connections.mjs](../source/host/src/integrations/connections.mjs):

| Field | Meaning |
|---|---|
| `id` | Connection id (the `connectionId` in links and actions) |
| `hostId` | Owning host. Desktop rejects rows whose `hostId` differs from the selected remote host (it skips this check for the local host). iOS drops rows whose `hostId` is not the active host |
| `workerId` | Agent that requested the connection |
| `integrationId`, `revision` | Agent-built definition the connection uses |
| `name` | Display name from the definition |
| `state` | One of the states below |
| `checkedAt` | Last probe time (ms) or `null` |
| `operations` | Operations the connection covers |
| `setup` | `{ label, guideUrl, permissions[] }`: key field label, official provider page, required permissions |
| `probeCost` | Plain-language cost of one connection check |
| `actions` | `[{label, url}]`: `"Open this integration"` (`harness://integration…`), `"Create your key"` (provider `guideUrl`), `"Continue with your agent"` (`harness://agent…`) |

### States and the text users see

Both clients show the same text for each state (desktop `labels` in [ManagedConnections.tsx](../source/desktop/src/features/connections/ManagedConnections.tsx), iOS `statusText` in [ManagedIntegration.swift](../source/ios/Core/Model/ManagedIntegration.swift)):

| `state` | User text | Controls shown |
|---|---|---|
| `needsKey` | Enter your key to continue. | Key field, "Connect and continue", "Create your key" link |
| `checking` | Checking access… | Key field (desktop shows it in every state except `connected`) |
| `connected` | Connected | "Check connection", "Disconnect" |
| `disconnected` | Disconnected | Key field |
| `expired` | Replace the expired key. | Key field (a new key queues a fresh continuation on the host) |
| `scopeDenied` | Check the key's permissions. | Key field, and on desktop "Retry connection check" |
| `quotaReached` | Check your provider quota, then retry. | Key field, and on desktop "Retry connection check" |
| `unavailable` | Check your key and provider connection, then retry. | Key field, and on desktop "Retry connection check" |

Both clients poll the list every **3 seconds** while the screen is open: desktop through `refetchInterval: 3000` in `useManagedConnections`, iOS through the loop in the `.task` of `WorkspaceIntegrationsView`. A state change on the host (for example `checking` → `connected` after a probe) therefore shows up without a manual refresh.

---

## 4. The navigation link scheme

### Grammar

Exactly two link forms exist. Only the host creates them, in `view()` in [connections.mjs](../source/host/src/integrations/connections.mjs):

```
harness://integration?hostId=<hostId>&connectionId=<connectionId>
harness://agent?hostId=<hostId>&workerId=<workerId>
```

Both clients validate a link with the same rules: desktop `parseIntegrationLink` in [navigationTarget.ts](../source/desktop/src/features/connections/navigationTarget.ts), iOS `IntegrationNavigation.init?(url:)` in [IntegrationNavigation.swift](../source/ios/Core/Model/IntegrationNavigation.swift).

- The scheme is `harness` and the URL host is exactly `integration` or `agent`.
- No user, password, port, fragment or path.
- **Exactly two query parameters.** One is `hostId`. The other is `connectionId` for `integration` or `workerId` for `agent`. A repeated key, an extra key (for example `secret=`) or the wrong id key rejects the link.
- Each value matches `[A-Za-z0-9_-]{1,128}`, so `../other` and similar values are rejected.

The fixed parameter count means a link cannot carry a key or any other extra data. A link only names a place in the app. Any change still needs the user to act on the Integrations screen.

### Route table

| Link | Desktop result | iOS result |
|---|---|---|
| `harness://integration?hostId=H&connectionId=C` | `{hostId: H, view: "integrations", connectionId: C}`. Opens Inbox, switches to host H, shows the Integrations view, and scrolls to the element `connection-C` | `.integration(C)`. Switches to host H, pushes `HarnessRoute.integrations(connectionId: C)`, which shows `WorkspaceIntegrationsView(selectedConnectionId: C)` and scrolls to section id `C` |
| `harness://agent?hostId=H&workerId=W` | `{hostId: H, view: "messages", workerId: W}`. Opens Inbox, switches to host H, shows the messages view with agent W selected | `.agent(W)`. Switches to host H, pushes `HarnessRoute.workspaceChat(.agent(W))` under the Inbox tab |
| `harness://pair?code=…` (existing) | Not handled by this parser | Existing pairing flow in `HarnessStore.handleDeepLink` (runs after the integration check) |
| Anything else | Rejected; the click is not intercepted | Rejected; no navigation |

### Opening a link

```mermaid
sequenceDiagram
  participant Agent as Agent reply / Integrations row
  participant D as Desktop (App.tsx)
  participant I as iOS (HarnessStore)
  Agent->>D: click <a href="harness://integration?...">
  D->>D: useIntegrationNavigation: capture-phase click → parseIntegrationLink
  D->>D: onOpenInbox() (abort if it returns false)
  D->>D: selectIntegrationHost(target)
  Note right of D: local hostId? → select null (local)<br/>else must be a connected host,<br/>then hostConnections("select")
  D->>D: setInboxRequestedView({...target, requestId})
  D->>D: WorkerInbox → Integrations(selectedConnectionId) → scrollIntoView
  Agent->>I: tap harness:// link (system URL scheme)
  I->>I: RootView.onOpenURL → handleDeepLink → IntegrationNavigation(url:)
  I->>I: current host ≠ hostId? → selectHost(hostId) (saved paired computer only)
  I->>I: guard host now matches, then navigate(to: route)
```

If a link names a host the client cannot reach, nothing changes and the user sees a message:

- Desktop: *"Could not open this link. Check that its computer is connected."* (an `ActionNotice` in `App.tsx`; `selectIntegrationHost` throws *"This computer is not connected"*).
- iOS: *"Could not open this link. Connect its computer in Settings first."* (`selectHost` throws when the `hostId` is not a saved paired computer or its credentials are missing).

---

## 5. Desktop (React, `desktop/src`)

### `features/connections/`

| File | What it does |
|---|---|
| [managed.ts](../source/desktop/src/features/connections/managed.ts) | `managedConnections(hostId, action, input)`. Calls `worker_host_request` with `action: "integrations.<action>"` and `expectedHostId: hostId ?? "local"`. Mutations get a fresh `requestId: crypto.randomUUID()`. It checks every returned row (`valid()`): required fields, a known `state`, a string `operations` array, `setup`, `actions`, and **`row.hostId === hostId` when a remote host is selected**. Otherwise it throws `"Invalid integration connection response"`. |
| [ManagedConnections.tsx](../source/desktop/src/features/connections/ManagedConnections.tsx) | `useManagedConnections(hostId, enabled)` (a React Query under `serverKeys.host(hostId, "integration-connections")` that polls every 3 s) and the `ManagedConnections` list ("Agent integration requests"). Each `Connection` is an `<article id="connection-{id}">` with the status pill, status text, "Last checked", bullets ("Required access: …", "Create your key on the provider website." through `openUrl`, "Connection check: {probeCost}"), a `type="password"` key field labelled `setup.label`, and the action buttons. **The key is cleared from state before the request is sent** (`const secret = key; setKey("")`). From `row.actions` it renders only "Continue with your agent". If `selectedId` is set, it scrolls that row into view. |
| [Integrations.tsx](../source/desktop/src/features/connections/Integrations.tsx) | The Integrations panel. It shows `ManagedConnections` above the catalog once loaded. `mergeCatalog` now keeps names and icons from native records, and treats `http`, `mcp` and `cli` drivers with `executable: true` as executable (before, only `http`). Catalog rows whose `integrationId` already has a managed connection are hidden, so each integration appears once. It accepts a new `selectedConnectionId` prop. |
| [navigationTarget.ts](../source/desktop/src/features/connections/navigationTarget.ts) | `IntegrationNavigation` type and `parseIntegrationLink`. Pure parsing with no Tauri dependency, so Markdown code can import it. |
| [navigation.ts](../source/desktop/src/features/connections/navigation.ts) | `selectIntegrationHost(destination)`: reads `hostConnections("status")` and the local host id (`host.status` with `expectedHostId: "local"`). If the link names the local host it selects `null`. Otherwise the host must be among the connected hosts, and it is selected with `hostConnections("select")` and `setHostCatalog`. `useIntegrationNavigation(navigate)`: a document-level **capture-phase** click listener. It catches any `<a>` whose `href` starts with `harness:` and parses it. If the parse succeeds it calls `preventDefault()` and `navigate`, and returns an error string on failure. |
| [markdownLinks.ts](../source/desktop/src/features/connections/markdownLinks.ts) | Keeps valid app links through the Markdown sanitizer. `harnessMarkdownLinks()` is a rehype plugin that runs **before** `sanitize`. It rewrites a valid `harness://` href into `#harness-action=<encoded>`, which the sanitizer keeps. `appMarkdownHref(href)` decodes it and **validates it again**, and returns `undefined` for anything invalid. |

### Wiring outside the folder

- [AgentMarkdown.tsx](../source/desktop/src/features/sessions/ui/AgentMarkdown.tsx): `harnessMarkdownLinks` is placed between `raw` and `sanitize` in both `MARKDOWN_REHYPE_PLUGINS` and `INBOX_MEDIA_REHYPE_PLUGINS`. `MarkdownLink` resolves its `href` through `appMarkdownHref`. As a result, an agent bullet such as `- [Enter your key](harness://integration?hostId=…&connectionId=…)` renders as a real link (see [AgentMarkdown.test.ts](../source/desktop/src/features/sessions/ui/AgentMarkdown.test.ts)).
- [WorkerInbox.tsx](../source/desktop/src/features/personal-inbox/WorkerInbox.tsx): assistant messages and streaming replies now render through `AgentMarkdown` instead of plain `<p>`. Without this change, agent links in the Inbox would be plain text. A `requestedView` now carries `view` (`"integrations"` or `"messages"`) plus an optional `workerId` (that agent is selected) or `connectionId` (passed to `Integrations` as `selectedConnectionId`). [InboxEntry.tsx](../source/desktop/src/features/personal-inbox/InboxEntry.tsx) widens the prop type to match.
- [App.tsx](../source/desktop/src/app/App.tsx): adds `onIntegrationNavigate` (`onOpenInbox()` → `selectIntegrationHost(target)` → `setInboxRequestedView({...target, requestId: Date.now()})`). It also mounts `useIntegrationNavigation` and shows its error in an `ActionNotice`. The `requestId` timestamp makes repeated clicks on the same link fire the effect again.
- [workerHost.ts](../source/desktop/src/platform/tauri/workerHost.ts): `CatalogItem.driver` widens from `"native" | "http"` to also include `"mcp" | "cli"`.
- [ipcMocks.ts](../source/desktop/src/test-support/ipcMocks.ts): the test IPC mock returns `[]` for `integrations.list`.
- [prepare-worker-runtime.mjs](../source/desktop/scripts/prepare-worker-runtime.mjs): copies `host/skills` (next to `bin` and `src`) into the packaged worker runtime, so the desktop-hosted daemon can give workers the host-runtime skill.

---

## 6. Desktop (Rust, `desktop/src-tauri/src`)

### Integration routing

- [worker_host/request.rs](../source/desktop/src-tauri/src/worker_host/request.rs): `route()` gains an `integrations.` branch that accepts only `list`, `connect`, `check` and `disconnect` (any other action returns *"Unknown integration action"*). The branch maps to `POST /api/integrations/{action}`, `wrapped: true`. As for every route, input containing `userId` is refused (*"User identity is assigned by Harness"*). `proxy_for_host` sends the request to the local daemon over loopback with the control token and an `x-harness-host-id` header. That header makes the daemon refuse a request meant for a host other than the selected one.

That is the only integration change on the Rust side. The `integrations.inspect/check-input/connect/check/disconnect` arms in `control.rs` belong to the existing native connectors and were not changed by this PR.

### Carried-along creator and generation work

These files are in the PR and in the recorded core patch, but they implement phone-side Creator and generation submission, not integrations:

| File | Purpose |
|---|---|
| [control.rs](../source/desktop/src-tauri/src/control.rs) | In the `link-host` namespace (the authenticated loopback transport), `generation.catalog`, `generation.prepare` and `generation.start` now go to `creative::generation::link::handle`. |
| [creative/generation/link.rs](../source/desktop/src-tauri/src/creative/generation/link.rs) | `LinkGeneration`: prepare-then-confirm generation for phones. A preparation is saved per `(device_id, idem)` in `link-preparations.sqlite` with a request hash, account and estimate, and **expires after 5 minutes**. `start` requires the matching `preparationId` and refuses with reason codes such as `confirmation_required`, `preparation_expired`, `preparation_mismatch`, `idempotency_mismatch`, `reference_changed` and `account_changed`. Gated on the image-generation connector being available (`connector_unavailable`). |
| [creative/generation/engine.rs](../source/desktop/src-tauri/src/creative/generation/engine.rs) | `Engine::start_confirmed(req, expected)` queues the job only if the current estimate equals the confirmed one (`estimate_changed`). `JobRequest` is now `Serialize` ([types.rs](../source/desktop/src-tauri/src/creative/generation/types.rs)). |
| [creative/handoff.rs](../source/desktop/src-tauri/src/creative/handoff.rs) | `create_with_request(…, request_id)`: the handoff id is derived from the SHA-256 of the request id. A retry with the same input returns the saved package. A reused id with different input returns `conflict`. |
| [worker_host/creator_owner.rs](../source/desktop/src-tauri/src/worker_host/creator_owner.rs) | Owner-CLI `creator` action with operations `assets`, `import`, `briefs`, `brief`, `handoffs`, `handoff`, `submit` and `approve`, over the canonical Creator store for a project path. `discovery()` publishes its input schema. |
| [worker_host/owner_cli.rs](../source/desktop/src-tauri/src/worker_host/owner_cli.rs) | Registers `"creator"` in owner discovery and dispatch. |

---

## 7. iOS (`ios/`)

### Models and navigation

- [ManagedIntegration.swift](../source/ios/Core/Model/ManagedIntegration.swift): the `Codable` connection row (section 3), `statusText`, and the envelopes `IntegrationListResponse` and `IntegrationActionResponse`.
- [IntegrationNavigation.swift](../source/ios/Core/Model/IntegrationNavigation.swift): parses `harness://integration` and `harness://agent` with the desktop rules (exactly two query items, one each of `hostId` and the id field, ASCII letters, digits, `_` or `-`, at most 128 characters). The result is `Destination.integration(id)` or `Destination.agent(id)`.
- [WorkspaceState.swift](../source/ios/App/WorkspaceState.swift): `HarnessRoute` gains `.integrations(connectionId: String?)`, plus the carried-along `.inboxConversation`, `.workspaceChat`, `.workspaceZone` and `.projectTools`. Navigation paths are now kept per `ActionDestination` tab (`inbox`, `agents`) through `pathBinding()`.
- [HarnessStore.swift](../source/ios/App/HarnessStore.swift): `handleDeepLink(_:)` checks `IntegrationNavigation` **before** the existing `harness://pair` branch. If the active host (`settings.pairedComputer?.hostId ?? settings.host?.hostId`) differs from the link's `hostId`, it calls `selectHost(hostId)`. That only works for a saved paired computer whose secrets load, and it replaces the Link client and restarts. It then checks the host again and calls `navigate(to:)`. `navigate` also picks the tab in action mode: chat routes go to `.inbox`; `settings`, `pairing` and `workspaceZone` keep the current tab; every other route, including `.integrations`, goes to `.agents`. The store also gains `personal: PersonalWorkspaceStore`, which is recreated when the client is replaced, and `usesPersonalWorkspace` (the host advertises `personal.inbox.v1`).
- [RootView.swift](../source/ios/App/RootView.swift): `.onOpenURL(perform: store.handleDeepLink)`. `destination(for:)` maps `.integrations(let connectionId)` to `WorkspaceIntegrationsView(selectedConnectionId:)`. After follow-up commit 90d1ecc5, the `.workspaceZone(.integrations)` entry always shows `WorkspaceIntegrationsView`, even with no paired computer (before, it fell back to a "not available yet" placeholder in `WorkspaceZones.swift`).

### Screens (`Features/PersonalWorkspace`)

- [WorkspaceIntegrationsView.swift](../source/ios/Features/PersonalWorkspace/WorkspaceIntegrationsView.swift): the canonical Integrations screen.
  - Without a workspace-capable host it shows *"Connect a computer to check integration access."* and an "Open Settings" button, and still lists the catalog.
  - It shows `ManagedIntegrationSections` first, then catalog rows (`WorkspaceIntegrationRecord.merged`) that are not already a managed connection.
  - The loader is a `.task(id: LoadIdentity(workspace:ready:))`. When the host becomes ready, or the workspace store is replaced, the task restarts. It clears old rows, loads the catalog, and then runs `refreshRequests` every 3 s. This is the "SwiftUI loader fix": before, the task was keyed only on the store and did not restart when the host became ready during startup.
  - `refreshRequests` drops a response if the store was replaced, the active host changed, or any row's `hostId` is not the active host.
  - It scrolls once to `selectedConnectionId` after rows arrive (`scrolledToSelection`).
  - Carried along in the same file: the "Fix with agent" flow (`WorkspaceAgentChooser`, which writes `fixPrompt` into the chosen agent's draft and opens the chat).
- [ManagedIntegrationSections.swift](../source/ios/Features/PersonalWorkspace/ManagedIntegrationSections.swift): one `Section` per connection, with `.id(connection.id)` so a link can scroll to it. Each section shows the status text, "Last checked", "Required access", and, when not connected, a "• Create your key on the provider website" `Link`, a `SecureField` (`integration.key.<id>`) and "Connect and continue". When connected it shows "• Check connection" and "Disconnect". It also shows "Connection check: {probeCost}" and the "• Continue with your agent" link. `perform` refuses to act when `connection.hostId` is not the active host. It removes the key from state before the request, sends `store.personal.mutate("integrations.<action>")`, and discards the result if the store was replaced in the meantime.
- [WorkspaceIntegrations.swift](../source/ios/Features/PersonalWorkspace/WorkspaceIntegrations.swift): `WorkspaceIntegrationRecord` (the catalog seed bundled from the desktop's `catalog_seed_v1.json` through `project.yml`, merged with installed items) and `WorkspaceIntegrationStatus`, which now counts `cli` and `mcp` drivers (as well as `http` and `native`) with `executable == true` as available.
- [PersonalWorkspaceStore.swift](../source/ios/Features/PersonalWorkspace/PersonalWorkspaceStore.swift) (carried along, used by integrations): `read` sends `idem: nil`. `mutate` derives a stable receipt per request (a SHA-256 of the sorted-keys JSON of action and input maps to a ULID kept in `UserDefaults`). A retry of the same request reuses the same `idem`, which lets the host replay its receipt. The receipt is dropped on success or on a final error code (`invalid_params`, `forbidden_project`, `unauthorized`, `not_found`, `conflict`).

### Link clients

- [LinkClient.swift](../source/ios/Core/Link/LinkClient.swift): new `WorkspaceTransport` protocol (`workspaceRequest(action:input:idem:)`). `LinkClient` now also conforms to `GenerationSubmissionTransport`. [LinkClient+Defaults.swift](../source/ios/Core/Link/LinkClient+Defaults.swift) adds a default implementation that throws `featureUnavailable`.
- [LiveLinkClient+Workspace.swift](../source/ios/Core/Link/LiveLinkClient+Workspace.swift): sends `workspace.read` when `idem == nil` and `workspace.mutate` otherwise, with params `{action, input}`, a 45 s timeout, and unwraps `{value}`. [LiveLinkClient.swift](../source/ios/Core/Link/LiveLinkClient.swift) makes `call` non-private so the extensions can use it.
- [DemoLinkClient+Workspace.swift](../source/ios/Core/Link/DemoLinkClient+Workspace.swift): test-only (`HARNESS_TESTING=1` and a base64 `--workspace-fixture` argument). It serves `integrations.list` from the fixture's `connections`. `integrations.connect` and `integrations.check` set the row to `connected`, and `integrations.disconnect` sets it to `disconnected`. It also simulates delays and failures (`catalogDelayMilliseconds`, `hostHelloDelayMilliseconds`, and so on) for the loader tests. [DemoLinkClient.swift](../source/ios/Core/Link/DemoLinkClient.swift) advertises `personal.inbox.v1` (plus the generation capabilities) when a fixture is present.
- Carried along: [LiveLinkClient+GenerationSubmission.swift](../source/ios/Core/Link/LiveLinkClient+GenerationSubmission.swift) and [DemoLinkClient+GenerationSubmission.swift](../source/ios/Core/Link/DemoLinkClient+GenerationSubmission.swift) (`generation.catalog`, `generation.prepare`, `generation.start` with `preparationId` and `submissionId`). The HarnessLink package moves its list of mutating methods into [LinkRequestEncoder.swift](../source/ios/Packages/HarnessLink/Sources/HarnessLink/LinkRequestEncoder.swift) and adds `workspace.mutate`, `generation.prepare` and `session.permissions.set`. Those methods always carry a canonical ULID `idem`. Read methods must not carry one.

### How a link reaches iOS

The `harness` URL scheme was already registered in `CFBundleURLTypes` in [project.yml](../source/ios/project.yml), and the system delivers it to `RootView.onOpenURL`. The rows' "• Continue with your agent" and agent links in chat are SwiftUI `Link`s or attributed-string links. We found no custom `OpenURLAction` in the PR. We assume tapping one goes through the system URL handler back into `onOpenURL`, but we have not confirmed this.

---

## 8. Protocol (`protocol/`)

### `workspace.read` / `workspace.mutate`

[workspace.mjs](../source/protocol/src/workspace.mjs) is new. It defines:

- `WORKSPACE_ACTIONS`: a map from action name to `{ inputSchema, resultSchema, mutating, effect }`. Integration entries are **derived** from `HOST_COMMANDS` (`integrationActions`): every `integrations` command becomes `integrations.<action>` with `requestId` removed from the input (on the Link path the envelope's `idem` supplies it). `list` returns an array of objects; the others return one object. Other integration-related entries: `catalog.integrations` (list installed native and executable integrations) and `credentials.store` (existing owner path for native credentials).
- `WORKSPACE_METHODS`: two Link methods, both `mobile: true` with capability `personal.inbox.v1`. Their `params` is a `oneOf` of `{action: {const}, input}` built **only from actions with the matching `mutating` flag**, so a read cannot carry a mutating action (tested in `workspace.test.mjs`). Unknown actions such as `fetch` and injected `userId` are rejected by the schema.

[methods.mjs](../source/protocol/src/methods.mjs) spreads `WORKSPACE_METHODS` into `METHODS` and adds `personal.models.v1`, `personal.inbox.v1` and `creator.workspace.v1` to `CAPABILITIES`. Carried along: `handoffId` on generation requests, `submissionId` on `generation.start`, and `sample` no longer required in the catalog result.

### Host commands (desktop to remote host)

[host-commands.mjs](../source/protocol/src/host-commands.mjs) adds three lines for the integrations domain:

| Command | Mutating | Input |
|---|---|---|
| `integrations.list` | no (`host.read`) | `{}` |
| `integrations.connect` | yes (`host.command`) | `connectionId`, `secret` (1 to 65,536 characters), optional `requestId` |
| `integrations.check` | yes | `connectionId`, optional `requestId` |
| `integrations.disconnect` | yes | `connectionId`, optional `requestId` |

`hostRequestSchema(mutating)` feeds these into `host.read` and `host.command`. The daemon's `hosts.execute` picks the method from `descriptor.mutating`.

### Carried-along protocol modules

| File | Content |
|---|---|
| [provider-setup.mjs](../source/protocol/src/provider-setup.mjs) | `providers.status/connect/complete/cancel` for the official Codex browser login on the host. `providers.complete` gives the matching loopback callback to the waiting Codex CLI. This is the earlier "login with callback" integration that the original request used as its model. |
| [provider-models.mjs](../source/protocol/src/provider-models.mjs) | `providers.models` (the host account's Codex model catalog) and `sessions.create` pinned to `{provider: "codex", accountId, model}`. |
| [teams.mjs](../source/protocol/src/teams.mjs) | `TEAM_ACTIONS` (list, view, create, configure, submit, pause, archive, cancel, retry) with `readback` and `retry` guidance. `TEAM_OWNER_ACTIONS` is the same set without `userId`. |
| [browser-observation.mjs](../source/protocol/src/browser-observation.mjs) | `BROWSER_OBSERVATION_SCHEMA` for `browser.watch`: `state` (`idle`, `watching`, `controlling`), `owner` (`agent`, `human`), the JPEG frame, and the current `activity`. |

### Generated JSON schemas

The files under [schema/methods](../source/protocol/schema/methods) mirror the JS definitions. The package has a `generate:schemas` script.

- [workspace.read.params](../source/protocol/schema/methods/workspace.read.params.schema.json) / [result](../source/protocol/schema/methods/workspace.read.result.schema.json), [workspace.mutate.params](../source/protocol/schema/methods/workspace.mutate.params.schema.json) / [result](../source/protocol/schema/methods/workspace.mutate.result.schema.json): new.
- [host.read.params](../source/protocol/schema/methods/host.read.params.schema.json): adds `integrations.list`. [host.command.params](../source/protocol/schema/methods/host.command.params.schema.json): adds `integrations.connect/check/disconnect`.
- `generation.*` schema edits: carried along.

[vectors/workspace.json](../source/protocol/vectors/workspace.json) is the shared phone contract. `workspace.test.mjs` checks that it validates against the result schemas and that it is identical (as parsed JSON, `deepEqual`) to the iOS fixture [Tests/Fixtures/workspace.json](../source/ios/Tests/Fixtures/workspace.json).

---

## 9. Tests that cover this surface

| Test | What it covers |
|---|---|
| [navigation.test.ts](../source/desktop/src/features/connections/navigation.test.ts) | Both link forms parse with host and id together. Rejected: duplicate `hostId`, extra `secret`, non-`harness` URLs, paths, `../` values, and an `agent` link that uses `connectionId`. |
| [ManagedConnections.test.tsx](../source/desktop/src/features/connections/ManagedConnections.test.tsx) | The key is requested on the selected host, action links render, and the protected field is cleared on submit. |
| [Integrations.test.tsx](../source/desktop/src/features/connections/Integrations.test.tsx) | New in this PR (run for `cli` and `mcp`): a connected managed connection and a catalog definition with the same ID render as one row with status "Connected". Older cases: agent definitions merge into one catalog without duplicating native integrations, a remote computer never reads local accounts, and cached rows survive a failed read. |
| [AgentMarkdown.test.ts](../source/desktop/src/features/sessions/ui/AgentMarkdown.test.ts) | A Markdown bullet with a `harness://integration` link renders as a clickable `href`. |
| [managed-integrations.spec.ts](../source/desktop/tests/ui/managed-integrations.spec.ts) | Browser UI test. An agent-created row for an unknown provider shows "Create your key" (provider URL) and "Continue with your agent" (`harness://agent…`). The key field is `type="password"`. After "Connect and continue" the status reads "Connected", the field is gone, and the key text does not appear anywhere in the Inbox panel. |
| [IntegrationNavigationTests.swift](../source/ios/Tests/IntegrationNavigationTests.swift) | iOS parser keeps the host identity and rejects ambiguous or secret-carrying links. |
| [WorkspaceIntegrationTests.swift](../source/ios/Tests/WorkspaceIntegrationTests.swift) | Catalog seed and icons, `cli`/`mcp` drivers count as available, the refresh keeps confirmed items, and the fix prompt is bounded. |
| [CombinedReleaseUITests.swift](../source/ios/UITests/CombinedReleaseUITests.swift) | `testAgentConnectionKeepsTheCatalogAndUsesAProtectedCredentialField` (secure field, connect, "Connected", key field gone, catalog still shown). `testUnpairedComputerStillShowsTheCatalogAndASettingsAction`. `testOpenCatalogDuringStartupLoadsRequestsWhenTheHostBecomesReady` (the loader fix). |
| [workspace.test.mjs](../source/protocol/test/workspace.test.mjs), [schema.test.mjs](../source/protocol/test/schema.test.mjs) | The phone contract vector, read/mutate separation, and the method-to-capability map including `workspace.read/mutate → personal.inbox.v1`. |

---

## 10. Notes and open points

- **Host id format.** Links are accepted only when `hostId` matches `[A-Za-z0-9_-]{1,128}`. The host sets `hostId` from its own identity. We did not check that every possible host id fits this pattern. An id with other characters would produce links that both clients reject.
- **Desktop shows less than the host returns.** The host returns three `actions`, but `ManagedConnections` renders only "Continue with your agent". It renders "Create your key" from `setup.guideUrl`, and does not render "Open this integration" because the user is already on that screen. Agents are expected to put "Open this integration" in chat.
- **iOS sends integration links to the Agents tab.** `navigate(to: .integrations(...))` falls into the `default` case and sets `destination = .agents`. Chat links go to Inbox. This is how the code behaves; we do not know whether it was a deliberate choice.
- **Retry identity differs between clients.** Desktop creates a new `requestId` for every click. iOS reuses one persisted receipt for identical action and input until the request succeeds or fails for good. Both rely on the host's durable receipts for exact-retry replay.
- **Validation numbers** (3,802 desktop tests, 115 iOS unit tests, 4 native UI checks, and so on) come from the delivery report. They were not re-run for this dossier.
