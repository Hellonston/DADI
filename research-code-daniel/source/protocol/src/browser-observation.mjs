const nullableText = { type: ["string", "null"] };
export const BROWSER_OBSERVATION_SCHEMA = {
  type: "object",
  required: ["state", "owner", "sessionId", "runId", "data", "mediaType", "width", "height", "url", "title", "activity"],
  additionalProperties: false,
  properties: {
    state: { enum: ["idle", "watching", "controlling"] },
    owner: { enum: ["agent", "human", null] },
    sessionId: nullableText,
    runId: nullableText,
    data: nullableText,
    mediaType: { const: "image/jpeg" },
    width: { type: "number", minimum: 1 },
    height: { type: "number", minimum: 1 },
    url: { type: "string" },
    title: { type: "string" },
    activity: {
      anyOf: [
        { type: "null" },
        {
          type: "object",
          required: ["type", "actor", "status", "startedAt"],
          additionalProperties: false,
          properties: {
            type: { type: "string" },
            actor: { enum: ["agent", "human"] },
            status: { enum: ["running", "completed", "failed"] },
            startedAt: { type: "integer", minimum: 0 },
            finishedAt: { type: "integer", minimum: 0 },
          },
        },
      ],
    },
  },
};
