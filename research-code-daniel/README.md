# Harness: agent-built integrations

This folder collects the "Harness Integrations" work in one place for a developer to study. It holds the code, the plans, the agent skill and a written guide.

**In short:** Agents now build their own integrations for Harness (a CLI, an HTTP API or a remote MCP server). Harness supplies the shared parts: credential requests in the Integrations tab, probes on the host that owns the connection, scoped grants, durable receipts, and resuming the agent after the user enters a key. Desktop and iOS show the same connection state and the same navigation links.

Origin: Harness PR #2, "Standardize agent-built integrations across Harness hosts and clients". It merged into Harness `main` as merge commit `487cf18`.

## Start here

Read in this order:

1. [docs/00-glossary-and-faq.md](docs/00-glossary-and-faq.md): terms, FAQ, known gaps.
2. [docs/01-context-and-research.md](docs/01-context-and-research.md): the problem, the evidence, the requirements, how the plan changed.
3. [docs/02-architecture.md](docs/02-architecture.md): components, ownership, request flow.
4. [docs/03-integration-definition.md](docs/03-integration-definition.md): the definition format agents submit, with examples.
5. [docs/04-connection-lifecycle.md](docs/04-connection-lifecycle.md): states, receipts, recovery, grants.
6. [docs/05-agent-context-and-skill.md](docs/05-agent-context-and-skill.md): what each agent receives, and a playbook for connecting a new provider from zero.
7. [docs/06-clients-desktop-ios-protocol.md](docs/06-clients-desktop-ios-protocol.md): desktop, iOS and wire protocol.
8. [docs/07-testing-verification-delivery.md](docs/07-testing-verification-delivery.md): tests, checks, delivery, the open GitHub acceptance test.
9. [docs/08-file-index.md](docs/08-file-index.md): every file, its category and its purpose.

## Folder layout

| Path | Contents |
|---|---|
| [`docs/`](docs/) | The developer guide (above). |
| [`plans/`](plans/) | The four plan versions as HTML. v4 is the approved one. See [plans/README.md](plans/README.md). |
| [`skill/`](skill/) | The agent skill. `harness-integrations/` is the repo-level skill. `host-runtime/SKILL.md` is the copy that the host ships to workers. |
| [`source/`](source/) | A snapshot, at the merge commit, of every file the PR added or changed. Paths match the Harness repo: `host/`, `desktop/`, `ios/`, `protocol/`, `.agents/`. |
| [`patches/`](patches/) | `pr-2-merged.diff` (the full PR diff), `agent-built-integrations-core.patch` (only the core feature) and `deleted-files.txt`. |

## Notes

- `source/` holds only the changed files, so it does not build by itself. To build or run it, apply `patches/pr-2-merged.diff` to a Harness checkout at the parent commit of `487cf18`, or check out `487cf18` directly.
- The PR also carries other work that was already deployed and had to be kept: the mobile workspace UI, Codex login and model selection, teams, creator and generation submission, and browser watch. [docs/08-file-index.md](docs/08-file-index.md) marks these files as "Carried-along".
- The snapshot leaves out three things: the iOS icon images, the third-party icon license files and a vendored-code license ledger. None of them is part of the integrations feature.
