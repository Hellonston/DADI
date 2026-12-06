import { readFileSync } from "node:fs";
import { hostname, platform } from "node:os";

const skill = readFileSync(
  new URL("../../skills/harness-integrations/SKILL.md", import.meta.url),
  "utf8",
);

export function agentIntegrationInstructions({ hostId, worker, cwd, brokerAvailable = true }) {
  return [
    "<harness_environment>",
    JSON.stringify({
      hostId: hostId ?? null,
      hostname: hostname(),
      platform: platform(),
      workerId: worker.id,
      provider: worker.provider,
      accountId: worker.accountId,
      workspace: cwd,
      projectId: worker.binding?.projectId ?? null,
    }),
    "You execute on this host. The user can read this chat on a different machine. Localhost belongs to this host.",
    brokerAvailable ? "Discover tools with harness-host broker discovery. Read harness-host broker integration.context before developing or connecting an integration." : "Platform integration tools are not assigned to this turn. Use only the tools assigned to this turn.",
    "Credential requests appear in the app's Integrations tab. Use returned action links and short bullets to guide the user.",
    brokerAvailable ? skill : "",
    "</harness_environment>",
  ].join("\n\n");
}

export function integrationContext({ hostId, worker, identity }) {
  return {
    version: 2,
    hostId,
    machine: { hostname: hostname(), platform: platform() },
    worker: {
      id: identity.workerId,
      provider: worker.provider,
      accountId: worker.accountId,
      projectId: worker.binding?.projectId ?? null,
    },
    transports: ["http", "mcp", "cli"],
    authentication: ["apiKey", "bearer"],
    instructions: skill,
    definition: {
      required: [
        "version",
        "id",
        "revision",
        "name",
        "category",
        "svg",
        "source",
        "origins",
        "auth",
        "capabilities",
        "operations",
        "transport",
        "setup",
        "probe",
      ],
      version: 2,
      source: {
        docsUrl: "Official HTTPS documentation",
        sourceUrl: "HTTPS source reference",
        version: "Provider version or research date",
      },
      auth: {
        type: "apiKey or bearer",
        vaultRef: "Nonsecret reference, for example service.key",
        header: "API-key header, omitted for bearer",
      },
      transport: {
        kind: "http, mcp or cli",
        endpoint: "MCP HTTPS endpoint without credentials",
        command: "Installed CLI name, no shell",
        credentialEnv: "CLI credential variable, for example SERVICE_API_KEY",
      },
      setup: {
        label: "Credential field label",
        guideUrl: "Official HTTPS key creation page",
        permissions: ["Requested provider permissions"],
      },
      operations: {
        "operation-name": {
          capability: "Declared capability",
          effect: "read or write",
          inputSchema: "JSON schema",
          outputSchema: "JSON schema",
          method: "HTTP method",
          path: "HTTP path",
          tool: "MCP tool name",
          args: "CLI arguments or {input: property} references",
          stdin: "CLI: json or none",
        },
      },
      probe: {
        operation: "Declared read operation",
        input: "Input matching that operation's schema",
        cost: "Cost of one probe",
      },
    },
    workflow: [
      "Create a definition with integration.create.",
      "Request user setup with integration.request.",
      "Show returned action links as short bullets.",
      "The user enters the key in Integrations. Harness checks access and resumes the agent.",
      "Use integration.execute with the account and operations returned by discovery.",
    ],
  };
}
