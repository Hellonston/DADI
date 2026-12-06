import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserEngine } from "../src/browser/engine.mjs";
import { OwnerBrowser, ownerBrowserDiscovery } from "../src/browser/owner.mjs";
import { createRunBroker } from "../src/workers/api.mjs";
import { BROWSER_OBSERVATION_SCHEMA } from "../../protocol/src/browser-observation.mjs";
import { validateJsonSchema } from "../../protocol/src/schema.mjs";
import { waitFor } from "./helpers.mjs";

test("watch follows an agent across runs without taking its input lease", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "browser-watch-"));
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    const step = new URL(request.url, "http://localhost").pathname === "/next" ? "Next step" : "First step";
    response.end(`<title>${step}</title><h1>${step}</h1><form action="/next"><input><button>Continue</button></form>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const broker = createRunBroker({});
  const brokerServer = createServer((request, response) => broker.handle(request, new URL(request.url, "http://localhost"), response));
  await new Promise(resolve => brokerServer.listen(0, "127.0.0.1", resolve));
  const call = async (token, operation, input = {}) => {
    const response = await fetch(`http://127.0.0.1:${brokerServer.address().port}/api/worker-broker`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ operation, input }),
    });
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(body.error.message), { code: body.error.code });
    return body.result;
  };
  let owner;
  const browser = new BrowserEngine({ root, authorize: identity => broker.authorize(identity) || owner?.authorize(identity) });
  broker.setBrowser(browser);
  owner = new OwnerBrowser({ browser, runtime: () => ({ view: ({ userId, workerId }) => {
    assert.equal(userId, "user");
    assert.equal(workerId, "agent");
  } }) });
  t.after(async () => { await owner.close(); await browser.close(); await Promise.all([server, brokerServer].map(server => new Promise(resolve => server.close(resolve)))); await rm(root, { recursive: true, force: true }); });
  const identity = { userId: "user", workerId: "agent" };
  const observe = () => owner.request("watch", identity);
  assert.equal((await observe()).state, "idle");
  assert.equal(browser.sessions.size, 0, "An idle viewer must not reserve the profile");
  let granted = true;
  const register = (token, runId) => broker.register(token, {
    worker: { userId: identity.userId, id: identity.workerId, integrations: [] },
    run: { id: runId }, signal: new AbortController().signal,
    checkGrant: name => name === "broker" || (name === "browser" && granted),
  });
  register("first", "run-one");
  const first = await call("first", "browser.open");
  const execute = (token, lease, command) => call(token, "browser.execute", { lease, command });
  await execute("first", first, { type: "navigate", url });
  const frame = await observe();
  assert.deepEqual(validateJsonSchema(frame, BROWSER_OBSERVATION_SCHEMA), []);
  assert.equal(frame.title, "First step");
  assert.equal(frame.owner, "agent");
  assert.equal(frame.runId, "run-one");
  assert.equal(frame.activity.type, "navigate");
  assert.equal(frame.activity.status, "completed");
  assert.equal(Buffer.from(frame.data, "base64").subarray(0, 2).toString("hex"), "ffd8");
  await execute("first", first, { type: "type", selector: "input", text: "while watched" });
  await execute("first", first, { type: "click", selector: "button" });
  const next = await waitFor(async () => {
    const frame = await observe();
    return frame.title === "Next step" ? frame : null;
  });
  assert.equal(next.title, "Next step");
  assert.notEqual(next.data, frame.data);
  assert.deepEqual(await browser.resume({ ...identity, runId: "run-one" }, first.sessionId), first);
  await owner.request("open", identity);
  assert.equal((await observe()).owner, "human");
  await assert.rejects(execute("first", first, { type: "navigate", url }), /lease/);
  await owner.request("close", identity);
  assert.equal((await observe()).owner, "agent");
  const resumed = await call("first", "browser.resume", { sessionId: first.sessionId });
  await execute("first", resumed, { type: "navigate", url });
  const finalVisible = await observe();
  await broker.revoke("first");
  const completed = await observe();
  assert.equal(completed.state, "idle");
  assert.equal(completed.title, finalVisible.title);
  assert.equal(completed.data, finalVisible.data);
  assert.equal(completed.sessionId, null);
  register("second", "run-two");
  const second = await call("second", "browser.open");
  await execute("second", second, { type: "navigate", url: `${url}/next` });
  assert.equal((await observe()).runId, "run-two");
  granted = false;
  await assert.rejects(execute("second", second, { type: "inspect" }), /[Aa]uthor|[Ff]orbidden|[Dd]enied/);
  assert.equal((await observe()).title, "Next step", "Owner read access uses worker ownership");
  await assert.rejects(owner.request("watch", { userId: "foreign", workerId: "agent" }));
  granted = true;
  const blocked = execute("second", second, { type: "download", selector: "button" });
  const rejected = assert.rejects(blocked, /closed|cancel/i);
  await waitFor(() => browser.sessions.get(second.sessionId).activity?.type === "download");
  const stoppedAt = Date.now();
  await broker.revoke("second");
  await rejected;
  assert.ok(Date.now() - stoppedAt < 2000, "Watching must not delay cancellation for a fresh screenshot");
  assert.ok(ownerBrowserDiscovery.watch.resultSchema);
});

test("failed owner opening cleans its view and remains retryable after browser setup", async () => {
  let ready = false;
  const browser = {
    activeSession: () => null,
    open: async () => { if (!ready) throw Error("Missing executable"); return { sessionId: "session", generation: 1 }; },
    take: async () => ({ sessionId: "session", generation: 2 }),
  };
  const owner = new OwnerBrowser({ browser, runtime: () => ({ view() {} }) });
  const identity = { userId: "user", workerId: "worker" };
  await assert.rejects(owner.request("open", identity), { code: "unavailable", retryableIdempotency: true });
  assert.equal(owner.views.size, 0);
  ready = true;
  assert.ok((await owner.request("open", identity)).lease);
});
