---
name: harness-integrations
description: Develop Harness integration definitions, credential requests, app navigation, and scoped execution with the host-owned integration contract.
---

# Harness integrations

Read [the worker skill](../../../host/skills/harness-integrations/SKILL.md).
The host includes that skill in every worker start. Update it when the supported interface changes.

Use `host/src/integrations/` for the integration lifecycle and transport adapters.
Reuse `host/src/capabilities/`, the run broker, and the owner credential interface.
Keep provider definitions in the owning project. A new provider must not require a Harness core branch or application rebuild.

Check the affected journeys in `.agents/verification.yaml` before delivery.
The user prefers simple CLI and API-key setup, protected credential entry in Integrations, and clear bullets with working navigation links.

Read [the T3 research](references/t3-patterns.md) for the environment, account, and callback design.
