const text = { type: "string", minLength: 1, maxLength: 1000 };
const boolean = { type: "boolean" };
const object = (properties = {}, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const jsonObject = { type: "object", maxProperties: 100 };
const reference = object({ id: text, revision: text });
const references = { type: "array", items: reference, maxItems: 100 };
const config = object({
  name: text, provider: { enum: ["claude", "codex", "omp"] }, accountId: text, model: text,
  instructions: { type: "string", maxLength: 100000 }, skills: references, integrations: references,
  filesystemMode: { const: "full" }, appearance: jsonObject, fallbackTargets: { type: "array", maxItems: 2, items: object({ provider: text, accountId: text, model: text }) },
  role: text, mode: { enum: ["normal", "plan", "operator", "orchestrate", "draft"] },
}, ["name", "provider", "accountId", "model", "instructions"]);
const commands = [];
const add = (domain, action, mutating, input = object()) => commands.push({ domain, action, mutating, input });
add("presentation", "get", false);
add("presentation", "update", true, object({ name: { type: "string", minLength: 1, maxLength: 256 }, kind: { enum: ["cloud", "personal", "unknown"] }, expectedRevision: { type: "integer", minimum: 1 }, requestId: { type: "string", minLength: 1, maxLength: 128 } }));
add("host", "status", false);
add("host", "devices", false);
add("host", "pair", true, object({ access: { enum: ["member", "owner"] } }, []));
add("host", "revoke", true, object({ deviceId: text }));
add("worker", "discovery", false);
add("worker", "list", false);
add("worker", "view", false, object({ workerId: text }));
add("worker", "create", true, object({ requestId: text, projectId: text, config }, ["requestId", "config"]));
add("worker", "configure", true, object({ requestId: text, workerId: text, config }));
add("worker", "submit", true, object({ requestId: text, workerId: text, content: { type: "string", minLength: 1, maxLength: 650000 }, references: jsonObject }, ["requestId", "workerId", "content"]));
add("worker", "retry", true, object({ requestId: text, workerId: text, runId: text }));
add("worker", "pause", true, object({ workerId: text, paused: boolean }));
add("worker", "cancel", true, object({ workerId: text, runId: text }));
add("owner", "discovery", false);
add("owner", "assignments", false);
const assignment = (kind, fields) => object({ kind: { const: kind }, ...fields });
add("owner", "assign", true, { oneOf: [
  assignment("account", { provider: { enum: ["claude", "codex", "omp"] }, accountId: text, enabled: boolean }),
  assignment("workspace", { workerId: text, path: text, enabled: boolean }),
  assignment("project", { projectId: text, path: text, enabled: boolean }),
  assignment("grants", { workerId: text, grants: { type: "array", items: text, maxItems: 256 } }),
  assignment("secret", { workerId: text, integrationId: text, accountId: text, secretRef: text, enabled: boolean }),
] });
add("owner", "storeSecret", true, object({ integrationId: text, accountId: text, secretRef: text, secret: { type: "string", minLength: 1, maxLength: 65536 } }));
add("scheduler", "list", false);
add("scheduler", "occurrences", false);
add("scheduler", "upsert", true, object({ schedule: jsonObject }));
for (const action of ["pause", "resume", "run", "remove"]) add("scheduler", action, true, object({ id: text }));
add("capabilities", "discovery", false);
add("capabilities", "list", false, object({ kind: text }));
add("capabilities", "listIntegrations", false);
add("capabilities", "skillCreationTask", false, object({ requestId: text, name: text, projectPath: text }));
add("capabilities", "importProjectSkill", true, object({ requestId: text, name: text, projectPath: text, source: text }));
for (const action of ["createSkill", "importSkill"]) add("capabilities", action, true,
  object({ requestId: text, id: text, revision: text, name: text, projectId: text, source: text, content: { type: "string", maxLength: 500000 } }, ["requestId", "id", "revision", "name", "projectId", "source", ...(action === "createSkill" ? ["content"] : [])]));
add("capabilities", "assignSkill", true, object({ requestId: text, workerId: text, id: text, revision: text, projectId: text }));
add("capabilities", "createIntegration", true, object({ requestId: text, definition: jsonObject }));
add("integrations", "list", false);
add("integrations", "connect", true, object({ connectionId: text, secret: { type: "string", minLength: 1, maxLength: 65536 }, requestId: text }, ["connectionId", "secret"]));
for (const action of ["check", "disconnect"]) add("integrations", action, true, object({ connectionId: text, requestId: text }, ["connectionId"]));
add("browser", "frame", false, object({ workerId: text }));
for (const action of ["open", "close"]) add("browser", action, true, object({ workerId: text }));
add("browser", "command", true, object({ workerId: text, command: jsonObject }));

export const HOST_COMMANDS = Object.freeze(commands);
export function hostCommand(domain, action) {
  return HOST_COMMANDS.find(command => command.domain === domain && command.action === action);
}
export function hostRequestSchema(mutating) {
  return { oneOf: HOST_COMMANDS.filter(command => command.mutating === mutating).map(command => object({ domain: { const: command.domain }, action: { const: command.action }, input: command.input })) };
}
