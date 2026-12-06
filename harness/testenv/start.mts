// Local test environment: the stateful portal (portal.py) with the team's real connector in
// front of it. The harness then exercises the same MCP server the demo uses, against a legacy
// system it is allowed to write to and whose state it can read back.
//
//   npm run testenv        start both, write .env.testenv, Ctrl+C to stop
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HARNESS = path.join(HERE, "..");
const CONNECTOR = path.join(HARNESS, "..", "connector");
// Not configurable: connector/catalog/portal_php/mapping.json was recorded against this origin
// and the connector replays its absolute URLs.
const PORTAL_URL = "http://127.0.0.1:8770";
const CONNECTOR_URL = "http://127.0.0.1:8787";
const ENV_FILE = path.join(HARNESS, ".env.testenv");

// `started` lists the services this call launched; it is empty when a running environment was reused.
export type TestEnv = { mcpUrl: string; mcpToken: string; portalUrl: string; started: string[]; stop: () => Promise<void> };

type Service = { name: string; child: ChildProcess; running: () => boolean; output: () => string };

function launch(name: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Service {
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  // Only the tail is kept: it is shown when the service dies, which is when someone needs it.
  let tail = "";
  let spawnFailed = false;
  const keep = (d: Buffer) => (tail = (tail + d.toString()).slice(-2000));
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);
  // A missing binary (no python3 on PATH) emits "error" and never "exit".
  child.on("error", (err) => {
    spawnFailed = true;
    tail += `\ncould not run ${cmd}: ${err.message}`;
  });
  return { name, child, running: () => !spawnFailed && child.exitCode === null && child.signalCode === null, output: () => tail.trim() };
}

async function get(url: string): Promise<Response | undefined> {
  try {
    return await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(1_000) });
  } catch {
    return undefined;
  }
}

// The toy portal from connector/demo answers on the same port but has no /admin endpoints, so
// this is what tells our stateful portal apart from it.
const portalIsOurs = async () => (await get(`${PORTAL_URL}/admin/pedidos.json`))?.status === 200;
const connectorIsUp = async () => (await get(`${CONNECTOR_URL}/health`))?.status === 200;

async function waitUntil(ready: () => Promise<boolean>, svc: Service, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!(await ready())) {
    const dead = !svc.running();
    if (dead || Date.now() > deadline) {
      throw new Error(`testenv: ${svc.name} ${dead ? "exited" : `was not ready after ${ms} ms`}${svc.output() ? `\n${svc.output()}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function startTestEnv(opts: { log?: (msg: string) => void } = {}): Promise<TestEnv> {
  const log = opts.log ?? console.log;
  const services: Service[] = [];
  let dataDir: string | undefined;
  let stopped = false;
  let ready = false;

  const killAll = () => {
    stopped = true;
    for (const s of services) s.child.kill();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  };
  // Ctrl+C reaches the children through the terminal, but a plain `kill` or a crash of this
  // process does not; without these the portal and the connector would keep the ports busy.
  const onSignal = (sig: NodeJS.Signals) => {
    killAll();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("exit", killAll);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const stop = async () => {
    process.off("exit", killAll);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    const exits = services.filter((s) => s.running()).map((s) => new Promise((r) => s.child.once("exit", r)));
    killAll();
    await Promise.all(exits);
  };

  const watch = (svc: Service) => {
    services.push(svc);
    svc.child.once("exit", (code) => {
      // During startup waitUntil already reports the death, with the same output.
      if (stopped || !ready) return;
      console.error(`testenv: ${svc.name} exited unexpectedly (code ${code})${svc.output() ? `\n${svc.output()}` : ""}`);
      process.exitCode = 1;
      void stop();
    });
  };

  try {
    // An environment left running by `npm run testenv` in another terminal is reused, so the
    // runner works either way instead of failing on a busy port.
    if (await portalIsOurs()) {
      log(`testenv: reusing the portal already running on ${PORTAL_URL}`);
    } else {
      if (await get(PORTAL_URL)) throw new Error(`testenv: ${PORTAL_URL} is taken by something that is not the test portal (is the connector's "npm run demo" running?). Stop it first.`);
      const portal = launch("portal", "python3", [path.join(HERE, "portal.py")], HERE, process.env);
      watch(portal);
      await waitUntil(portalIsOurs, portal);
    }

    if (await connectorIsUp()) {
      log(`testenv: reusing the connector already running on ${CONNECTOR_URL}`);
    } else {
      if (!existsSync(path.join(CONNECTOR, "node_modules"))) {
        log("testenv: installing the connector dependencies (npm ci in ../connector)…");
        const ci = spawnSync("npm", ["ci"], { cwd: CONNECTOR, stdio: ["ignore", "ignore", "inherit"] });
        if (ci.status !== 0) throw new Error("testenv: npm ci failed in ../connector");
      }
      dataDir = await mkdtemp(path.join(os.tmpdir(), "dadi-testenv-"));
      // The connector has no use for the ElevenLabs key, so it is not handed down to it.
      const { ELEVENLABS_API_KEY: _key, ...env } = process.env;
      // `node --import tsx` instead of `npx tsx`: one process, so killing it leaves no orphan.
      const connector = launch("connector", process.execPath, ["--import", "tsx", "src/server.ts"], CONNECTOR, {
        ...env,
        PORT: new URL(CONNECTOR_URL).port,
        PUBLIC_URL: CONNECTOR_URL,
        DADI_CATALOG: path.join(CONNECTOR, "catalog"),
        // A throwaway data dir keeps test users and tokens out of the connector's real ./data.
        DADI_DATA_DIR: dataDir,
        DADI_SITE_CREDS: JSON.stringify({ [new URL(PORTAL_URL).host]: { user: "demo", pass: "demo" } }),
      });
      watch(connector);
      await waitUntil(connectorIsUp, connector);
    }

    const res = await fetch(`${CONNECTOR_URL}/api/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "harness@example.test" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`testenv: could not mint a connector token (HTTP ${res.status})`);
    const { token, mcp_url } = (await res.json()) as { token: string; mcp_url: string };

    await writeFile(
      ENV_FILE,
      `# Written by testenv/start.mts. The token only works on the local test connector.\nMCP_URL=${mcp_url}\nMCP_TOKEN=${token}\nPORTAL_URL=${PORTAL_URL}\n`,
      { mode: 0o600 },
    );
    ready = true;
    return { mcpUrl: mcp_url, mcpToken: token, portalUrl: PORTAL_URL, started: services.map((s) => s.name), stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = await startTestEnv();
  console.log(
    [
      env.started.length ? "Test environment up. Ctrl+C to stop." : "Test environment already running in another process; nothing started here.",
      `  portal     ${env.portalUrl}   (login demo/demo, state at /admin/pedidos.json and /admin/clientes.json)`,
      `  connector  ${env.mcpUrl}`,
      `  env file   ${path.relative(process.cwd(), ENV_FILE)}   (MCP_URL, MCP_TOKEN, PORTAL_URL)`,
    ].join("\n"),
  );
}
