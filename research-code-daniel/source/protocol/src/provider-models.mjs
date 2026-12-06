import { RECORD_SCHEMAS } from "./records.mjs";

const id = { type: "string", minLength: 1, maxLength: 200 };
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
export const PROVIDER_MODEL_TARGET = object({ provider: { const: "codex" }, accountId: id, model: id });
const choice = object({ ...PROVIDER_MODEL_TARGET.properties, name: id, isDefault: { type: "boolean" } });
export const LIVE_CHAT_ACTIONS = {
  "providers.models": { inputSchema: object({}), resultSchema: { type: "array", items: choice, maxItems: 1000 }, mutating: false, effect: "Read the connected host account's Codex model catalog without starting inference" },
  "sessions.create": { inputSchema: object({ projectId: id, mode: { const: "action" }, title: { type: "string", maxLength: 1000 }, target: PROVIDER_MODEL_TARGET }, ["projectId", "mode", "target"]), resultSchema: RECORD_SCHEMAS.session, mutating: true, effect: "Create one durable coding conversation pinned to the selected provider, account and model" },
};
