import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm, access, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexLogin } from "../src/providers/codex-login.mjs";
import { WORKSPACE_ACTIONS } from "../../protocol/src/workspace.mjs";
import { validateParams } from "../../protocol/src/envelope.mjs";
import { validateJsonSchema } from "../../protocol/src/schema.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "codex-login-"));
  const directory = join(home, "provider-accounts/codex/phone");
  const accounts = [];
  const children = [];
  let callbackRequests = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/success") {
      res.writeHead(200).end("Done");
      setImmediate(() => children.at(-1).emit("close", 0));
      return;
    }
    callbackRequests++;
    const child = children.at(-1);
    await writeFile(join(child.options.env.CODEX_HOME, "signed-in"), "fixture");
    res.writeHead(302, { location: "/success" }).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const auth = new URL("https://auth.openai.com/oauth/authorize");
  auth.searchParams.set("redirect_uri", `http://127.0.0.1:${port}/auth/callback`);
  auth.searchParams.set("state", "fixture-state-matches-only-this-session");
  const login = new CodexLogin({
    home, binary: process.execPath, accountDirectory: directory, callbackPorts: [port],
    owner: async (action, input) => {
      if (action === "assignments") return { accounts };
      assert.equal(action, "assign");
      assert.equal(input.accountId, "phone");
      accounts.push({ provider: "codex", accountId: "phone" });
    },
    run: async (_binary, _args, options) => {
      await access(join(options.env.CODEX_HOME, "signed-in"));
      return { stdout: "Logged in using ChatGPT", stderr: "" };
    },
    spawnProcess: (_binary, args, options) => {
      assert.deepEqual(args, ["-c", 'cli_auth_credentials_store="file"', "login"]);
      assert.equal(options.env.OPENAI_API_KEY, undefined);
      const child = new EventEmitter();
      child.options = options;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => { setImmediate(() => child.emit("close", 1)); return true; };
      children.push(child);
      return child;
    },
  });
  t.after(async () => { await login.close(); await new Promise(resolve => server.close(resolve)); await rm(home, { recursive: true, force: true }); });
  const start = async () => {
    await login.request("connect", {});
    children.at(-1).stdout.write(`Open ${auth.href}\n`);
    return (await login.status()).session;
  };
  const callback = state => `http://127.0.0.1:${port}/auth/callback?code=one-time-fixture-code&state=${state ?? auth.searchParams.get("state")}`;
  return { home, directory, login, start, callback, auth, children, accounts, callbackRequests: () => callbackRequests };
}

test("Codex setup reuses one pending session, verifies the CLI, and binds only the private phone account", async t => {
  const f = await fixture(t);
  const session = await f.start();
  assert.equal(session.state, "waiting");
  assert.equal((await f.login.request("connect", {})).session.id, session.id);
  assert.equal(f.children.length, 1);
  assert.notEqual(f.children[0].options.env.CODEX_HOME, f.directory);
  await f.login.request("complete", { sessionId: session.id, callbackUrl: f.callback() });
  for (let i = 0; i < 40 && !(await f.login.status()).connected; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const status = await f.login.status();
  assert.equal(status.connected, true);
  assert.equal(status.session.state, "connected");
  assert.equal(status.session.authUrl, undefined);
  assert.equal(f.callbackRequests(), 1);
  assert.equal(JSON.stringify(status).includes("one-time-fixture-code"), false);
  assert.deepEqual(validateJsonSchema(status, WORKSPACE_ACTIONS["providers.status"].resultSchema), []);
});

test("callbacks reject wrong state, foreign hosts, duplicate fields, old sessions, and arbitrary routes", async t => {
  const f = await fixture(t);
  const session = await f.start();
  for (const callbackUrl of [f.callback("wrong"), f.callback().replace("127.0.0.1", "evil.example"), f.callback()+"&state=duplicate", f.callback().replace("/auth/callback", "/api/owner/assign"), f.callback()+"#fragment"]) {
    await assert.rejects(f.login.request("complete", { sessionId: session.id, callbackUrl }), { code: "invalid_params" });
  }
  await assert.rejects(f.login.request("complete", { sessionId: "old-session", callbackUrl: f.callback() }), { code: "invalid_params" });
  assert.equal(f.callbackRequests(), 0);
  assert.equal((await f.login.status()).connected, false);
});

test("cancellation stops only the pending login and removes staging without altering account bindings", async t => {
  const f = await fixture(t);
  const session = await f.start();
  const staging = f.children[0].options.env.CODEX_HOME;
  await f.login.request("cancel", { sessionId: session.id });
  assert.equal((await f.login.status()).session.state, "cancelled");
  await assert.rejects(access(staging));
  assert.deepEqual(f.accounts, []);
  await assert.rejects(f.login.request("complete", { sessionId: session.id, callbackUrl: f.callback() }));
});

test("expiry rejects callbacks and returns a clean retry session", async t => {
  const f = await fixture(t);
  const session = await f.start();
  f.login.now = () => session.expiresAt + 1;
  await assert.rejects(f.login.request("complete", { sessionId: session.id, callbackUrl: f.callback() }), { code: "invalid_params" });
  assert.equal((await f.login.status()).session.state, "expired");
  const next = await f.start();
  assert.notEqual(next.id, session.id);
});

test("split CLI output does not accept a partial authorization link", async t => {
  const f = await fixture(t);
  await f.login.request("connect", {});
  const child = f.children[0];
  child.stdout.write(f.auth.href.slice(0, 60));
  assert.equal((await f.login.status()).session.state, "starting");
  child.stdout.write(f.auth.href.slice(60)+"\n");
  assert.equal((await f.login.status()).session.state, "waiting");
});

test("failed account registration restores the prior folder without publishing the new credentials", async t => {
  const f = await fixture(t);
  await mkdir(f.directory, { recursive: true });
  await writeFile(join(f.directory, "prior-account"), "preserve-this");
  const originalOwner = f.login.owner;
  f.login.owner = async (action, input) => {
    if (action === "assign") throw Error("Registry write failed");
    return originalOwner(action, input);
  };
  const session = await f.start();
  await f.login.request("complete", { sessionId: session.id, callbackUrl: f.callback() });
  for (let i = 0; i < 40 && (await f.login.status()).session.state !== "failed"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const status = await f.login.status();
  assert.equal(status.session.state, "failed");
  assert.equal(status.connected, false);
  assert.equal(await readFile(join(f.directory, "prior-account"), "utf8"), "preserve-this");
  await assert.rejects(access(join(f.directory, "signed-in")));
  assert.deepEqual(f.accounts, []);
});

test("workspace contract keeps provider setup typed and mutations off read routes", () => {
  assert.throws(() => validateParams("workspace.read", { action: "providers.connect", input: {} }));
  assert.throws(() => validateParams("workspace.mutate", { action: "providers.connect", input: { binary: "/tmp/injected" } }));
  assert.throws(() => validateParams("workspace.mutate", { action: "providers.complete", input: { sessionId: "session", callbackUrl: "url", hostId: "foreign" } }));
});
