import { randomUUID } from "node:crypto";
import { BROWSER_OBSERVATION_SCHEMA } from "../../../protocol/src/browser-observation.mjs";

const identity = {
  userId: { type: "string", minLength: 1 },
  workerId: { type: "string", minLength: 1 },
};
const browserInput = (properties) => ({
  type: "object",
  properties: { ...identity, ...properties },
  required: ["userId", "workerId", ...Object.keys(properties)],
  additionalProperties: false,
});
const commandShape = (type, properties, required) => ({
  type: "object",
  properties: { type: { const: type }, ...properties },
  required: ["type", ...required],
  additionalProperties: false,
});
const commands = [
  commandShape("navigate", { url: { type: "string", minLength: 1 } }, ["url"]),
  commandShape(
    "pointer",
    { x: { type: "number", minimum: 0 }, y: { type: "number", minimum: 0 } },
    ["x", "y"],
  ),
  commandShape("text", { text: { type: "string", maxLength: 100000 } }, [
    "text",
  ]),
  commandShape("key", { key: { type: "string", minLength: 1 } }, ["key"]),
  commandShape("scroll", { x: { type: "number" }, y: { type: "number" } }, []),
];
export const ownerBrowserDiscovery = Object.freeze({
  watch: {
    inputSchema: browserInput({}),
    resultSchema: BROWSER_OBSERVATION_SCHEMA,
    effect: "Watch the agent browser without taking input control",
    readback: "Returns the current image, input owner, and browser action, or idle state",
    retry: "Safe to repeat; follows the worker across runs",
  },
  open: {
    inputSchema: browserInput({}),
    effect: "Take owner control of a worker browser",
    readback: "Returns a lease and frame dimensions",
    retry: "Returns the existing owner view",
  },
  frame: {
    inputSchema: browserInput({}),
    effect: "Read the current owner frame",
    readback: "Returns frame data",
    retry: "Safe to repeat",
  },
  command: {
    inputSchema: browserInput({ command: { oneOf: commands } }),
    effect: "Execute one owner browser command",
    readback: "Returns the command result",
    retry: "Read the frame before retrying an uncertain command",
  },
  close: {
    inputSchema: browserInput({}),
    effect: "Release owner control",
    readback: "Returns closed state",
    retry: "Read current view before repeating",
  },
});
function validCommand(command) {
  const schema = commands.find(
    (item) => item.properties.type.const === command?.type,
  );
  if (
    !schema ||
    Object.keys(command).some((key) => !Object.hasOwn(schema.properties, key))
  )
    return false;
  return (
    schema.required.every((key) => Object.hasOwn(command, key)) &&
    Object.entries(command).every(([key, value]) => {
      const field = schema.properties[key];
      if (key === "type") return true;
      if (field.type === "string")
        return (
          typeof value === "string" &&
          value.length >= (field.minLength ?? 0) &&
          value.length <= (field.maxLength ?? Infinity)
        );
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= (field.minimum ?? -Infinity)
      );
    })
  );
}

// The host verifies ownership before it uses the engine's trusted session discovery.
export class OwnerBrowser {
  constructor({ browser, runtime }) {
    this.browser = browser;
    this.runtime = runtime;
    this.views = new Map();
  }

  key(userId, workerId) {
    return JSON.stringify([userId, workerId]);
  }

  authorize(identity) {
    const view = this.views.get(this.key(identity.userId, identity.workerId));
    return !!view && view.identity?.runId === identity.runId;
  }

  async open(userId, workerId, key) {
    const borrowed = this.browser.activeSession(userId, workerId);
    const identity = borrowed?.identity ?? {
      userId,
      workerId,
      runId: `owner-${randomUUID()}`,
    };
    const view = this.views.get(key);
    view.identity = identity;
    view.borrowed = !!borrowed;
    let sessionId = borrowed?.sessionId;
    try {
      if (!sessionId) sessionId = (await this.browser.open(identity)).sessionId;
      view.lease = await this.browser.take(identity, sessionId, randomUUID());
      return view;
    } catch (error) {
      if (!borrowed && sessionId)
        await this.browser.closeRun(identity, { force: true });
      if (this.views.get(key) === view) this.views.delete(key);
      throw Object.assign(new Error("The browser could not open on this computer. Check browser setup, then retry."), {
        code: "unavailable", detail: error.message, retryableIdempotency: true,
      });
    }
  }

  async request(action, input) {
    const fields = {
      watch: ["userId", "workerId"],
      open: ["userId", "workerId"],
      frame: ["userId", "workerId"],
      command: ["userId", "workerId", "command"],
      close: ["userId", "workerId"],
    };
    if (
      !fields[action] ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some((key) => !fields[action].includes(key))
    )
      throw new Error("Invalid browser request");
    input = structuredClone(input);
    const { userId, workerId } = input;
    this.runtime().view({ userId, workerId });
    if (action === "watch") {
      const observation = await this.browser.observe(userId, workerId);
      this.runtime().view({ userId, workerId });
      return observation;
    }
    const key = this.key(userId, workerId);
    let view = this.views.get(key);
    if (action === "open") {
      if (view?.closing) {
        await view.closing;
        return this.request(action, input);
      }
      if (!view) {
        view = {};
        this.views.set(key, view);
        view.pending = this.open(userId, workerId, key);
      }
      view = await view.pending;
      return { lease: view.lease, width: 1280, height: 800 };
    }
    if (!view && action === "close") return { closed: true };
    if (!view) throw new Error("Open the browser first");
    if (action === "close") {
      await this.closeView(key, view);
      return { closed: true };
    }
    if (view.closing) throw new Error("Browser is closing");
    view = await view.pending;
    if (action === "frame")
      return this.browser.execute(view.identity, view.lease, { type: "frame" });
    if (action === "command") {
      const command = structuredClone(input.command);
      if (!validCommand(command))
        throw new Error("Invalid owner browser command");
      return this.browser.execute(view.identity, view.lease, command);
    }
  }

  closeView(key, view) {
    return (view.closing ??= (async () => {
      try {
        await view.pending;
        await this.browser.finishOwner(
          view.identity,
          view.lease,
          view.borrowed,
        );
      } finally {
        if (this.views.get(key) === view) this.views.delete(key);
      }
    })());
  }

  async close() {
    await Promise.allSettled(
      [...this.views.entries()].map(([key, view]) => this.closeView(key, view)),
    );
  }
}
