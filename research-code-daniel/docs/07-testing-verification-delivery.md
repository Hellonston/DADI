# 07 · Testing, verification and delivery

This page covers how the integrations work was checked and shipped, and what is still open:

- The repository's **verification contract** and the parts of it that apply to integrations.
- The **new and changed tests**, and what each one proves.
- **How to run** the host, protocol, desktop, Rust and iOS checks in a Harness checkout.
- The **reported validation numbers** for the merged revision.
- The **delivery steps**: VPS update, iOS build, Mac DMG, live Exa check, restart survival.
- The **CI billing block** and the merge decision.
- The **open acceptance test** (connect GitHub from zero), with a checklist.

> Paths in this page link into [`../source/`](../source/), the snapshot of the merged files. The snapshot does not build by itself. Run the commands below in a Harness checkout at merge commit `487cf18`.

---

## 1. The verification contract

[`.agents/verification.yaml`](../source/.agents/verification.yaml) is the repository's verification contract. Agents and reviewers use it to decide which checks a change must pass and which evidence a delivery must record. Its top-level sections are:

| Section | What it holds |
|---|---|
| `repository` | Default branch (`main`), risk tier (`high`), and the release-bearing components: `desktop-frontend` (`desktop`), `desktop-native` (`desktop/src-tauri`), `host`, `loop`, `protocol`, `relay`, `roles`. Supported targets: `macOS-arm64`, `WebKit-light`, `WebKit-dark`, `narrow-layout`, `existing-Linux-CI`. |
| `trust` | Rules about which contract version can run and the user approvals that extend the scope. |
| `environments.local` | Setup (`npm ci --prefix desktop`), test fixtures, cleanup rules, and Cargo build variables that limit memory use. |
| `gates.pull_request` | Blocking checks that must pass for a change (listed below). |
| `gates.release` | Release-only checks (`bundled-worker-runtime`). |
| `journeys` | End-to-end user journeys with steps, expected results, and the gates that cover them. |
| `evidence` | What a verification report must record. |
| `vps_trial_acceptance` | Requirements and limits for running a host on the VPS. |
| `exceptions` | Items that the automated checks do not prove, each owned by the user. |

### 1.1 Trust rules

- `executable_contract_source: merge-base`: checks run from the contract at the merge base, not from the version in the pull request.
- `contract_changes_require_approval: true`: changing the contract needs user approval.
- `never_execute_unreviewed_pr_commands: true`: commands added by an unreviewed PR are not run.

This PR added one approval entry, `integrations_extension_approval`. It records that the user approved plan v4 ([plans/v4-approved-simple-integrations.html](../plans/v4-approved-simple-integrations.html)) and asked for machine context, integration instructions and tool discovery on every agent start. The approval covers `main`, the Mac and iOS packages, the update of the dedicated Harness VPS, a bounded Exa check, and a later GitHub acceptance test that the user runs. It also says that the existing blocking gates stay required.

### 1.2 Blocking gates

Every pull-request gate is `blocking: true` and `always: true`. The table shows each gate's command (paths are relative to the repository root) and how it relates to this feature.

| Gate id | Component | Command | Relevance to integrations |
|---|---|---|---|
| `host-tests` | host | `npm --prefix host test` | **Direct.** Runs [`integration-connections.test.mjs`](../source/host/test/integration-connections.test.mjs) and [`worker-broker-prompt.test.mjs`](../source/host/test/worker-broker-prompt.test.mjs). |
| `protocol-tests` | protocol | `npm --prefix protocol test` | **Direct.** Schema and method checks for the `integrations` host commands and the `workspace.*` methods. |
| `desktop-web` | desktop-frontend | `npm run check:web --prefix desktop` | **Direct.** Vitest (connection UI, link parser, Markdown links) plus `tsc --noEmit`. |
| `desktop-ui` | desktop-frontend | `npm run test:ui --prefix desktop -- --workers=1 <spec list>` | **Partial.** Runs an explicit list of 22 specs. The integration-related ones are `integration-fix.spec.ts` and `integration-status.spec.ts`. It does **not** list the new `managed-integrations.spec.ts` (see 1.4). |
| `desktop-build` | desktop-frontend | `npm run build --prefix desktop` | Production build that rejects test IPC fixtures. |
| `desktop-production-startup` | desktop-frontend | `npm run test:production --prefix desktop` | Production startup opens Inbox. |
| `native-format` | desktop-native | `cargo fmt --manifest-path desktop/Cargo.toml --all --check` | Formatting for `request.rs` and the carried-along Rust files. |
| `native-clippy` | desktop-native | `cargo clippy --manifest-path desktop/Cargo.toml --workspace --all-targets --locked -- -D warnings` | Lint. |
| `native-tests` | desktop-native | `cargo test --manifest-path desktop/Cargo.toml --locked` | Catalog persistence, retry receipts, grants and execution on the desktop side. |
| `native-worker-interface` | desktop-native | `cargo build ... --bin monocode` then `node scripts/verify-worker-native.mjs` | The compiled owner, credential and catalog interfaces in temporary data. |
| `runtime-packager` | desktop-native | `node --test desktop/scripts/prepare-worker-runtime.test.mjs desktop/scripts/tauri.test.mjs` | The runtime packager. This PR changed it to copy `host/skills`, so packaged workers receive the skill. |
| `ios-host-uploads` | host | `xcodebuild -project ios/Harness.xcodeproj -scheme Harness -destination "$HARNESS_IOS_DESTINATION" -only-testing:HarnessTests ... test` | **Direct.** iOS unit tests, including `IntegrationNavigationTests` and `WorkspaceIntegrationTests`. It does not run UI tests. |
| `swift-link-recovery` | protocol | `swift test --package-path ios/Packages/HarnessLink` | Link encoding, including the `workspace.mutate` receipt. |
| `source-provenance` | desktop-frontend | `node scripts/verify-sources.mjs` | `desktop/` is a vendored subtree. Every change to it must be recorded as a patch in `sources/ledger.json`. This is why the PR carries `sources/patches/harness-agent-built-integrations.patch` (here: [patches/agent-built-integrations-core.patch](../patches/agent-built-integrations-core.patch)). |
| `source-failure-cases` | desktop-frontend | `node --test scripts/verify-sources.test.mjs` | Rejects invalid source records. |
| `fake-provider` | desktop-native | `node --test scripts/fixtures/fake-provider/fakeProvider.test.mjs` | Provider fixture protocol. |
| `loop-tests`, `relay-tests`, `roles-tests` | loop, relay, roles | `npm --prefix <package> test` | Not touched by this PR. They still must pass. |
| `rendered-plan` | desktop-frontend | `node plan/render.mjs && node plan/verify.mjs` | Not touched by this PR. |

The release gate `bundled-worker-runtime` (`cd desktop && node scripts/prepare-worker-runtime.mjs && node scripts/probe-worker-runtime.mjs`) prepares the pinned runtime on macOS arm64 and imports the host with bundled Node. It is the release-time check that the skill file is in the runtime.

### 1.3 The `agent-built-integrations` journey

This PR added the journey below. It is marked `criticality: critical`.

- **Risk.** "Access exists only in a CLI profile, reaches the wrong host, or exposes a credential." This is the Exa failure from the original investigation: the key worked in the Codex CLI config, but Harness had no connection and no grant.
- **Preconditions.** Isolated host and provider fixtures. No live credentials.
- **Steps.**
  1. Read machine context and the integration skill through a fresh worker.
  2. Register a previously unknown HTTP, MCP or managed CLI definition.
  3. Request credentials and follow the returned app and provider links.
  4. Enter a key in Integrations and check the authorized operation.
  5. Reopen the store, reconnect, and revoke access.
- **Expected.**
  - A new definition needs no Harness provider branch and no app rebuild.
  - User instructions have clear bullets and links to the correct host and integration.
  - Only the owning host stores the key. Only granted operations can run.
  - The app and the agent read the same checked connection state.
  - Failed keys, missing permissions, quotas, transport errors and revoked access each have an explicit outcome.
  - Replacing a key resumes the saved request without another browser flow.
  - Credentials never appear in links, agent messages, logs or receipts.
- **Coverage.** Gates `host-tests`, `protocol-tests`, `desktop-web`, `desktop-ui`, `native-tests`, `ios-host-uploads`. Native iOS navigation and protected credential fields are checked with the device tools (computer use).
- **Matrix.** `macOS-arm64`, `existing-Linux-CI`, `iOS-Simulator`, `WebKit-light`, `WebKit-dark`, `narrow-layout`.
- **Evidence.** Test report, screenshots, source identity, and an independent forward test.

Older journeys that also touch integrations:

- `stored-integration-catalog`: an agent adds a catalog record and the generic UI shows it without provider code.
- `scoped-skill-and-integration`: workers create executable integrations, and execution needs current account and worker grants.
- `loaded-resources`: the Integrations page shows a skeleton before data loads and keeps cached rows after a failed refresh.

### 1.4 Gaps to know about

These are facts from the contract and the source. Read them before you trust a green gate run.

- **`managed-integrations.spec.ts` is not in the `desktop-ui` gate list.** The gate passes an explicit list of spec files, and the new spec is not in it. Run it by name (see section 3).
- **`ios-host-uploads` runs only `HarnessTests`.** The four integration UI tests in [`CombinedReleaseUITests.swift`](../source/ios/UITests/CombinedReleaseUITests.swift) run only through `ios/scripts/test.sh` or a direct `xcodebuild` UI-test run.
- **Exceptions still apply.** `external-provider-jobs` says the checks use fake providers only, so real sign-in and provider jobs are outside automated scope. `native-visual-launch` says headless checks do not prove native visual behavior. The live Exa check and the GitHub test fill these gaps by hand.

### 1.5 Evidence and VPS rules

- `evidence` requires the head SHA, the environment, the commands, the duration, artifact paths, and any skips, retries and limitations.
- `vps_trial_acceptance` requires that existing services and private-network routes keep their configuration. The service PID must match the health PID after install and after a forced restart. Pairing, history, queued uploads and scheduled fixture work must survive a host restart. The phone and the Mac must reach one host over private HTTPS. Its limits forbid live credentials, paid jobs or external messages in the trial, and a whole-VPS reboot without an approved maintenance window. The `integrations_extension_approval` entry is what allowed the bounded live Exa check on the VPS host.

---

## 2. New and changed tests

The tables list the tests that prove the integrations feature. Tests for carried-along work (teams, Codex login, Creator, browser watch, mobile workspace) are in [08-file-index.md](08-file-index.md) under their own categories.

### 2.1 Host (Node, `node:test`)

[`host/test/integration-connections.test.mjs`](../source/host/test/integration-connections.test.mjs) is the main feature test. It uses a real `HeadlessOwner`, `CapabilityCatalog`, worker platform and run broker against local fixture servers, with a fixture host ID of `fixture-vps`.

| Test | What it proves |
|---|---|
| "a worker creates an unknown integration, requests its key in the app, resumes, survives restart and loses access on revoke" | A worker reads `integration.context` (host ID, `cli` transport listed, instructions mention the Integrations tab). It registers a never-seen definition with `integration.create` and calls `integration.request`. The state is `needsKey` and the provider is not called yet. The first action link carries `hostId=fixture-vps`. Repeating the same `requestId` returns the same view, and a different operation list with that ID is rejected. A wrong key gives `expired`, the right key gives `connected`, and the saved agent continuation runs and replies with the provider's answer. Replacing the key queues exactly one new run. Discovery lists only the granted `identity` operation, and the ungranted `erase` operation is refused. The key never appears in the connection list, the worker view or the native registry. The connection is still `connected` after the catalog reopens. After `disconnect`, `canExecute` and the account grant are both false. |
| "remote MCP checks initialization, tools/list, a real call and tool errors" | `executeManaged` with an MCP transport sends `initialize`, `notifications/initialized`, follows `tools/list` paging (`nextCursor`), then calls `tools/call` over a server-sent-events response. An `isError` tool result is rejected. |
| "a managed CLI receives its key privately, keeps input typed and rejects credential output" | The CLI receives the key only in its `credentialEnv` variable. Shell characters in input stay literal (no shell). Output that contains the key is rejected, including keys with JSON-escaped quote, backslash and tab characters. An unauthorized call is refused. `NODE_OPTIONS` is rejected as a `credentialEnv`. |
| "parallel connections for one worker preserve both integration references and grants" | Two connections that finish at the same time for one worker both keep their integration reference and their grant (`alpha@v1:identity.read`, `beta@v1:identity.read`). This is the "concurrent connections no longer lose a grant" fix. |
| "restart recovers one saved continuation and a failed probe can recover through Check" | If the process dies after the probe but before the continuation is queued, a restart queues it exactly once. A later `check` does not queue another. A probe that fails with a provider error leaves `unavailable`, and `check` then recovers to `connected`. A multi-line key is rejected and leaves the row unchanged. |
| "managed CLI completion and cancellation stop descendants before they can cause a late effect" | When a CLI finishes or is cancelled, its child processes are killed before they can write a late file. This is the "CLI child processes cleaned up" fix (it uses the exported `killGroup`). |
| "the same workspace receipt probes and resumes once, including recovery after the probe" | Through the phone's `workspace` path, an exact retry with the same receipt returns the stored result with no new probe and no new run. The same receipt with a different key is a `conflict`. A crash after a completed probe recovers on restart without probing again. The `integration_mutations` table never contains the key. |

[`host/test/worker-broker-prompt.test.mjs`](../source/host/test/worker-broker-prompt.test.mjs): "each turn replaces stale broker instructions and exposes only authorized tools". It runs a fake `codex` binary twice, once without and once with the `broker` grant. Only the granted worker gets the broker token, the "Harness platform tools are available" text and the discovery instruction. The ungranted worker is told that earlier platform setup does not apply. Both prompts end with `Latest user message:`.

[`host/test/mobile-workspace.test.mjs`](../source/host/test/mobile-workspace.test.mjs) (carried-along file) has one integration case: "mobile connection actions use the owning integration module and never return the entered key".

### 2.2 Desktop (Vitest and Playwright WebKit)

| Test | What it proves |
|---|---|
| [`ManagedConnections.test.tsx`](../source/desktop/src/features/connections/ManagedConnections.test.tsx) | The key request goes to the selected host (`expectedHostId: "vps"`) with a request ID. The field is `type="password"`. The field clears after submit and the key is not in the page. |
| [`Integrations.test.tsx`](../source/desktop/src/features/connections/Integrations.test.tsx) (new case, run for `cli` and `mcp`) | A connected managed connection and a catalog definition with the same ID render as one row with status "Connected", not as a second "account connection unknown" row. |
| [`navigation.test.ts`](../source/desktop/src/features/connections/navigation.test.ts) | `parseIntegrationLink` maps `harness://integration?hostId=…&connectionId=…` and `harness://agent?hostId=…&workerId=…`. It rejects duplicate `hostId`, a `secret` parameter, non-`harness` URLs, extra path segments, `../` in IDs, and mixed parameters. |
| [`AgentMarkdown.test.ts`](../source/desktop/src/features/sessions/ui/AgentMarkdown.test.ts) (new case) | A Markdown bullet `- [Enter your key](harness://integration?…)` renders as a list with a working `harness://` link after sanitizing. |
| [`tests/ui/managed-integrations.spec.ts`](../source/desktop/tests/ui/managed-integrations.spec.ts) | Headless WebKit, mocked IPC. Inbox → Integrations shows the agent-created "Unknown provider" connection with "Create your key" (provider URL) and "Continue with your agent" (`harness://agent?hostId=…`). The key field is a password field. "Connect and continue" changes the status to "Connected", removes the field, and the key is not on the page. |

### 2.3 iOS (Swift Testing and XCTest)

| Test | What it proves |
|---|---|
| [`IntegrationNavigationTests.swift`](../source/ios/Tests/IntegrationNavigationTests.swift) | `IntegrationNavigation` keeps the host with the connection or agent, and rejects duplicate host IDs, secrets and other paths. Same rules as the desktop parser. |
| [`WorkspaceIntegrationTests.swift`](../source/ios/Tests/WorkspaceIntegrationTests.swift) | The phone shows the same seed catalog as the desktop (`meta`, `mercado-libre`, `shopify`, `exa`, `magnific`, `github`) with icons. Installed items merge in. `cli` and `mcp` drivers count as available. A failed refresh keeps cached rows. The troubleshooting prompt copies only bounded, cleaned data. |
| [`CombinedReleaseUITests.swift`](../source/ios/UITests/CombinedReleaseUITests.swift) | Four UI tests: (1) one build has the integration catalog and the browser-watch controls; (2) an agent connection uses a protected `SecureField` and shows "Connected" after "Connect and continue", with the catalog still visible; (3) an unpaired phone still shows the catalog and an "Open Settings" action; (4) opening the catalog during a slow host start loads the connection request once the host is ready. Tests 3 and 4 come from the follow-up commit `90d1ecc5`. |
| [`HarnessLinkConformanceTests.swift`](../source/ios/Packages/HarnessLink/Tests/HarnessLinkTests/HarnessLinkConformanceTests.swift) (carried-along) | `workspace.mutate` requests carry the idempotency receipt. The phone's `integrations.connect` depends on this. |

The report counted "4 native UI checks". The four tests in `CombinedReleaseUITests.swift` match that count. The report did not name them, so treat this match as likely, not confirmed.

### 2.4 Protocol

[`protocol/test/schema.test.mjs`](../source/protocol/test/schema.test.mjs), [`workspace.test.mjs`](../source/protocol/test/workspace.test.mjs) and [`pairing-envelope-backoff.test.mjs`](../source/protocol/test/pairing-envelope-backoff.test.mjs) check the new `workspace.read`/`workspace.mutate` methods, the capability mapping and the method counts (50 methods, 24 capabilities). `workspace.test.mjs` also checks that a phone cannot inject a `userId`, call an arbitrary action, or send a mutation through `workspace.read`. The `integrations` host commands come from [`protocol/src/host-commands.mjs`](../source/protocol/src/host-commands.mjs), and the generated schemas are checked by the existing schema tests.

### 2.5 Coverage map

```mermaid
flowchart LR
  subgraph Host["Host (npm --prefix host test)"]
    IC["integration-connections.test.mjs<br/>definition, request, key, probe,<br/>resume, restart, revoke, MCP, CLI"]
    BP["worker-broker-prompt.test.mjs<br/>per-turn context and grants"]
  end
  subgraph Desktop["Desktop (check:web, test:ui)"]
    MC["ManagedConnections / Integrations tests"]
    NV["navigation.test.ts, AgentMarkdown.test.ts"]
    PW["managed-integrations.spec.ts (WebKit)"]
  end
  subgraph iOS["iOS (xcodebuild, swift test)"]
    IN["IntegrationNavigationTests"]
    WI["WorkspaceIntegrationTests"]
    UI["CombinedReleaseUITests (4 UI tests)"]
  end
  subgraph Proto["Protocol (npm --prefix protocol test)"]
    SC["schema / workspace / method-count tests"]
  end
  Live["Manual live checks:<br/>Exa via Sofia on the VPS host,<br/>GitHub from zero (open)"]
  IC --> Live
  PW --> Live
  UI --> Live
```

---

## 3. How to run the checks

Run these in a Harness checkout at `487cf18` (or with [patches/pr-2-merged.diff](../patches/pr-2-merged.diff) applied to `487cf18^1`, plus the excluded files restored as described in [00, "How do I get a tree that builds?"](00-glossary-and-faq.md#how-do-i-get-a-tree-that-builds); without them the iOS project references missing asset folders and the `source-provenance` gate cannot pass). The commands come from the contract. The tools you need are Node, npm, a Rust toolchain, Playwright WebKit (for UI tests), FFmpeg (listed as a requirement of `desktop-web`), and Xcode with XcodeGen (for iOS).

### Setup

```bash
npm ci --prefix desktop        # the contract's only declared setup step
npm ci --prefix host           # host has its own package-lock.json
npx --prefix desktop playwright install webkit   # if WebKit is not installed yet
```

The contract only declares `npm ci --prefix desktop`. The host install line is an assumption based on `host/package-lock.json`. The `protocol` package has no lockfile.

### Host and protocol

```bash
npm --prefix host test         # node --test test/*.test.mjs
npm --prefix protocol test     # node --test

# Only the integration tests:
node --test host/test/integration-connections.test.mjs host/test/worker-broker-prompt.test.mjs
```

### Desktop frontend

```bash
npm run check:web --prefix desktop     # vitest run && tsc --noEmit && production-build test
npm run build --prefix desktop
npm run test:production --prefix desktop

# Only the two integration specs from the desktop-ui gate. The full gate
# command lists 22 specs; copy it from .agents/verification.yaml.
npm run test:ui --prefix desktop -- --workers=1 tests/ui/integration-status.spec.ts tests/ui/integration-fix.spec.ts

# Not in the gate list. Run it by name:
npm run test:ui --prefix desktop -- --workers=1 tests/ui/managed-integrations.spec.ts
```

### Desktop native (Rust)

```bash
cargo fmt   --manifest-path desktop/Cargo.toml --all --check
cargo clippy --manifest-path desktop/Cargo.toml --workspace --all-targets --locked -- -D warnings
cargo test  --manifest-path desktop/Cargo.toml --locked

cargo build --manifest-path desktop/Cargo.toml --locked --bin monocode && \
  HARNESS_NATIVE_BIN="$PWD/desktop/target/debug/monocode" node scripts/verify-worker-native.mjs

node --test desktop/scripts/prepare-worker-runtime.test.mjs desktop/scripts/tauri.test.mjs
node scripts/verify-sources.mjs && node --test scripts/verify-sources.test.mjs
```

The contract sets `CARGO_BUILD_JOBS=2`, `CARGO_INCREMENTAL=0` and no debug info for dev and test builds. Use the same values to avoid running out of memory.

### iOS

```bash
swift test --package-path ios/Packages/HarnessLink

# Unit tests only (the ios-host-uploads gate):
xcodebuild -project ios/Harness.xcodeproj -scheme Harness \
  -destination "$HARNESS_IOS_DESTINATION" -only-testing:HarnessTests \
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- test

# Full native build plus unit and UI tests, isolated simulator, random loopback ports:
bash ios/scripts/test.sh
```

`ios/scripts/test.sh` checks the shared vectors (`sync-vectors.sh --check`), runs the HarnessLink package tests, runs `xcodegen generate`, boots a shut-down iPhone simulator, and runs `xcodebuild ... clean build test`. It skips the live-host suites. It needs `xcodegen` installed. The contract requires an approved, isolated simulator for iOS checks. Inspect visible UI through the shared device tools, not by driving the simulator by hand.

---

## 4. Reported validation results

The delivery report gave these numbers for the merged revision. They were **not re-run** for this dossier.

| Area | Reported result | Likely command |
|---|---|---|
| Host | 267 tests passed | `npm --prefix host test` |
| Protocol | 45 tests passed | `npm --prefix protocol test` |
| Desktop frontend | 3,802 tests passed | `npm run check:web --prefix desktop` (Vitest) |
| Desktop WebKit | 105 checks passed | `npm run test:ui --prefix desktop ...` |
| Desktop native | 708 Rust tests passed | `cargo test --manifest-path desktop/Cargo.toml --locked` |
| Rust lint and format | Clippy and fmt clean | `cargo clippy ... -D warnings`, `cargo fmt ... --check` |
| iOS unit | 115 tests passed | `xcodebuild ... -only-testing:HarnessTests test` |
| iOS UI | 4 native UI checks passed | Most likely the four `CombinedReleaseUITests` |

The "Likely command" column maps each number to a contract command. The report gave only the numbers.

Independent reviews also ran before the merge. These review findings led to fixes, each with a test in section 2:

- Grants are now per operation when two operations share one capability.
- Replacing an expired key queues a fresh continuation.
- The advertised definition schema was corrected, so an agent can build a valid definition from discovery alone. In the merged code, the `integration.context` contract matches the validator. The `definitionSchema` attached to `integration.create` in `discovery` is still looser (see [03 · §10](03-integration-definition.md#10-notes-and-uncertainties)).
- Two connections finishing at the same time no longer lose a grant.
- A crash in the middle of a continuation now recovers.
- CLI child processes are cleaned up.
- Credential filtering handles JSON-escaped characters.
- An exact retry replays the stored receipt without a new probe.
- A SwiftUI loader issue on the main Integrations screen was fixed.
- The catalog stays visible when no computer is paired.

---

## 5. Delivery

The approved delivery scope in plan v4 was "Existing Harness installation": deliver reviewed source to `main`, updated Mac and iOS packages, and the dedicated Harness VPS host, while keeping pairing and conversations.

```mermaid
sequenceDiagram
  autonumber
  participant Dev as Delivery agent
  participant GH as GitHub (PR #2)
  participant VPS as VPS host
  participant iOS as iPhone
  participant Mac as MacBook host
  participant Sofia as Sofia (worker on VPS host)
  Dev->>GH: Local gates + independent reviews
  Note over GH: CI blocked by account billing
  Dev->>GH: Merge on user instruction (487cf18)
  Dev->>VPS: Update host, keep pairing and history
  Dev->>iOS: Install Harness 1.1 (8)
  Dev->>Mac: Build signed DMG
  Dev->>Sofia: Ask for Exa through the broker
  Sofia->>VPS: integration.create / integration.request
  Note over VPS: Key entered in Integrations, probe passes
  Sofia->>VPS: One bounded Exa search via integration.execute
  Dev->>VPS: Restart service
  VPS-->>Dev: Exa connection still connected
  Dev->>VPS: Remove old Codex-only Exa entry
  Note over GH,VPS: GitHub left unconnected for the user's test
```

What was done, as reported:

1. **VPS host updated.** The host on the VPS was updated to the merged code. Pairing and conversation history were kept. The exact update procedure is not in the snapshot. The `vps_trial_acceptance` rules in section 1.5 describe what "kept" must mean.
2. **iOS 1.1 (8) installed.** [`ios/project.yml`](../source/ios/project.yml) sets `MARKETING_VERSION: "1.1"` and `CURRENT_PROJECT_VERSION: "8"` (it was `"5"` before the PR).
3. **Signed Mac DMG built.** The desktop package has a `build:macos` script that builds `app,dmg` bundles through `scripts/tauri.mjs`. The report did not say which command was used. The packager now copies `host/skills` into the runtime ([`prepare-worker-runtime.mjs`](../source/desktop/scripts/prepare-worker-runtime.mjs)), so the packaged app ships the skill.
4. **Live Exa check.** Sofia generated the live Exa definition through the new broker operations, not by editing a CLI config. One bounded Exa search passed. Plan v4 allowed exactly one bounded Exa search because Exa can charge for it.
5. **Restart survival.** The Exa connection was still connected after a host service restart.
6. **Old entry removed.** The earlier Exa entry that existed only in the Codex account config on the VPS was removed. A CLI-only configuration does not count as a Harness connection, and that entry was the problem the work started from.
7. **GitHub left unconnected** on purpose for the acceptance test in section 7.

---

## 6. CI billing block and merge

- CI could not run because of a billing block on the GitHub account. No CI result exists for PR #2.
- The PR was merged on the user's explicit instruction after the local gates in section 4 and the independent reviews passed.
- **Consequence.** The `existing-Linux-CI` target in the contract matrix (and in the `agent-built-integrations` journey) was not run. Local runs on macOS cover the other targets.
- **Follow-up.** When billing is restored, run CI on `main` at or after `487cf18` and compare the results with section 4. A Linux failure is most likely in host tests that start child processes or depend on process groups, because those are the platform-sensitive parts (the CLI tests, `killGroup`). This is a guess, not an observed failure.

---

## 7. Open acceptance test: connect GitHub from zero

Plan v4's "Done when" list includes: *"Your GitHub test starts with no saved Harness GitHub package or credentials."* The approval allows GitHub identity and repository **reads** only. It does not allow changes to GitHub repositories.

The test proves the main requirement: an agent connects a provider Harness has never seen, with no change to Harness code, and the key is entered only in Integrations.

### 7.1 Before you start (developer)

- [ ] On the owning host (normally the VPS host), list connections and confirm there is no GitHub connection:
  ```bash
  echo '{}' | node host/bin/harness-host.mjs integration list
  ```
  (`HARNESS_HOME` defaults to `~/.harness`. The command reads its `control-token`.)
- [ ] In the desktop app (Inbox → **Integrations**) and on iPhone (**Integrations** zone, or **Settings → Integrations**), confirm there is no GitHub *connection card*. The static catalog still shows a **GitHub** row, because `github` is in the bundled seed catalog that both clients share. That row is not a connection.
- [ ] Confirm the agent you will use (for example Sofia) has the `broker` and `catalog.write` grants. On iOS this is the agent editor's **Allow integration creation** toggle. Without `catalog.write`, `integration.request` is refused.
- [ ] Confirm the agent has no GitHub grant and that no GitHub key was added to the CLI config by hand.
- [ ] Confirm that GitHub CLI and API credentials on the host are not already set up in a way that would make a probe pass without Harness. A CLI-only login is the exact case this work exists to catch.

### 7.2 Steps (user)

1. Open a chat with the agent and send: **"Connect GitHub from scratch."**
2. The agent should reply with short bullets and links. Check that it:
   - names the host it runs on (from `integration.context`);
   - gives an **Open this integration** link (`harness://integration?hostId=<VPS host>&connectionId=…`);
   - gives a **Create your key** link to GitHub's official token page, and states the permissions it needs (read-only);
   - gives a **Continue with your agent** link (`harness://agent?hostId=…&workerId=…`);
   - does **not** ask you to paste a key into the chat.
3. Tap **Open this integration**. The app should switch to the owning host and open Integrations with the connection selected. On desktop, a link error says *"Could not open this link. Check that its computer is connected."* On iOS it says *"Connect its computer in Settings first."*
4. The card should say **"Enter your key to continue."** and show "Required access", the "Create your key" link, and "Connection check: <cost>".
5. Create a read-only GitHub token on the provider page. Paste it into the protected field and tap **Connect and continue**.
6. The status goes to **Checking access…**, then **Connected**, with a "Last checked" time. The key field disappears.
7. Without another message from you, the agent continues its saved request and reports the result of a read (for example your GitHub identity).
8. Ask for one more read, such as listing your repositories. It should work through Harness.

### 7.3 Checks (developer)

- [ ] **No Harness code changed.** The agent registered a version 2 definition through `integration.create`. There is no new GitHub code path, build or deploy.
- [ ] **Same state everywhere.** `integration list` on the host, the desktop card and the iPhone card all show `connected`.
- [ ] **Owning host only.** The connection and secret exist only on the host that runs the agent. The MacBook host has no GitHub connection unless one was made there separately.
- [ ] **No key leaks.** Search the chat, the agent's run history, host logs, and the `integration_mutations` and `integration_connections` tables in the host's `capabilities.db` for the token. None should contain it.
- [ ] **Grants are per operation.** Discovery lists only the operations that were requested. A write operation that was not requested is refused.
- [ ] **Restart.** Restart the host service. The connection stays `connected`, and the agent can still read.
- [ ] **New session and reconnect.** Start a new chat with the agent and reconnect the phone. Access still works.
- [ ] **Key replacement.** Enter a wrong token. For an HTTP or MCP definition the state should be `expired` ("Replace the expired key."). For a CLI definition such as `gh`, expect `unavailable`, because a CLI failure carries no HTTP status (see [04](04-connection-lifecycle.md)). Enter the right token. It reconnects and queues one new continuation, with no browser flow.
- [ ] **Revoke.** Tap **Disconnect**. The next agent call must fail, and the state is `disconnected`.

### 7.4 If something fails

| What you see | State | Meaning and next step |
|---|---|---|
| "Enter your key to continue." | `needsKey` | No key yet. Use the protected field in Integrations. |
| "Replace the expired key." | `expired` | The provider returned HTTP 401. The token is wrong or expired. |
| "Check the key's permissions." | `scopeDenied` | HTTP 403. The token lacks a required permission. Check the permissions listed on the card, then **Retry connection check**. |
| "Check your provider quota, then retry." | `quotaReached` | HTTP 402 or 429. |
| "Check your key and provider connection, then retry." | `unavailable` | A network or other provider error, or the host restarted during a check. Use **Retry connection check**. |
| The agent asks for the key in chat | — | Skill not followed. Check that the agent's turn had the `<harness_environment>` block and broker access (see [05-agent-context-and-skill.md](05-agent-context-and-skill.md)). |
| The agent edits a CLI config and says "done" | — | This is the original failure. A CLI configuration edit is not a Harness connection. The test fails. |
| A link opens the wrong computer, or nothing happens | — | Check that the link's `hostId` matches the owning host and that the phone or desktop is connected to that host. |

The state messages are the desktop wording from [`ManagedConnections.tsx`](../source/desktop/src/features/connections/ManagedConnections.tsx). On iOS ([`ManagedIntegrationSections.swift`](../source/ios/Features/PersonalWorkspace/ManagedIntegrationSections.swift)), a card that is not connected shows the key field and **Connect and continue**, but no "Retry connection check" button. To retry on iPhone, enter the key again, or use the desktop app. The HTTP-to-state mapping comes from [`execute.mjs`](../source/host/src/integrations/execute.mjs). See [04-connection-lifecycle.md](04-connection-lifecycle.md) for the full state machine.

### 7.5 Pass criteria

The test passes when all of these are true:

- An agent connects GitHub without any change to Harness code.
- The key was entered only in Integrations.
- The agent resumed by itself after the key was entered.
- Desktop, iOS and the host CLI agree that the connection is `connected`.
- Access survives a restart and stops after a disconnect.
- The token appears nowhere outside the host's secret store.

Record the result as the `independent-forward-test` evidence for the `agent-built-integrations` journey.
