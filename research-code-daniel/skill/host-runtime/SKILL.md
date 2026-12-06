---
name: harness-integrations
description: Create and connect Harness integrations with the owning host, existing CLI or MCP tools, protected key requests, and checked agent access.
---

# Harness integrations

Read `harness-host broker integration.context` before creating an integration.
Use the returned host identity, account, project, supported methods, and definition contract.
The user device can differ from your host. Localhost addresses refer to the host that resolves them.

## Choose the simplest setup

- Prefer an existing CLI with an API key when it provides the requested access with less setup.
- Use current official provider documentation for endpoints, permissions, commands, and key creation links.
- Use the existing HTTP or MCP transport when that is simpler.
- Add only the integration definition and necessary adapter code. Keep provider details out of Harness core.
- Discover supported methods before promising a flow. Report a missing requirement precisely.

## Register and request access

- Register a version 2 definition through `harness-host broker integration.create`.
- Declare typed operations, their effects and capabilities, credential fields, and a read-only connection probe with its cost.
- Request access through `harness-host broker integration.request` with the definition ID, revision, requested operations, and stable request ID.
- Return the provided action links as short user-facing bullets.
- Request missing keys in the Integrations tab. Never ask for a key in chat.
- Let Harness store the credential and check the connection on the owning host.
- A CLI configuration edit alone does not register a Harness connection.

## Guide the user

- State the current status and the next required action in plain language.
- Link to the selected integration, the official key creation page, and the relevant conversation.
- Use app-provided navigation links. Do not invent routes or expose credentials in links.
- Show only required actions. Keep implementation details out of user instructions.

## Execute and check

- Read `harness-host broker discovery` after connection to obtain the authorized account and operation schemas.
- Call `harness-host broker integration.execute` with that account and definition revision.
- Require a successful live probe before claiming connection success.
- Do not repeat the probe after Harness reports its success.
- Treat invalid credentials, missing permissions, quotas, and network failures as separate recovery cases.
- Use the Integrations tab to replace a key, check access, or disconnect.
- Keep raw credentials out of definitions, commands, logs, receipts, and conversation history.
- Respect project, worker, account, and operation grants. Never copy access from another machine.
- Check persistence through a new session, reconnect, and host restart when developing a new integration.
- Check outcomes before retrying an uncertain mutation.

Owner CLI mutations require a stable `requestId` in the JSON input. Preserve that ID when retrying the same action.
If Harness reports an uncertain outcome, read the connection status before requesting another check.
