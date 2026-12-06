import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { WORKSPACE_ACTIONS } from "../src/workspace.mjs";
import { validateJsonSchema } from "../src/schema.mjs";
import { validateParams } from "../src/envelope.mjs";

const wire = JSON.parse(await readFile(new URL("../vectors/workspace.json", import.meta.url), "utf8"));

test("real worker and Team outputs match the shared phone contract", async () => {
  for (const [action, value] of [["agents.list", wire.agents], ["teams.list", wire.teams], ["agents.view", wire.agentView], ["teams.view", wire.teamView]]) {
    assert.deepEqual(validateJsonSchema(value, WORKSPACE_ACTIONS[action].resultSchema), [], action);
  }
  const ios = JSON.parse(await readFile(new URL("../../ios/Tests/Fixtures/workspace.json", import.meta.url), "utf8"));
  assert.deepEqual(ios, wire);
  assert.equal(wire.teamView.messages[1].content, "Actual reply: Review the release");
});

test("phone workspace operations reject identity injection, arbitrary routes, and misplaced mutations", () => {
  for (const params of [
    { action: "agents.list", input: { userId: "foreign" } },
    { action: "fetch", input: { url: "http://localhost" } },
    { action: "credentials.store", input: {} },
  ]) assert.throws(() => validateParams("workspace.read", params));
  assert.throws(() => validateParams("workspace.read", { action: "teams.pause", input: { teamId: "team", paused: true } }));
  assert.doesNotThrow(() => validateParams("workspace.mutate", { action: "teams.pause", input: { teamId: "team", paused: true } }));
});
