# T3 patterns used by Harness

Research date: 2026-11-08.

- T3 keeps provider protocols and account ownership in adapters. Each provider instance has its own account lifecycle. [Provider constraints](https://github.com/pingdotgg/t3code/blob/main/docs/internals/providers.md)
- T3 injects its app-owned MCP endpoint into provider sessions. Its session credential has an environment, thread, provider instance, and provider session scope. [MCP session design](https://github.com/pingdotgg/t3code/blob/main/docs/orchestration-v2/orchestrator-mcp-server.md)
- The client returns login callbacks to the owning environment when a provider listens on another machine. [Provider constraints](https://github.com/pingdotgg/t3code/blob/main/docs/internals/providers.md)
- External agents discover the selected environment through its MCP address. Authentication requires HTTPS or host-local localhost. [Outside agents](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md)

Harness applies these principles through its existing worker broker, owner credential store, and host connection protocol. CLI, desktop, and phone callers use the same integration module. An agent-created definition supplies provider details.

A local CLI configuration alone does not establish Harness access. Harness records the host, worker, immutable definition, selected operations, credential slot, and checked state. Mutations use durable request receipts. Repeated requests do not repeat a completed probe.

Supported managed setup currently uses API keys. Existing Codex callback login remains available through its provider module. Discover the supported contract before promising another authentication method.
