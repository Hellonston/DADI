
Hackathon team repository

## Contents

- [research-code-daniel/](research-code-daniel/README.md): agent-built integrations for Harness. Includes the code snapshot, the plans, the agent skill and a developer guide.
- [mapping/](mapping/README.md): from the link of a legacy site (or a HAR) to its business actions, each with a stable `action_id`, an integration definition v2 and `dadi-run`, the runner that replays them.
- [mapping-agent/](mapping-agent/README.md): the same mapping in TypeScript on Mastra, with a mapping agent (OpenAI `gpt-6.2-sol`, reasoning effort medium) that drives it from a link and a task. Same outputs as `mapping/` (parity test).
- [connector/](connector/README.md): remote MCP server that exposes the mapped actions as tools.
- [harness/](harness/README.md): tests for the voice agent. Drives Eleven Realtime against an MCP server and checks the tool calls, the reply, the latency and what the legacy system actually stored. Includes a local test environment with a stateful portal.
- [builder/](builder/README.md) builds and verifies HTTP and MCP catalogs from versioned action handoffs. From `builder/`, run `npm ci` and `npm start` to try the local demo.
- [capture/](capture/README.md): `dadi capture`, records a real logged-in session on a portal (HAR with bodies, UI actions, HTML and screenshots per step) and writes only an anonymized copy.
