import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { access, mkdir, rename, rm } from "node:fs/promises";
import { constants, accessSync } from "node:fs";
import { dirname, join, delimiter, isAbsolute } from "node:path";

const execute = promisify(execFile);
const pending = session => ["starting", "waiting", "finishing"].includes(session?.state);
const invalid = message => Object.assign(new Error(message), { code: "invalid_params" });

export class CodexLogin {
  constructor({ home, binary, accountDirectory, owner, spawnProcess = spawn, run = execute, now = Date.now, callbackPorts = [1455, 1457] }) {
    this.home = home;
    this.binary = binary ?? (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).map(path => join(path, "codex")).find(path => {
      try { accessSync(path, constants.X_OK); return true; } catch { return false; }
    });
    this.directory = accountDirectory;
    this.owner = owner;
    this.spawn = spawnProcess;
    this.run = run;
    this.now = now;
    this.callbackPorts = callbackPorts;
    this.tail = Promise.resolve();
  }

  environment(directory) {
    return { HOME: process.env.HOME, PATH: process.env.PATH, LANG: "en_US.UTF-8", TERM: "dumb", NO_COLOR: "1", CODEX_HOME: directory, BROWSER: "/usr/bin/true" };
  }

  async probe(directory) {
    try {
      const { stdout, stderr } = await this.run(this.binary, ["-c", 'cli_auth_credentials_store="file"', "login", "status"], {
        env: this.environment(directory), timeout: 5000, maxBuffer: 8192,
      });
      const output = `${stdout}\n${stderr}`.toLowerCase();
      return output.includes("logged in using chatgpt") && !output.includes("not logged in");
    } catch { return false; }
  }

  async status() {
    let installed = true;
    try { await access(this.binary, constants.X_OK); }
    catch { installed = false; }
    const registered = (await this.owner("assignments", {})).accounts.some(account => account.provider === "codex" && account.accountId === "phone");
    const connected = installed && registered && await this.probe(this.directory);
    return {
      installed, connected, accountId: "phone",
      ...(this.session ? { session: this.publicSession() } : {}),
    };
  }

  publicSession() {
    const { id, state, expiresAt, authUrl, error } = this.session;
    return { id, state, expiresAt, ...(authUrl && pending(this.session) ? { authUrl } : {}), ...(error ? { error } : {}) };
  }

  serial(operation) {
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => {});
    return result;
  }

  async request(operation, input) {
    if (operation === "status") return this.status();
    return this.serial(async () => {
      if (operation === "connect") return this.start();
      const session = this.session;
      if (!session || session.id !== input.sessionId) throw invalid("This sign-in session is no longer available. Start again.");
      if (operation === "cancel") {
        if (pending(session)) await this.stop(session, "cancelled");
      } else if (operation === "complete") await this.complete(session, input.callbackUrl);
      else throw invalid("Unknown provider setup action.");
      return this.status();
    });
  }

  async start() {
    const status = await this.status();
    if (!status.installed) throw Object.assign(new Error("Codex is not installed on this host."), { code: "unavailable", retryableIdempotency: true });
    if (status.connected || pending(this.session)) return status;
    const id = randomUUID();
    const staging = join(dirname(this.directory), `.phone-login-${id}`);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    const session = { id, staging, state: "starting", expiresAt: this.now() + 600000, output: "" };
    this.session = session;
    const child = this.spawn(this.binary, ["-c", 'cli_auth_credentials_store="file"', "login"], {
      env: this.environment(staging), stdio: ["ignore", "pipe", "pipe"],
    });
    session.child = child;
    session.closed = new Promise(resolve => { session.resolveClosed = resolve; });
    const collect = chunk => {
      if (!pending(session)) return;
      session.output += chunk.toString().replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
      if (session.output.length > 32768) { void this.stop(session, "failed", "Codex returned unexpected sign-in output."); return; }
      const found = session.output.match(/https:\/\/auth\.openai\.com\/oauth\/authorize\?[^\s"'<>]+(?=\s)/);
      if (!found) return;
      try {
        const url = new URL(found[0]);
        const redirect = new URL(url.searchParams.get("redirect_uri"));
        if (url.origin !== "https://auth.openai.com" || redirect.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(redirect.hostname) || !this.callbackPorts.includes(Number(redirect.port)) || redirect.pathname !== "/auth/callback" || redirect.username || redirect.password || redirect.search || redirect.hash || !url.searchParams.get("state")) throw invalid("Unexpected sign-in address.");
        session.redirect = redirect;
        session.authUrl = url.href;
        session.expectedState = url.searchParams.get("state");
        session.state = "waiting";
        session.output = "";
      } catch { void this.stop(session, "failed", "Codex returned an unsupported sign-in address."); }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", () => { session.resolveClosed(); void this.serial(() => this.stop(session, "failed", "Codex could not start sign-in.")); });
    child.on("close", code => {
      session.resolveClosed();
      void this.serial(() => this.finish(session, code));
    });
    session.timer = setTimeout(() => { void this.serial(() => this.stop(session, "expired", "Sign-in expired. Start again.")); }, 600000);
    session.timer.unref?.();
    return this.status();
  }

  async complete(session, callbackUrl) {
    if (session.state === "connected") return;
    if (pending(session) && this.now() >= session.expiresAt) await this.stop(session, "expired", "Sign-in expired. Start again.");
    if (!pending(session) || this.now() >= session.expiresAt || !session.expectedState) throw invalid("Sign-in expired or is not ready. Start again.");
    let url;
    try { url = new URL(callbackUrl); } catch { throw invalid("Paste the complete callback address from Safari."); }
    if (url.origin !== session.redirect.origin || url.pathname !== "/auth/callback" || url.username || url.password || url.hash || url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length !== 1 || url.searchParams.get("state") !== session.expectedState || !url.searchParams.get("code")) {
      throw invalid("This callback does not match the current sign-in. Copy the full Safari address after approval.");
    }
    session.state = "finishing";
    try {
      const localOrigin = `http://127.0.0.1:${session.redirect.port}`;
      const response = await fetch(`${localOrigin}/auth/callback${url.search}`, { redirect: "manual", signal: AbortSignal.timeout(15000) });
      await response.body?.cancel();
      if (response.status !== 200 && response.status !== 302 && response.status !== 303) throw Error("Callback rejected");
      if (response.status === 302 || response.status === 303) {
        const destination = new URL(response.headers.get("location"), session.redirect.origin);
        if (destination.origin !== session.redirect.origin || destination.pathname !== "/success" || destination.username || destination.password) throw Error("Unexpected completion address");
        const success = await fetch(`${localOrigin}/success`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
        await success.body?.cancel();
        if (!success.ok) throw Error("Completion rejected");
      }
    } catch {
      if (pending(session)) session.state = "waiting";
      throw Object.assign(new Error("Codex did not confirm the callback. Refresh status before retrying."), { code: "unavailable", retryableIdempotency: true });
    }
  }

  async finish(session, code) {
    clearTimeout(session.timer);
    if (!pending(session)) return;
    session.output = "";
    if (code !== 0 || !await this.probe(session.staging)) {
      await this.stop(session, "failed", "Codex did not complete sign-in. Start again.");
      return;
    }
    const backup = `${this.directory}.previous-${session.id}`;
    let moved = false;
    let promoted = false;
    let wasRegistered = false;
    let bindingAttempted = false;
    try {
      wasRegistered = (await this.owner("assignments", {})).accounts.some(account => account.provider === "codex" && account.accountId === "phone");
      try { await rename(this.directory, backup); moved = true; } catch (error) { if (error.code !== "ENOENT") throw error; }
      await rename(session.staging, this.directory);
      promoted = true;
      bindingAttempted = true;
      await this.owner("assign", { kind: "account", provider: "codex", accountId: "phone", enabled: true });
      const verified = await this.status();
      if (!verified.connected) throw Error("Account readback failed");
      session.state = "connected";
      session.authUrl = undefined;
      session.expectedState = undefined;
    } catch {
      try {
        if (promoted) await rename(this.directory, session.staging);
        if (moved) await rename(backup, this.directory);
      } catch {
        await this.stop(session, "failed", "Account setup failed. The host needs account recovery before another sign-in.");
        return;
      }
      if (bindingAttempted && !wasRegistered) {
        try { await this.owner("assign", { kind: "account", provider: "codex", accountId: "phone", enabled: false }); }
        catch { /* Missing credentials keep an incomplete binding unavailable. */ }
      }
      await this.stop(session, "failed", "Sign-in completed but account setup failed. The previous account was preserved. Try connecting again.");
      return;
    }
    if (moved) await rm(backup, { recursive: true, force: true }).catch(() => {});
  }

  async stop(session, state, error) {
    if (!pending(session)) return;
    session.state = state;
    session.error = error;
    session.authUrl = undefined;
    session.expectedState = undefined;
    session.output = "";
    clearTimeout(session.timer);
    session.child?.kill();
    const killTimer = setTimeout(() => session.child?.kill("SIGKILL"), 1000);
    killTimer.unref?.();
    await session.closed;
    clearTimeout(killTimer);
    await rm(session.staging, { recursive: true, force: true });
  }

  async close() { await this.serial(async () => { if (pending(this.session)) await this.stop(this.session, "cancelled"); }); }
}
