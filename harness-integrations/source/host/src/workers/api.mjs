import { integrationContext } from "../integrations/context.mjs";
import { ownerBrowserDiscovery } from "../browser/owner.mjs";
import { timingSafeEqual } from "node:crypto";
import { ensureControlToken } from "../scheduler/api.mjs";
import { workerDiscovery } from "./runtime.mjs";
import { WORKSPACE_ACTIONS } from "../../../protocol/src/workspace.mjs";
import { TEAM_OWNER_ACTIONS } from "../../../protocol/src/teams.mjs";
import { validateJsonSchema } from "../../../protocol/src/schema.mjs";
import { skillCreationTask } from "../capabilities/skill-session.mjs";

export async function createWorkerApi(
  platform,
  { home, catalog, browserOwner, getWorkspace = () => null },
) {
  const token = await ensureControlToken(home);
  return {
    async handle(request, url, response) {
      if (
        !url.pathname.startsWith("/api/workspace") &&
        !url.pathname.startsWith("/api/workers") &&
        !url.pathname.startsWith("/api/teams") &&
        !url.pathname.startsWith("/api/capabilities") &&
        !url.pathname.startsWith("/api/worker-browser")
      )
        return false;
      const send = (status, value) => {
        const body = JSON.stringify(value);
        response.writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(body);
      };
      try {
        const candidate = String(request.headers.authorization ?? "").replace(
          /^Bearer /,
          "",
        );
        if (
          Buffer.byteLength(candidate) !== Buffer.byteLength(token) ||
          !timingSafeEqual(Buffer.from(candidate), Buffer.from(token))
        ) {
          send(401, {
            error: { code: "unauthorized", message: "Host token required" },
          });
          return true;
        }
        const workspace = getWorkspace();
        if (url.pathname === "/api/workspace/discovery" && request.method === "GET" && workspace) {
          send(200, WORKSPACE_ACTIONS);
          return true;
        }
        if (
          url.pathname === "/api/worker-browser/discovery" &&
          request.method === "GET" &&
          browserOwner
        ) {
          send(200, ownerBrowserDiscovery);
          return true;
        }
        if (
          url.pathname === "/api/teams/discovery" &&
          request.method === "GET" &&
          platform.teams
        ) {
          send(200, TEAM_OWNER_ACTIONS);
          return true;
        }
        if (
          url.pathname === "/api/workers/discovery" &&
          request.method === "GET"
        ) {
          send(200, workerDiscovery);
          return true;
        }
        if (
          url.pathname === "/api/capabilities/discovery" &&
          request.method === "GET" &&
          catalog
        ) {
          send(200, {
            createSkill: {
              required: [
                "userId",
                "requestId",
                "id",
                "revision",
                "name",
                "projectId",
                "source",
                "content",
              ],
            },
            importProjectSkill: {
              required: [
                "userId",
                "requestId",
                "name",
                "projectPath",
                "source",
              ],
            },
            skillCreationTask: {
              required: ["userId", "requestId", "name", "projectPath"],
              effect:
                "Prepare a focused skill session. Does not start an agent.",
            },
            importSkill: {
              required: [
                "userId",
                "requestId",
                "id",
                "revision",
                "name",
                "projectId",
                "source",
              ],
            },
            assignSkill: {
              required: [
                "userId",
                "requestId",
                "workerId",
                "id",
                "revision",
                "projectId",
              ],
            },
            createIntegration: {
              required: ["userId", "requestId", "definition"],
            },
            list: { required: ["userId", "kind"] },
            listIntegrations: {
              required: ["userId"],
              effect: "List installed integrations",
            },
          });
          return true;
        }
        const workspacePath = /^\/api\/workspace\/([a-z.]+)$/.exec(url.pathname);
        const workspaceAction = workspacePath && Object.hasOwn(WORKSPACE_ACTIONS, workspacePath[1]) ? workspacePath[1] : null;
        const match =
          /^\/api\/workers\/(create|configure|remove|list|view|submit|retry|pause|cancel)$/.exec(
            url.pathname,
          );
        const teamPath = /^\/api\/teams\/([a-z]+)$/.exec(url.pathname);
        const team = teamPath && Object.hasOwn(TEAM_OWNER_ACTIONS, teamPath[1]) ? teamPath : null;
        const capability =
          /^\/api\/capabilities\/(createSkill|importSkill|importProjectSkill|skillCreationTask|assignSkill|createIntegration|list|listIntegrations)$/.exec(
            url.pathname,
          );
        const browser =
          /^\/api\/worker-browser\/(watch|open|frame|command|close)$/.exec(
            url.pathname,
          );
        if (
          (!(workspace && workspaceAction) && !match && !(platform.teams && team) && !(catalog && capability) && !(browserOwner && browser)) ||
          request.method !== "POST"
        ) {
          send(404, {
            error: { code: "not_found", message: "Route not found" },
          });
          return true;
        }
        let body = "";
        for await (const chunk of request) {
          body += chunk;
          if (Buffer.byteLength(body) > 2_000_000)
            throw Object.assign(new Error("Body too large"), {
              code: "invalid_params",
            });
        }
        let input;
        try {
          input = JSON.parse(body);
        } catch {
          throw Object.assign(new Error("Invalid JSON"), {
            code: "invalid_params",
          });
        }
        if (workspaceAction && workspace) {
          const definition = WORKSPACE_ACTIONS[workspaceAction];
          const schema = { type: "object", properties: { input: definition.inputSchema, requestId: { type: "string", minLength: 1, maxLength: 128 } }, required: definition.mutating ? ["input", "requestId"] : ["input"], additionalProperties: false };
          if (validateJsonSchema(input, schema).length) throw Object.assign(new Error("Invalid workspace input. Mutations require a stable requestId."), { code: "invalid_params" });
          send(200, { result: await workspace.request(workspaceAction, input.input, input.requestId) });
          return true;
        }
        if (team) {
          if (validateJsonSchema(input, TEAM_OWNER_ACTIONS[team[1]].inputSchema).length) {
            throw Object.assign(new Error("Invalid team input. User identity is assigned by Harness."), { code: "invalid_params" });
          }
          const result = platform.teams[team[1]]({ ...input, userId: "local" });
          if (["submit", "retry", "pause"].includes(team[1])) void platform.drain().catch(() => {});
          send(200, { result });
          return true;
        }
        if (browser) {
          send(200, { result: await browserOwner.request(browser[1], input) });
          return true;
        }
        if (capability) {
          const fields = {
            createSkill: [
              "userId",
              "requestId",
              "id",
              "revision",
              "name",
              "projectId",
              "source",
              "content",
            ],
            importProjectSkill: [
              "userId",
              "requestId",
              "name",
              "projectPath",
              "source",
            ],
            skillCreationTask: ["userId", "requestId", "name", "projectPath"],
            importSkill: [
              "userId",
              "requestId",
              "id",
              "revision",
              "name",
              "projectId",
              "source",
            ],
            assignSkill: [
              "userId",
              "requestId",
              "workerId",
              "id",
              "revision",
              "projectId",
            ],
            createIntegration: ["userId", "requestId", "definition"],
            list: ["userId", "kind"],
            listIntegrations: ["userId"],
          };
          if (
            !input ||
            typeof input !== "object" ||
            Array.isArray(input) ||
            Object.keys(input).some(
              (key) => !fields[capability[1]].includes(key),
            )
          )
            throw Object.assign(new Error("Invalid capability input"), {
              code: "invalid_params",
            });
          send(200, {
            result:
              capability[1] === "skillCreationTask"
                ? await skillCreationTask(
                    { home, port: request.socket.localPort },
                    input,
                  )
                : await catalog[capability[1]](input),
          });
          return true;
        }
        const result = platform.runtime[match[1]](input);
        if (["submit", "retry", "pause"].includes(match[1]))
          void platform.drain().catch(() => {});
        send(200, { result });
        return true;
      } catch (error) {
        send(
          {
            invalid_params: 400,
            forbidden: 403,
            not_found: 404,
            conflict: 409,
          }[error.code] ?? 500,
          { error: { code: error.code ?? "internal", message: error.message } },
        );
        return true;
      }
    },
  };
}

const definitionSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "revision",
    "name",
    "category",
    "svg",
    "source",
    "origins",
    "auth",
    "operations",
    "capabilities",
  ],
  properties: {
    version: { const: 2 },
    transport: { type: "object", additionalProperties: false, required: ["kind"], properties: {
      kind: { enum: ["http", "mcp", "cli"] }, endpoint: { type: "string" }, command: { type: "string" }, credentialEnv: { type: "string" },
    } },
    setup: { type: "object", additionalProperties: false, required: ["label", "guideUrl", "permissions"], properties: {
      label: { type: "string" }, guideUrl: { type: "string" }, permissions: { type: "array", items: { type: "string" } },
    } },
    probe: { type: "object", additionalProperties: false, required: ["operation", "input", "cost"], properties: {
      operation: { type: "string" }, input: { type: "object" }, cost: { type: "string" },
    } },
    id: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9_-]+$",
    },
    revision: { type: "string", maxLength: 200 },
    name: { type: "string", maxLength: 200 },
    category: { type: "string", maxLength: 200 },
    svg: {
      type: "string",
      description: "Required safe SVG, at most 50000 characters",
    },
    source: {
      type: "object",
      additionalProperties: false,
      required: ["docsUrl", "sourceUrl", "version"],
      properties: {
        docsUrl: {
          type: "string",
          format: "uri",
          description: "Official HTTPS documentation",
        },
        sourceUrl: {
          type: "string",
          format: "uri",
          description: "HTTPS source reference",
        },
        version: {
          type: "string",
          description: "Version or research date; identify unpinned sources",
        },
      },
    },
    origins: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: {
        type: "string",
        format: "uri",
        description: "Exact HTTPS origin",
      },
    },
    auth: {
      type: "object",
      additionalProperties: false,
      required: ["type", "vaultRef"],
      properties: {
        type: { enum: ["bearer", "apiKey"] },
        vaultRef: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9._@-]+$",
          description:
            "Vault reference only; never put credentials in a definition",
        },
        header: { type: "string", description: "Required for apiKey" },
      },
    },
    headers: {
      type: "object",
      description:
        "Optional constant accept or x-…version headers; no credentials",
      additionalProperties: { type: "string" },
    },
    capabilities: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: { type: "string" },
    },
    operations: {
      type: "object",
      minProperties: 1,
      maxProperties: 100,
      additionalProperties: {
        type: "object",
        additionalProperties: false,
        required: ["inputSchema", "outputSchema", "capability"],
        anyOf: [{ required: ["method", "path"] }, { required: ["tool"] }, { required: ["args", "stdin"] }],
        properties: {
          method: { enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
          path: {
            type: "string",
            description: "Absolute path on an allowed origin",
          },
          capability: { type: "string" },
          effect: { enum: ["read", "write"] },
          tool: { type: "string" },
          args: { type: "array", maxItems: 100, items: { anyOf: [{ type: "string" }, { type: "object", additionalProperties: false, required: ["input"], properties: { input: { type: "string" } } }] } },
          stdin: { enum: ["json", "none"] },
          inputSchema: { $ref: "#/properties/definition/$defs/valueSchema" },
          outputSchema: { $ref: "#/properties/definition/$defs/valueSchema" },
        },
      },
    },
  },
  $defs: {
    valueSchema: {
      type: "object",
      description:
        "Supported JSON schema subset; unknown keywords are rejected",
      required: ["type"],
      additionalProperties: false,
      properties: {
        type: {
          enum: [
            "object",
            "array",
            "string",
            "number",
            "integer",
            "boolean",
            "null",
          ],
        },
        properties: {
          type: "object",
          additionalProperties: {
            $ref: "#/properties/definition/$defs/valueSchema",
          },
        },
        required: { type: "array", items: { type: "string" } },
        additionalProperties: { type: "boolean" },
        items: { $ref: "#/properties/definition/$defs/valueSchema" },
        enum: { type: "array", minItems: 1, maxItems: 100 },
      },
    },
  },
};

export function createRunBroker({
  browser,
  catalog,
  resolveSkills,
  integrationAccounts = () => [],
  hostId,
}) {
  const sessions = new Map();
  let browserAdapter = browser;
  let connections;
  const discovery = {
    "integration.context": { input: {}, effect: "Read this host, worker context, integration instructions and supported definition contract" },
    "integration.request": { input: { requestId: "string", id: "string", revision: "string", operations: "string[]" }, grant: "catalog.write", effect: "Request user credentials and access in Integrations. Returns navigation links, never credentials." },
    "integration.status": { input: {}, effect: "Read this worker's connection requests and recovery actions" },
    "browser.open": { input: {}, effect: "Open one browser session" },
    "browser.resume": {
      input: { sessionId: "string" },
      effect: "Recover control after owner releases the session",
    },
    "browser.execute": {
      input: { lease: "object", command: "object" },
      effect: "Execute one browser command",
    },
    "browser.close": {
      input: { sessionId: "string" },
      effect: "Close a browser session",
    },
    "browser.artifact": {
      input: { sessionId: "string", artifactId: "string" },
      effect: "Read a saved browser artifact",
    },
    "integration.create": {
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["requestId", "definition"],
        properties: {
          requestId: { type: "string", minLength: 1, maxLength: 500 },
          definition: definitionSchema,
        },
      },
      grant: "catalog.write",
      effect:
        "Save one integration definition; does not assign credentials or execution grants",
    },
    "integration.execute": {
      input: {
        accountId: "string",
        id: "string",
        revision: "string",
        operation: "string",
        input: "object",
        origin: "string (required for HTTP, omitted for native)",
      },
      effect: "Execute one authorized integration operation",
    },
    "skills.resolve": {
      input: { projectId: "string" },
      effect: "Read assigned pinned skills",
    },
  };
  function authorize(identity) {
    return [...sessions.values()].some(
      (session) =>
        session.identity.userId === identity.userId &&
        session.identity.workerId === identity.workerId &&
        session.identity.runId === identity.runId &&
        session.checkGrant("browser"),
    );
  }
  async function execute(token, operation, input) {
    const session = sessions.get(token);
    if (!session || session.signal.aborted || !session.checkGrant("broker"))
      throw Object.assign(new Error("Run authorization denied"), {
        code: "forbidden",
      });
    const { identity, checkGrant, worker } = session;
    const fields = {
      discovery: [],
      "integration.context": [],
      "integration.status": [],
      "integration.request": ["requestId", "id", "revision", "operations"],
      "browser.open": [],
      "browser.resume": ["sessionId"],
      "browser.execute": ["lease", "command"],
      "browser.close": ["sessionId"],
      "browser.artifact": ["sessionId", "artifactId"],
      "integration.create": ["requestId", "definition"],
      "integration.execute": [
        "accountId",
        "id",
        "revision",
        "operation",
        "input",
        "origin",
      ],
      "skills.resolve": ["projectId"],
    };
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      !fields[operation] ||
      Object.keys(input).some((key) => !fields[operation].includes(key))
    )
      throw Object.assign(new Error("Invalid broker input"), {
        code: "invalid_params",
      });
    if (operation === "integration.context") return integrationContext({ hostId, worker, identity });
    if (operation === "integration.status" && connections) return connections.list(identity);
    if (operation === "integration.request" && connections && checkGrant("catalog.write")) return connections.request({ ...input, ...identity });
    if (operation === "discovery") {
      const integrations = [];
      for (const ref of worker.integrations) {
        if (!catalog) break;
        let definition;
        try {
          definition = await catalog.getIntegration(
            identity.userId,
            ref.id,
            ref.revision,
          );
        } catch (error) {
          if (error.code === "not_found") continue;
          throw error;
        }
        const accounts = integrationAccounts({
          ...identity,
          integrationId: ref.id,
          secretRef: definition.auth.vaultRef,
        }).filter(
          (accountId) =>
            catalog.authorizeAccount({
              ...identity,
              integrationId: ref.id,
              accountId,
            }) === true,
        );
        const operations = Object.entries(definition.operations)
          .filter(([name, op]) =>
            checkGrant(`${ref.id}@${ref.revision}:${op.capability}`) &&
            (definition.version !== 2 || accounts.some(accountId => connections?.canExecute({ ...identity, id: ref.id, revision: ref.revision, accountId, operation: name }))),
          )
          .map(([name, op]) => ({
            name,
            capability: op.capability,
            inputSchema: op.inputSchema,
            outputSchema: op.outputSchema,
          }));
        if (accounts.length && operations.length)
          integrations.push({
            id: ref.id,
            revision: ref.revision,
            name: definition.name,
            driver: definition.driver,
            origins: definition.origins ?? [],
            accounts,
            operations,
          });
      }
      return { commands: discovery, integrations, context: { hostId, workerId: identity.workerId, provider: worker.provider, accountId: worker.accountId }, connections: connections?.list(identity) ?? [] };
    }
    if (operation === "browser.open" && browserAdapter && checkGrant("browser"))
      return browserAdapter.open(identity);
    if (
      operation === "browser.resume" &&
      browserAdapter &&
      checkGrant("browser")
    )
      return browserAdapter.resume(identity, input.sessionId);
    if (
      operation === "browser.execute" &&
      browserAdapter &&
      checkGrant("browser")
    )
      return browserAdapter.execute(identity, input.lease, input.command);
    if (
      operation === "browser.close" &&
      browserAdapter &&
      checkGrant("browser")
    )
      return browserAdapter.closeSession(identity, input.sessionId);
    if (
      operation === "browser.artifact" &&
      browserAdapter &&
      checkGrant("browser")
    ) {
      const artifact = await browserAdapter.artifact(
        identity,
        input.sessionId,
        input.artifactId,
      );
      return { ...artifact, bytes: artifact.bytes.toString("base64") };
    }
    if (
      operation === "integration.create" &&
      catalog &&
      checkGrant("catalog.write")
    ) {
      if (
        typeof input.requestId !== "string" ||
        !input.requestId.trim() ||
        input.requestId.length > 500
      )
        throw Object.assign(new Error("Invalid request id"), {
          code: "invalid_params",
        });
      return catalog.createIntegration({
        userId: identity.userId,
        requestId: `worker:${identity.workerId}:${input.requestId}`,
        definition: input.definition,
      });
    }
    if (operation === "integration.execute" && catalog) {
      const definition = await catalog.getIntegration(identity.userId, input.id, input.revision);
      if (definition.version === 2 && !connections?.canExecute({ ...input, ...identity })) throw Object.assign(new Error("Connect this integration in the Integrations tab first"), { code: "forbidden" });
      return (definition.version === 2 ? connections : catalog).execute({
        ...input,
        ...identity,
        checkGrant,
        signal: session.signal,
      });
    }
    if (operation === "skills.resolve" && resolveSkills)
      return resolveSkills({
        ...identity,
        projectId: input.projectId,
        grants: worker.skills,
      });
    throw Object.assign(new Error("Broker operation denied"), {
      code: "forbidden",
    });
  }
  return {
    authorize,
    setConnections(value) { connections = value; },
    setBrowser(value) {
      browserAdapter = value;
    },
    register(token, context) {
      sessions.set(token, {
        identity: {
          userId: context.worker.userId,
          workerId: context.worker.id,
          runId: context.run.id,
        },
        checkGrant: context.checkGrant,
        signal: context.signal,
        worker: context.worker,
      });
    },
    async revoke(token) {
      const session = sessions.get(token);
      sessions.delete(token);
      if (session && browserAdapter?.closeRun)
        await browserAdapter.closeRun(session.identity);
    },
    async handle(request, url, response) {
      if (url.pathname !== "/api/worker-broker") return false;
      const send = (status, value) => {
        response.writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify(value));
      };
      try {
        if (request.method !== "POST")
          throw Object.assign(new Error("Method denied"), {
            code: "invalid_params",
          });
        let body = "";
        for await (const chunk of request) {
          body += chunk;
          if (Buffer.byteLength(body) > 2_000_000)
            throw Object.assign(new Error("Body too large"), {
              code: "invalid_params",
            });
        }
        const data = JSON.parse(body);
        if (
          !data ||
          Object.keys(data).some(
            (key) => !["operation", "input"].includes(key),
          ) ||
          typeof data.operation !== "string"
        )
          throw Object.assign(new Error("Invalid broker request"), {
            code: "invalid_params",
          });
        const token = String(request.headers.authorization ?? "").replace(
          /^Bearer /,
          "",
        );
        send(200, {
          result: await execute(token, data.operation, data.input ?? {}),
        });
      } catch (error) {
        send(
          {
            invalid_params: 400,
            forbidden: 403,
            not_found: 404,
            conflict: 409,
          }[error.code] ?? 500,
          { error: { code: error.code ?? "internal", message: error.message } },
        );
      }
      return true;
    },
  };
}
