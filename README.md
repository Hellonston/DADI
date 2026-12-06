
Hackathon team repository

## Contents

- [research-code-daniel/](research-code-daniel/README.md): agent-built integrations for Harness. Includes the code snapshot, the plans, the agent skill and a developer guide.
- [mapping/](mapping/README.md): from the link of a legacy site (or a HAR) to its business actions, each with a stable `action_id`, an integration definition v2 and `dadi-run`, the runner that replays them.
- [connector/](connector/README.md): remote MCP server that exposes the mapped actions as tools.
- [capture/](capture/README.md): `dadi capture`, records a real logged-in session on a portal (HAR with bodies, UI actions, HTML and screenshots per step) and writes only an anonymized copy.
