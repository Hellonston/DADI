const object = (properties = {}, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const text = { type: "string", minLength: 1, maxLength: 16384 };
const session = object({
  id: text,
  state: { enum: ["starting", "waiting", "finishing", "connected", "failed", "cancelled", "expired"] },
  expiresAt: { type: "integer", minimum: 0 },
  authUrl: text,
  error: text,
}, ["id", "state", "expiresAt"]);
const status = object({ installed: { type: "boolean" }, connected: { type: "boolean" }, accountId: { const: "phone" }, session }, ["installed", "connected", "accountId"]);
const action = (inputSchema, mutating, effect) => ({ inputSchema, resultSchema: status, mutating, effect });

export const PROVIDER_SETUP_ACTIONS = {
  "providers.status": action(object(), false, "Read Codex installation, verified account status, and pending sign-in"),
  "providers.connect": action(object(), true, "Start one official Codex browser login on this host; reuse a pending login"),
  "providers.complete": action(object({ sessionId: text, callbackUrl: text }), true, "Deliver this login's matching loopback callback to its waiting Codex CLI"),
  "providers.cancel": action(object({ sessionId: text }), true, "Cancel this pending Codex login without deleting a connected account"),
};
