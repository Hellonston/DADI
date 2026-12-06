#!/usr/bin/env node
import QRCode from "qrcode";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHost } from "../src/daemon.mjs";
import { DEFAULT_RELAY_URL } from "../src/relay-client.mjs";
import { ownerRequest } from "../src/workers/owner-cli.mjs";
import { WORKSPACE_ACTIONS } from "../../protocol/src/workspace.mjs";
import { TEAM_OWNER_ACTIONS } from "../../protocol/src/teams.mjs";
import { createServiceManager } from "../src/service.mjs";

const LOCAL_API = process.env.HARNESS_HOST_URL ?? "http://127.0.0.1:4545";
const OWNER_COMMANDS = {
  workspace: { namespace: "workspace", actions: ["discovery", ...Object.keys(WORKSPACE_ACTIONS)] },
  worker: { namespace: "workers", actions: ["discovery", "create", "configure", "remove", "list", "view", "submit", "retry", "pause", "cancel"] },
  team: { namespace: "teams", actions: ["discovery", ...Object.keys(TEAM_OWNER_ACTIONS)] },
  capability: { namespace: "capabilities", actions: ["discovery", "createSkill", "importSkill", "importProjectSkill", "skillCreationTask", "assignSkill", "createIntegration", "list", "listIntegrations"] },
  "owner-browser": { namespace: "worker-browser", actions: ["discovery", "watch", "open", "frame", "command", "close"] },
};

function usage() {
  process.stdout.write(`Usage: harness-host <command> [options]

Commands:
  start [--relay <url>]       Run the host daemon
  pair                       Create and print a one-time pairing code
  devices                    List paired devices
  revoke <id>                Revoke a paired device
  scope <id> <all|ids>       Set a device's project scope
  status                     Show host status
  broker <operation> [json]  Call a run-scoped broker operation
  integration <action>      Connection list/connect/check/disconnect; mutations need requestId in JSON on stdin
  capability <action> [json] Call an owner catalog action
  worker <action> [json]     Call an owner worker action
  team <action> [json]       Manage live teams and their member conversations
  owner-browser <action> [json]  Control the owner's browser view
  workspace <action> [json] Personal workspace; mutations need {input,requestId}
  owner <action>             Owner setup; read JSON input from stdin
  service <action>           Permanent host plan/install/status/stop/uninstall; JSON on stdin
  client <action>            Saved hosts, presentation.discovery/get/update and upload queue; JSON on stdin

Set HARNESS_EXPECTED_HOST_ID=local to keep owner commands on this host.
`);
}

async function localRequest(path, options = {}) {
  const expectedHost = process.env.HARNESS_EXPECTED_HOST_ID;
  if (expectedHost !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(expectedHost)) throw new Error("Invalid expected host identity");
  const response = await fetch(new URL(path, LOCAL_API), {
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
      ...(expectedHost ? { "x-harness-host-id": expectedHost } : {}),
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(
      result?.error?.message ?? `host local API returned ${response.status}`,
    );
  return result;
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  if (!args[index + 1]) throw new Error(`${name} needs a value`);
  return args[index + 1];
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (
    !command ||
    command === "--help" ||
    command === "-h" ||
    command === "help"
  ) {
    usage();
    return;
  }
  if (command === "start") {
    const relayUrl =
      optionValue(args, "--relay") ??
      process.env.HARNESS_RELAY_URL ??
      DEFAULT_RELAY_URL;
    const ownerMode = optionValue(args, "--owner-mode") ?? process.env.HARNESS_OWNER_MODE;
    const daemon = await createHost({ relayUrl, ownerMode });
    process.stdout.write(
      `${JSON.stringify({ event: "host.started", ...daemon.context.status(), workerDescriptor: daemon.workerDescriptor })}\n`,
    );
    const shutdown = () => {
      void daemon.close().catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    await daemon.closed;
    return;
  }
  if (command === "service") {
    const action = args[0];
    if (!["plan", "install", "status", "stop", "uninstall"].includes(action) || args.length !== 1) throw new Error("A service action is required");
    let raw = "";
    for await (const chunk of process.stdin) { raw += chunk; if (Buffer.byteLength(raw) > 65536) throw new Error("Service input too large"); }
    const input = raw.trim() ? JSON.parse(raw) : {};
    const manager = createServiceManager();
    process.stdout.write(`${JSON.stringify(await manager[action](input))}\n`);
    return;
  }
  if (command === "client") {
    const action = args[0];
    if (!["status", "add", "select", "forget", "projects", "command", "uploads.list", "uploads.stage", "uploads.cancel", "uploads.retry", "presentation.discovery", "presentation.get", "presentation.update"].includes(action) || args.length !== 1) throw new Error("A client action is required");
    let raw = "";
    for await (const chunk of process.stdin) { raw += chunk; if (Buffer.byteLength(raw) > 131072) throw new Error("Client input too large"); }
    const token = (await readFile(join(process.env.HARNESS_HOME ?? join(homedir(), ".harness"), "control-token"), "utf8")).trim();
    const value = await localRequest(`/api/client/${action}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: raw.trim() || "{}" });
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return;
  }
  if (command === "integration") {
    const action = args[0];
    if (!["list", "connect", "check", "disconnect"].includes(action) || args.length !== 1) throw new Error("Integration action required; supply JSON on stdin");
    let raw = "";
    for await (const chunk of process.stdin) { raw += chunk; if (Buffer.byteLength(raw) > 131072) throw new Error("Integration input too large"); }
    const token = (await readFile(join(process.env.HARNESS_HOME ?? join(homedir(), ".harness"), "control-token"), "utf8")).trim();
    const response = await localRequest(`/api/integrations/${action}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: raw.trim() || "{}" });
    process.stdout.write(`${JSON.stringify(response.result)}\n`);
    return;
  }
  if (command === "owner") {
    if (
      ![
        "discovery",
        "assignments",
        "assign",
        "storeSecret",
        "background.install",
      ].includes(args[0]) ||
      args.length !== 1
    )
      throw new Error("Owner action required; supply JSON on stdin");
    let raw = "";
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (Buffer.byteLength(raw) > 131072)
        throw new Error("Owner input too large");
    }
    let input;
    try {
      input = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      throw new Error("Owner input must be JSON");
    }
    const home = process.env.HARNESS_HOME ?? join(homedir(), ".harness");
    process.stdout.write(
      `${JSON.stringify(await ownerRequest(home, args[0], input))}\n`,
    );
    return;
  }
  if (Object.hasOwn(OWNER_COMMANDS, command)) {
    const ownerCommand = OWNER_COMMANDS[command];
    if (!ownerCommand.actions.includes(args[0]) || (args[0] !== "discovery" && !args[1]))
      throw new Error("Action and JSON input are required");
    let input;
    try {
      input = args[1] ? JSON.parse(args[1]) : {};
    } catch {
      throw new Error("Input must be JSON");
    }
    const token = (
      await readFile(
        join(
          process.env.HARNESS_HOME ?? join(homedir(), ".harness"),
          "control-token",
        ),
        "utf8",
      )
    ).trim();
    if (
      command === "capability" &&
      ["importProjectSkill", "skillCreationTask"].includes(args[0])
    ) {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.hasOwn(input, "userId")
      )
        throw new Error("Invalid skill input");
      input.userId = "local";
    }
    if (command === "owner-browser" || command === "team") {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.hasOwn(input, "userId")
      )
        throw new Error("User identity is assigned by Harness");
      if (command === "owner-browser") input.userId = "local";
    }
    const path = `/api/${ownerCommand.namespace}/${args[0]}`;
    const options =
      args[0] === "discovery"
        ? { headers: { authorization: `Bearer ${token}` } }
        : {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify(input),
          };
    let result = await localRequest(path, options);
    if (command === "owner-browser" && args[0] === "discovery") {
      result = Object.fromEntries(
        Object.entries(result).map(([key, entry]) => {
          const schema = structuredClone(entry.inputSchema);
          delete schema.properties.userId;
          schema.required = schema.required.filter(
            (field) => field !== "userId",
          );
          return [key, { ...entry, inputSchema: schema }];
        }),
      );
    }
    process.stdout.write(`${JSON.stringify(result.result ?? result)}\n`);
    return;
  }
  if (command === "broker") {
    const token = process.env.HARNESS_RUN_TOKEN;
    const endpoint = process.env.HARNESS_BROKER_URL;
    if (!token || !endpoint || !args[0])
      throw new Error("Run token, broker URL, and operation are required");
    let input;
    try {
      input = args[1] ? JSON.parse(args[1]) : {};
    } catch {
      throw new Error("Broker input must be JSON");
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ operation: args[0], input }),
    });
    const result = await response.json();
    if (!response.ok)
      throw new Error(
        result?.error?.message ?? `Broker returned ${response.status}`,
      );
    process.stdout.write(`${JSON.stringify(result.result)}\n`);
    return;
  }
  if (command === "pair") {
    const offer = await localRequest("/api/pairings", {
      method: "POST",
      body: JSON.stringify({ access: args.includes("--owner") ? "owner" : "member" }),
    });
    process.stdout.write(
      `${await QRCode.toString(offer.link, { type: "terminal", small: true })}\n`,
    );
    process.stdout.write(
      `${offer.link}\nExpires: ${new Date(offer.expiresAt).toISOString()}\n`,
    );
    return;
  }
  if (command === "devices") {
    process.stdout.write(
      `${JSON.stringify((await localRequest("/api/devices")).devices, null, 2)}\n`,
    );
    return;
  }
  if (command === "status") {
    process.stdout.write(
      `${JSON.stringify(await localRequest("/api/status"), null, 2)}\n`,
    );
    return;
  }
  if (command === "revoke") {
    const id = args[0];
    if (!id) throw new Error("revoke needs a device id");
    const result = await localRequest(
      `/api/devices/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
    process.stdout.write(`${JSON.stringify(result.device, null, 2)}\n`);
    return;
  }
  if (command === "scope") {
    const id = args[0];
    const selected = args[1];
    if (!id || !selected)
      throw new Error(
        "scope needs a device id and 'all' or a comma-separated project list",
      );
    const projects =
      selected === "all" ? "all" : selected.split(",").filter(Boolean);
    const result = await localRequest(
      `/api/devices/${encodeURIComponent(id)}/scope`,
      {
        method: "PUT",
        body: JSON.stringify({ projects }),
      },
    );
    process.stdout.write(`${JSON.stringify(result.device, null, 2)}\n`);
    return;
  }
  usage();
  throw new Error(`unknown command: ${command}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
