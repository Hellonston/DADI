import { deepFreeze } from "./schema.mjs";

const id = { type: "string", minLength: 1, maxLength: 128 };
const string = { type: "string" };
const object = (properties, required = Object.keys(properties), additionalProperties = false) => ({ type: "object", properties, required, additionalProperties });
const array = (items) => ({ type: "array", items });
const members = { type: "array", items: id, minItems: 1, maxItems: 20, uniqueItems: true };
const team = object({ id, name: string, memberIds: members, paused: { type: "boolean" }, createdAt: { type: "integer", minimum: 0 } }, undefined, true);
const view = object({
  team,
  members: array(object({ id, name: string }, undefined, true)),
  messages: array(object({ id, role: { enum: ["user", "assistant"] }, content: string, createdAt: { type: "integer", minimum: 0 }, workerId: id }, ["id", "role", "content", "createdAt"], true)),
  runs: array(object({ id, workerId: id, turnId: id, state: string }, undefined, true)),
  turns: array(object({ id, state: string, createdAt: { type: "integer", minimum: 0 } }, undefined, true)),
});
const fields = { userId: id, requestId: id, teamId: id, turnId: id, name: { type: "string", minLength: 1, maxLength: 200 }, memberIds: members, content: { type: "string", minLength: 1, maxLength: 1000000 }, paused: { type: "boolean" } };
const action = (required, resultSchema, effect, mutating) => ({
  required,
  inputSchema: object(Object.fromEntries(required.map((key) => [key, fields[key]]))),
  resultSchema,
  effect,
  mutating,
  readback: "Read the team view for current members, messages, and run states",
  retry: required.includes("requestId") ? "Repeat the same request id and input to recover the same effect" : "Read current state before repeating a change",
});

export const TEAM_ACTIONS = deepFreeze({
  list: action(["userId"], array(team), "List owned teams", false),
  view: action(["userId", "teamId"], view, "Read the team conversation and member runs", false),
  create: action(["userId", "requestId", "name", "memberIds"], team, "Create one persistent team", true),
  configure: action(["userId", "requestId", "teamId", "name", "memberIds"], team, "Change the name and members for future messages", true),
  submit: action(["userId", "requestId", "teamId", "content"], object({ turnId: id }), "Save one team message and queue one run per member", true),
  pause: action(["userId", "teamId", "paused"], team, "Pause or resume dispatch of new team messages", true),
  archive: action(["userId", "teamId"], team, "Archive the team and cancel its pending member work while keeping conversation history", true),
  cancel: action(["userId", "teamId", "turnId"], view, "Cancel pending member runs for one team message", true),
  retry: action(["userId", "requestId", "teamId", "turnId"], view, "Retry incomplete dispatch and failed or interrupted member runs", true),
});

export const TEAM_OWNER_ACTIONS = deepFreeze(Object.fromEntries(Object.entries(TEAM_ACTIONS).map(([name, definition]) => [name, {
  ...definition,
  required: definition.required.filter((key) => key !== "userId"),
  inputSchema: {
    ...definition.inputSchema,
    properties: Object.fromEntries(Object.entries(definition.inputSchema.properties).filter(([key]) => key !== "userId")),
    required: definition.inputSchema.required.filter((key) => key !== "userId"),
  },
}])));
