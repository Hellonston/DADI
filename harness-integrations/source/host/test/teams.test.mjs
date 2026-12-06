import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerStore } from "../src/workers/store.mjs";
import { WorkerRuntime } from "../src/workers/runtime.mjs";
import { TeamRuntime, teamDiscovery } from "../src/workers/teams.mjs";
import { validateJsonSchema } from "../../protocol/src/schema.mjs";

function fixture(executor = async ({ message }) => ({ content: `Reply to ${message.content}` }), authorizeAccount = ({ userId, accountId }) => userId === "owner" && accountId === "account") {
  const folder = mkdtempSync(join(tmpdir(), "harness-teams-"));
  const path = join(folder, "workers.db");
  let store;
  const open = () => {
    store = new WorkerStore(path).open();
    const workers = new WorkerRuntime({
      store,
      executor,
      authorizeAccount,
      resolveGrants: () => [],
    });
    workers.recover();
    return { workers, teams: new TeamRuntime({ workers }) };
  };
  const runtime = open();
  const config = { name: "Agent", provider: "codex", accountId: "account", model: "model", instructions: "" };
  const agents = ["Atlas", "Nova"].map((name) => runtime.workers.create({ userId: "owner", requestId: `create-${name}`, config: { ...config, name } }));
  return {
    ...runtime,
    agents,
    reopen() { store.close(); return open(); },
    close() { store.close(); rmSync(folder, { recursive: true, force: true }); },
  };
}

test("team messages queue each member once and show their actual replies", async () => {
  const f = fixture();
  try {
    const input = { userId: "owner", requestId: "team", name: "Release", memberIds: f.agents.map((agent) => agent.id) };
    const team = f.teams.create(input);
    assert.deepEqual(f.teams.create(input), team);
    const submission = { userId: "owner", requestId: "message", teamId: team.id, content: "Review the release" };
    const accepted = f.teams.submit(submission);
    assert.deepEqual(f.teams.submit(submission), accepted);
    for (const agent of f.agents) {
      assert.equal(f.workers.view({ userId: "owner", workerId: agent.id }).runs.length, 1);
      await f.workers.runNext({ userId: "owner", workerId: agent.id });
    }
    const view = f.teams.view({ userId: "owner", teamId: team.id });
    assert.equal(view.turns[0].state, "succeeded");
    assert.equal(view.messages.length, 3);
    assert.equal(view.messages[0].role, "user");
    assert.deepEqual(new Set(view.messages.slice(1).map((message) => message.workerId)), new Set(input.memberIds));
    assert.ok(view.messages.slice(1).every((message) => message.content === "Reply to Review the release"));
    assert.deepEqual(validateJsonSchema(view, teamDiscovery.view.resultSchema), []);
    const reopened = f.reopen();
    assert.equal(reopened.teams.view({ userId: "owner", teamId: team.id }).messages.length, 3);
  } finally { f.close(); }
});

test("teams reject foreign members, foreign reads, duplicate members, and request collisions", () => {
  const f = fixture();
  try {
    const input = { userId: "owner", requestId: "team", name: "Release", memberIds: f.agents.map((agent) => agent.id) };
    const team = f.teams.create(input);
    assert.throws(() => f.teams.create({ ...input, name: "Changed" }), { code: "conflict" });
    assert.throws(() => f.teams.create({ ...input, userId: "other", requestId: "foreign" }), { code: "not_found" });
    assert.throws(() => f.teams.view({ userId: "other", teamId: team.id }), { code: "not_found" });
    assert.throws(() => f.teams.create({ ...input, requestId: "duplicate", memberIds: [f.agents[0].id, f.agents[0].id] }), { code: "invalid_params" });
    assert.deepEqual(f.teams.list({ userId: "other" }), []);
  } finally { f.close(); }
});

test("a partial dispatch resumes after restart without duplicating the first member run", async () => {
  const f = fixture();
  try {
    const team = f.teams.create({ userId: "owner", requestId: "team", name: "Release", memberIds: f.agents.map((agent) => agent.id) });
    const submit = f.workers.submit.bind(f.workers);
    f.workers.submit = (input) => {
      if (input.workerId === f.agents[1].id) throw new Error("Interrupted dispatch");
      return submit(input);
    };
    f.teams.submit({ userId: "owner", requestId: "message", teamId: team.id, content: "Review" });
    assert.equal(f.teams.view({ userId: "owner", teamId: team.id }).turns[0].state, "blocked");
    const reopened = f.reopen();
    reopened.teams.recover();
    for (const agent of f.agents) {
      const identity = { userId: "owner", workerId: agent.id };
      assert.equal(reopened.workers.view(identity).runs.length, 1);
      await reopened.workers.runNext(identity);
    }
    assert.equal(reopened.teams.view({ userId: "owner", teamId: team.id }).turns[0].state, "succeeded");
  } finally { f.close(); }
});

test("pausing a team holds new messages and cancelling a held turn never creates member runs", () => {
  const f = fixture();
  try {
    const team = f.teams.create({ userId: "owner", requestId: "team", name: "Release", memberIds: f.agents.map((agent) => agent.id) });
    f.teams.pause({ userId: "owner", teamId: team.id, paused: true });
    const turn = f.teams.submit({ userId: "owner", requestId: "message", teamId: team.id, content: "Hold this" });
    assert.equal(f.teams.view({ userId: "owner", teamId: team.id }).runs.length, 0);
    f.teams.cancel({ userId: "owner", teamId: team.id, turnId: turn.turnId });
    f.teams.pause({ userId: "owner", teamId: team.id, paused: false });
    assert.equal(f.teams.view({ userId: "owner", teamId: team.id }).turns[0].state, "cancelled");
    for (const agent of f.agents) assert.equal(f.workers.view({ userId: "owner", workerId: agent.id }).runs.length, 0);
  } finally { f.close(); }
});

test("membership edits affect future messages and preserve earlier member replies", async () => {
  const f = fixture();
  try {
    const team = f.teams.create({ userId: "owner", requestId: "team", name: "Release", memberIds: f.agents.map((agent) => agent.id) });
    f.teams.submit({ userId: "owner", requestId: "first", teamId: team.id, content: "First" });
    f.teams.configure({ userId: "owner", requestId: "edit", teamId: team.id, name: "Smaller team", memberIds: [f.agents[0].id] });
    for (const agent of f.agents) await f.workers.runNext({ userId: "owner", workerId: agent.id });
    f.teams.submit({ userId: "owner", requestId: "second", teamId: team.id, content: "Second" });
    await f.workers.runNext({ userId: "owner", workerId: f.agents[0].id });
    const view = f.teams.view({ userId: "owner", teamId: team.id });
    assert.equal(view.team.name, "Smaller team");
    assert.equal(view.members.length, 1);
    assert.equal(view.messages.length, 5);
    assert.equal(view.turns.filter((turn) => turn.state === "succeeded").length, 2);
    assert.equal(f.workers.view({ userId: "owner", workerId: f.agents[1].id }).runs.length, 1);
  } finally { f.close(); }
});

test("archiving stops pending team work while retaining completed history", async () => {
  const f = fixture();
  try {
    const team = f.teams.create({ userId: "owner", requestId: "team", name: "Release", memberIds: f.agents.map((agent) => agent.id) });
    f.teams.submit({ userId: "owner", requestId: "done", teamId: team.id, content: "Completed" });
    for (const agent of f.agents) await f.workers.runNext({ userId: "owner", workerId: agent.id });
    f.teams.submit({ userId: "owner", requestId: "pending", teamId: team.id, content: "Pending" });
    const archived = f.teams.archive({ userId: "owner", teamId: team.id });
    assert.deepEqual(f.teams.archive({ userId: "owner", teamId: team.id }), archived);
    assert.deepEqual(f.teams.list({ userId: "owner" }), []);
    const view = f.teams.view({ userId: "owner", teamId: team.id });
    assert.equal(view.messages.length, 4);
    assert.deepEqual(view.turns.map((turn) => turn.state), ["succeeded", "cancelled"]);
    for (const agent of f.agents) assert.equal(f.workers.view({ userId: "owner", workerId: agent.id }).runs[1].state, "cancelled");
    assert.throws(() => f.teams.submit({ userId: "owner", requestId: "later", teamId: team.id, content: "Later" }), { code: "conflict" });
  } finally { f.close(); }
});

test("uncertain member delivery requires review and does not repeat successful replies", async () => {
  let hold = true;
  const f = fixture(async ({ message, signal }) => {
    if (hold) await new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return { content: `Reply to ${message.content}` };
  });
  try {
    const team = f.teams.create({ userId: "owner", requestId: "team", name: "Release", memberIds: f.agents.map((agent) => agent.id) });
    const turn = f.teams.submit({ userId: "owner", requestId: "message", teamId: team.id, content: "Review" });
    const identity = { userId: "owner", workerId: f.agents[0].id };
    const running = f.workers.runNext(identity);
    const runId = f.workers.view(identity).runs[0].id;
    f.workers.interrupt({ ...identity, runId });
    await running;
    hold = false;
    await f.workers.runNext({ userId: "owner", workerId: f.agents[1].id });
    assert.throws(() => f.teams.retry({ userId: "owner", requestId: "retry", teamId: team.id, turnId: turn.turnId }), { code: "conflict" });
    const view = f.teams.view({ userId: "owner", teamId: team.id });
    assert.equal(view.turns.length, 1);
    assert.equal(view.messages.length, 2);
    assert.equal(view.turns[0].state, "failed");
    assert.equal(f.workers.view(identity).runs.length, 1);
    assert.equal(f.workers.view(identity).attempts.length, 1);
  } finally { f.close(); }
});

test("a member failure before delivery can retry without creating another team message", async () => {
  let authorized = true;
  const f = fixture(undefined, ({ userId }) => authorized && userId === "owner");
  try {
    const team = f.teams.create({ userId: "owner", requestId: "team", name: "Release", memberIds: f.agents.map((agent) => agent.id) });
    const turn = f.teams.submit({ userId: "owner", requestId: "message", teamId: team.id, content: "Review" });
    const identity = { userId: "owner", workerId: f.agents[0].id };
    authorized = false;
    assert.equal((await f.workers.runNext(identity)).state, "failed");
    authorized = true;
    await f.workers.runNext({ userId: "owner", workerId: f.agents[1].id });
    f.teams.retry({ userId: "owner", requestId: "retry", teamId: team.id, turnId: turn.turnId });
    f.teams.retry({ userId: "owner", requestId: "retry", teamId: team.id, turnId: turn.turnId });
    await f.workers.runNext(identity);
    const view = f.teams.view({ userId: "owner", teamId: team.id });
    assert.equal(view.messages.length, 3);
    assert.equal(view.turns[0].state, "succeeded");
    assert.equal(f.workers.view(identity).runs.length, 1);
  } finally { f.close(); }
});
