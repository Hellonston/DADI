import { PROVIDER_SETUP_ACTIONS } from "./provider-setup.mjs";
import { LIVE_CHAT_ACTIONS } from "./provider-models.mjs";
import { BROWSER_OBSERVATION_SCHEMA } from "./browser-observation.mjs";
import { deepFreeze } from "./schema.mjs";
import { HOST_COMMANDS } from "./host-commands.mjs";
import { TEAM_OWNER_ACTIONS } from "./teams.mjs";

const text = { type: "string" };
const id = { type: "string", minLength: 1, maxLength: 128 };
const boolean = { type: "boolean" };
const number = { type: "number" };
const object = (properties = {}, required = Object.keys(properties), additionalProperties = false) => ({ type: "object", properties, required, additionalProperties });
const array = (items, options = {}) => ({ type: "array", items, ...options });
const optionalObject = (properties, required) => object(properties, required, true);
const ref = object({ id, revision: { type: "string", minLength: 1, maxLength: 200 } });
const target = object({ provider: { enum: ["claude", "codex", "omp"] }, accountId: id, model: id });
const appearance = object({
  shape: { enum: ["auto", "circle", "squircle", "pill", "triangle", "hexagon", "cloud", "drop"] },
  color: { enum: ["blue", "mint", "amber", "violet", "rose", "cyan", "olive", "clay", "steel", "graphite"] },
  image: { type: ["string", "null"], maxLength: 1500000 },
});
export const WORKSPACE_WORKER_CONFIG = object({
  name: { type: "string", minLength: 1, maxLength: 1000 },
  ...target.properties,
  instructions: { type: "string", maxLength: 100000 },
  role: { type: "string", minLength: 1, maxLength: 200 },
  mode: { enum: ["normal", "plan", "operator", "orchestrate", "draft"] },
  filesystemMode: { const: "full" },
  skills: array(ref, { maxItems: 100 }),
  integrations: array(ref, { maxItems: 100 }),
  fallbackTargets: array(target, { maxItems: 2 }),
  appearance,
}, ["name", "provider", "accountId", "model", "instructions"]);
const worker = optionalObject({ ...WORKSPACE_WORKER_CONFIG.properties, id, paused: boolean }, ["id", "name", "provider", "accountId", "model", "instructions", "skills", "integrations", "filesystemMode", "paused"]);
const message = optionalObject({ id, role: { enum: ["user", "assistant"] }, content: text, createdAt: { type: "integer", minimum: 0 } });
const run = optionalObject({ id, state: text });
const view = optionalObject({ worker, messages: array(message), runs: array(run) });
const catalogItem = optionalObject({ id, revision: text, name: text });
const assignments = object({
  accounts: array(object(target.properties, ["provider", "accountId"], true)),
  workspaces: { type: "object", additionalProperties: text },
  projects: { type: "object", additionalProperties: text },
  grants: { type: "object", additionalProperties: array(text) },
  secretAssignments: array(text),
}, ["accounts", "workspaces", "grants", "secretAssignments"], true);
const schedule = optionalObject({ id, name: text, workerId: id, prompt: text, cron: text, timezone: text, enabled: boolean });
const profileInput = (create) => object({
  ...(create ? {} : { workerId: id }),
  config: WORKSPACE_WORKER_CONFIG,
  projectId: id,
  catalogWrite: boolean,
}, create ? ["config", "catalogWrite"] : ["workerId", "config", "catalogWrite"]);
const profileResult = object({ worker, complete: boolean, error: text }, ["worker", "complete"]);
const entry = (inputSchema, resultSchema, mutating, effect) => ({ inputSchema, resultSchema, mutating, effect });
const skillInput = { id, revision: id, name: id, projectId: id, source: { type: "string", minLength: 1, maxLength: 4096 } };
const browserCommand = {
  oneOf: [
    object({ type: { const: "navigate" }, url: { type: "string", minLength: 1, maxLength: 8192 } }),
    object({ type: { const: "pointer" }, x: { type: "number", minimum: 0 }, y: { type: "number", minimum: 0 } }),
    object({ type: { const: "scroll" }, x: number, y: number }, ["type"]),
    object({ type: { const: "text" }, text: { type: "string", maxLength: 100000 } }),
    object({ type: { const: "key" }, key: id }),
  ],
};
const teamActions = Object.fromEntries(Object.entries(TEAM_OWNER_ACTIONS).map(([name, definition]) => {
  const properties = Object.fromEntries(Object.entries(definition.inputSchema.properties).filter(([key]) => key !== "requestId"));
  return [`teams.${name}`, entry(object(properties), definition.resultSchema, definition.mutating, definition.effect)];
}));

const integrationActions = Object.fromEntries(HOST_COMMANDS.filter(command => command.domain === "integrations").map(command => [
  `integrations.${command.action}`,
  entry(object(Object.fromEntries(Object.entries(command.input.properties).filter(([key]) => key !== "requestId")), command.input.required), command.action === "list" ? array({ type: "object" }) : { type: "object" }, command.mutating,
    command.action === "list" ? "Read checked integration connections without credentials" : "Update one integration connection through its owning host"),
]));

export const WORKSPACE_ACTIONS = deepFreeze({
  ...integrationActions,
  ...PROVIDER_SETUP_ACTIONS,
  ...LIVE_CHAT_ACTIONS,
  "agents.list": entry(object(), array(worker), false, "List persistent personal agents"),
  "agents.view": entry(object({ workerId: id }), view, false, "Read the agent conversation, runs, and recovery state"),
  "agents.create": entry(profileInput(true), profileResult, true, "Create an agent and apply its selected workspace and capability grants; incomplete setup returns the saved agent"),
  "agents.configure": entry(profileInput(false), profileResult, true, "Save the existing agent configuration and selected capability grants"),
  "agents.remove": entry(object({ workerId: id }), worker, true, "Remove an agent from Inbox, stop its runs, and retain its history"),
  "agents.submit": entry(object({ workerId: id, content: { type: "string", minLength: 1, maxLength: 1000000 } }), object({ messageId: id, runId: id }), true, "Accept one message and queue one agent run"),
  "agents.pause": entry(object({ workerId: id, paused: boolean }), worker, true, "Pause or resume queued agent work"),
  "agents.cancel": entry(object({ workerId: id, runId: id }), run, true, "Cancel one queued or running agent run"),
  "agents.retry": entry(object({ workerId: id, runId: id }), object({ runId: id }), true, "Retry a failed or interrupted run through the canonical worker runtime"),
  ...teamActions,
  "assignments.read": entry(object(), assignments, false, "Read existing account, workspace, and grant assignments without credentials"),
  "catalog.skills": entry(object(), array(catalogItem), false, "List owned immutable skill revisions"),
  "catalog.integrations": entry(object(), array(catalogItem), false, "List installed native and executable integrations"),
  "skills.create": entry(object({ ...skillInput, content: { type: "string", minLength: 1, maxLength: 1048576 } }), catalogItem, true, "Create and pin one SKILL.md revision in an existing authorized directory"),
  "skills.import": entry(object(skillInput), catalogItem, true, "Import and pin an existing skill directory"),
  "credentials.store": entry(object({ workerId: id, integrationId: id, accountId: id, secretRef: id, secret: { type: "string", minLength: 1, maxLength: 65536 } }), object({ stored: { const: true } }), true, "Store an integration credential on the computer and assign its slot to the selected agent without returning it"),
  "schedules.list": entry(object(), array(schedule), false, "List schedules belonging to personal agents"),
  "schedules.save": entry(object({ id, workerId: id, projectId: id, name: { type: "string", minLength: 1, maxLength: 200 }, prompt: { type: "string", minLength: 1, maxLength: 1000000 }, cron: { type: "string", minLength: 1, maxLength: 500 }, timezone: id, enabled: boolean, reuseSession: boolean, workspaceMode: { enum: ["current", "worktree"] } }), schedule, true, "Save a schedule using the selected agent and project through the shared scheduler"),
  "schedules.pause": entry(object({ id }), schedule, true, "Pause a personal-agent schedule"),
  "schedules.resume": entry(object({ id }), schedule, true, "Resume a personal-agent schedule"),
  "schedules.remove": entry(object({ id }), schedule, true, "Remove a personal-agent schedule and cancel its active occurrences"),
  "schedules.run": entry(object({ id }), optionalObject({ id, scheduleId: id }), true, "Queue one manual occurrence of a personal-agent schedule"),
  "browser.watch": entry(object({ workerId: id }), BROWSER_OBSERVATION_SCHEMA, false, "Watch the agent page without taking input control"),
  "browser.open": entry(object({ workerId: id }), { type: "object" }, true, "Take owner control of the selected agent browser"),
  "browser.frame": entry(object({ workerId: id }), optionalObject({ data: text, mediaType: text, width: number, height: number, url: text, title: text }), false, "Read the current browser image"),
  "browser.command": entry(object({ workerId: id, command: browserCommand }), { type: "object" }, true, "Send one owner browser command; inspect the frame after an uncertain outcome"),
  "browser.close": entry(object({ workerId: id }), { type: "object" }, true, "Release the selected owner browser view"),
  "creator.assets": entry(object({ projectId: id }), array(optionalObject({ id, name: text, kind: text, mime: text, size: number, sha256: text, projectId: id, source: text, createdAt: number })), false, "Read the same media bin as desktop Creator"),
  "creator.import": entry(object({ projectId: id, uploadAssetId: id, baseAssetId: id, baseSha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, operation: { enum: ["crop-resize", "trim-volume", "edit-content", "video-edit"] } }, ["projectId", "uploadAssetId"]), optionalObject({ asset: optionalObject({ id }) }), true, "Import an uploaded file or edited version into the canonical desktop media store"),
  "creator.briefs": entry(object({ projectId: id }), array(optionalObject({ id, title: text, state: text, version: number })), false, "List sourced creative briefs"),
  "creator.brief": entry(object({ projectId: id, id }), { type: "object" }, false, "Read immutable brief versions and their sources"),
  "creator.submit": entry(object({ projectId: id, id, version: { type: "integer", minimum: 1 } }), { type: "object" }, true, "Submit the displayed immutable brief version for review"),
  "creator.approve": entry(object({ projectId: id, id, version: { type: "integer", minimum: 1 }, sha256: { type: "string", pattern: "^[a-f0-9]{64}$" } }), { type: "object" }, true, "Approve exactly the brief version and hash the owner reviewed"),
  "creator.handoff": entry(object({ projectId: id, id, version: { type: "integer", minimum: 1 }, selected: array(id, { minItems: 1, maxItems: 100 }), copy: array({ type: "string", maxLength: 500 }, { maxItems: 20 }) }), optionalObject({ handoffId: id, projectId: id, sha256: text }), true, "Create one immutable approved-brief handoff with selected reference hashes"),
  "creator.handoffs": entry(object({ projectId: id }), array({ type: "object" }), false, "Read approved creative handoff packages"),
  "background.install": entry(object(), { type: "object" }, true, "Register and start the existing background host through the canonical owner interface"),
});

const requestSchema = (mutating) => ({ oneOf: Object.entries(WORKSPACE_ACTIONS).filter(([, definition]) => definition.mutating === mutating).map(([action, definition]) => object({ action: { const: action }, input: definition.inputSchema })) });
export const WORKSPACE_METHODS = deepFreeze({
  "workspace.read": { mutating: false, mobile: true, capability: "personal.inbox.v1", params: requestSchema(false), result: object({ value: true }) },
  "workspace.mutate": { mutating: true, mobile: true, capability: "personal.inbox.v1", params: requestSchema(true), result: object({ value: true }) },
});
