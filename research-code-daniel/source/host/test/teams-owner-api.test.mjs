import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkerPlatform } from "../src/workers/platform.mjs";
import { createWorkerApi } from "../src/workers/api.mjs";
const execute = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/harness-host.mjs", import.meta.url));

test("owner API and CLI create live teams, reject forged identity, and return actual member replies", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "harness-team-api-"));
  const platform = await createWorkerPlatform({ home, start: false, executor: async () => ({ content: "Live team reply" }), authorizeAccount: ({ userId }) => userId === "local", resolveGrants: () => [] });
  const api = await createWorkerApi(platform, { home });
  const server = createServer(async (request, response) => {
    if (!(await api.handle(request, new URL(request.url, "http://localhost"), response))) {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await platform.close();
    await rm(home, { recursive: true, force: true });
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const token = (await readFile(join(home, "control-token"), "utf8")).trim();
  const config = { name: "Atlas", provider: "codex", accountId: "account", model: "model", instructions: "" };
  const agents = ["Atlas", "Nova"].map((name) => platform.runtime.create({ userId: "local", requestId: name, config: { ...config, name } }));
  const input = { requestId: "create-team", name: "Release", memberIds: agents.map((agent) => agent.id) };
  const env = { ...process.env, HARNESS_HOME: home, HARNESS_HOST_URL: endpoint };
  const discovery = JSON.parse((await execute(process.execPath, [cli, "team", "discovery"], { env })).stdout);
  assert.ok(discovery.create.inputSchema.required.includes("memberIds"));
  assert.equal(discovery.create.inputSchema.properties.userId, undefined);
  assert.equal(discovery.create.inputSchema.additionalProperties, false);
  const unauthorized = await fetch(`${endpoint}/api/teams/list`, { method: "POST", body: "{}" });
  assert.equal(unauthorized.status, 401);
  const forged = await fetch(`${endpoint}/api/teams/create`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ ...input, userId: "other" }) });
  assert.equal(forged.status, 400);
  assert.deepEqual(platform.teams.list({ userId: "local" }), []);
  const team = JSON.parse((await execute(process.execPath, [cli, "team", "create", JSON.stringify(input)], { env })).stdout);
  const replay = JSON.parse((await execute(process.execPath, [cli, "team", "create", JSON.stringify(input)], { env })).stdout);
  assert.equal(replay.id, team.id);
  const turn = JSON.parse((await execute(process.execPath, [cli, "team", "submit", JSON.stringify({ requestId: "send-team", teamId: team.id, content: "Review" })], { env })).stdout);
  assert.ok(turn.turnId);
  await platform.drain();
  const view = JSON.parse((await execute(process.execPath, [cli, "team", "view", JSON.stringify({ teamId: team.id })], { env })).stdout);
  assert.equal(view.messages.length, 3);
  assert.equal(view.turns[0].state, "succeeded");
  assert.equal(view.runs.length, 2);
  const archived = JSON.parse((await execute(process.execPath, [cli, "team", "archive", JSON.stringify({ teamId: team.id })], { env })).stdout);
  assert.ok(archived.archivedAt);
  assert.deepEqual(JSON.parse((await execute(process.execPath, [cli, "team", "list", "{}"], { env })).stdout), []);
  assert.equal(platform.teams.view({ userId: "local", teamId: team.id }).messages.length, 3);
});
