#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { RelayAdapter, uploadAsset } from "../src/index.mjs";
import { claimPairing, loadCredential } from "../src/credentials.mjs";
import { DeviceClient } from "../src/device-client.mjs";

const DEFAULT_CREDENTIALS_DIR = join(homedir(), ".harness", "link");
const READ_COMMANDS = new Set([
  "asset.list",
  "asset.get",
  "asset.read",
  "generation.list",
  "generation.catalog",
  "timeline.get",
  "changes.summary",
  "changes.fileDiff",
  "automation.list",
  "appearance.get",
  "device-self",
  "missions",
]);

function integerArgument(value, name, minimum = 0) {
  const number = Number(value);
  const constraint = minimum === 0 ? "non-negative" : "positive";
  if (!Number.isSafeInteger(number) || number < minimum) throw new Error(`${name} must be a ${constraint} safe integer`);
  return number;
}

function commandRequest(command, positional) {
  const requireCount = (minimum, maximum = minimum) => {
    if (positional.length < minimum || positional.length > maximum) {
      const expected = minimum === maximum ? `${minimum}` : `${minimum} to ${maximum}`;
      throw new Error(`${command} expects ${expected} positional arguments`);
    }
  };
  if (command === "upload") {
    requireCount(2);
    return { upload: { projectId: positional[0], source: positional[1] } };
  }
  if (["generation.prepare", "generation.start"].includes(command)) {
    requireCount(1);
    let params;
    try { params = JSON.parse(positional[0]); } catch { throw new Error("Generation input must be a JSON object"); }
    if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("Generation input must be a JSON object");
    return { method: command, params };
  }
  if (!READ_COMMANDS.has(command)) throw new Error(`unknown command ${command}`);
  switch (command) {
    case "device-self":
      requireCount(0);
      return { method: "device.self", params: {} };
    case "missions":
      requireCount(0);
      return { method: "snapshot.get", params: {}, resultField: "missions" };
    case "asset.list":
      requireCount(1, 2);
      return { method: command, params: { projectId: positional[0], ...(positional[1] ? { kind: positional[1] } : {}) } };
    case "asset.get":
      requireCount(1);
      return { method: command, params: { assetId: positional[0] } };
    case "asset.read":
      requireCount(3);
      return { method: command, params: { assetId: positional[0], offset: integerArgument(positional[1], "offset"), length: integerArgument(positional[2], "length", 1) } };
    case "generation.catalog":
    case "generation.list":
    case "timeline.get":
    case "appearance.get":
      requireCount(1);
      return { method: command, params: { projectId: positional[0] } };
    case "changes.summary":
      requireCount(1, 2);
      return { method: command, params: { projectId: positional[0], ...(positional[1] ? { sessionId: positional[1] } : {}) } };
    case "changes.fileDiff":
      requireCount(2, 3);
      return { method: command, params: { projectId: positional[0], path: positional[1], ...(positional[2] ? { sessionId: positional[2] } : {}) } };
    case "automation.list":
      requireCount(0, 1);
      return { method: command, params: positional[0] ? { projectId: positional[0] } : {} };
    default:
      throw new Error(`unsupported command ${command}`);
  }
}

export function parseArgs(argv) {
  const args = { credentialsDir: process.env.HARNESS_LINK_CREDENTIALS ?? DEFAULT_CREDENTIALS_DIR, platform: "node" };
  let index = 0;
  if (argv[0] && !argv[0].startsWith("-")) args.commandName = argv[index++];
  const positional = [];
  for (; index < argv.length; index++) {
    const option = argv[index];
    if (option === "--help" || option === "-h") args.help = true;
    else if (["--pair", "--credentials-dir", "--name", "--platform", "--method", "--params", "--mime", "--idem"].includes(option)) {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${option} needs a value`);
      const field = {
        "--pair": "pairingCode",
        "--credentials-dir": "credentialsDir",
        "--name": "deviceName",
        "--platform": "platform",
        "--method": "method",
        "--params": "paramsText",
        "--mime": "mime",
        "--idem": "idem",
      }[option];
      args[field] = value;
    } else {
      if (option.startsWith("-") && !(args.commandName && /^-\d+$/.test(option))) throw new Error(`unknown option ${option}`);
      positional.push(option);
    }
  }
  if (args.help) return args;
  if (args.commandName) args.command = commandRequest(args.commandName, positional);
  else if (positional.length) throw new Error(`unexpected positional argument ${positional[0]}`);
  if (args.command && args.method) throw new Error("use either a command or --method, not both");
  if (args.command && args.paramsText !== undefined) throw new Error("--params cannot be combined with a command");
  if (args.mime !== undefined && !args.command?.upload) throw new Error("--mime only applies to the upload command");
  if (args.paramsText !== undefined) {
    try {
      args.params = JSON.parse(args.paramsText);
    } catch (error) {
      throw new Error(`--params must contain valid JSON: ${error.message}`);
    }
  }
  if (args.params !== undefined && (!args.params || typeof args.params !== "object" || Array.isArray(args.params))) {
    throw new Error("--params must be a JSON object");
  }
  if (args.idem !== undefined && !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(args.idem)) throw new Error("--idem must be a canonical ULID");
  const method = args.command?.method ?? args.method;
  if (["generation.prepare", "generation.start"].includes(method) && !args.idem) throw new Error("Generation mutations require --idem. Repeat the same key and input after an uncertain result.");
  return args;
}

function helpText() {
  return [
    "Usage: node bin/link-client.mjs [command] [options]",
    "",
    "  --pair <link>              Claim a pairing link before connecting",
    "  --credentials-dir <path>  Store or load device credentials",
    "  --name <name>             Device name used while pairing",
    "  --platform <name>         Device platform used while pairing (default: node)",
    "  --method <method>         Send one additional method after initial sync",
    '  --params <json>           Method params as a JSON object (default: {})',
    "  --mime <type>             MIME type for upload (default: application/octet-stream)",
    "",
    "Read commands:",
    "  asset.list <projectId> [kind]",
    "  asset.get <assetId>",
    "  asset.read <assetId> <offset> <length>",
    "  generation.list <projectId>",
    "  timeline.get <projectId>",
    "  changes.summary <projectId> [sessionId]",
    "  changes.fileDiff <projectId> <path> [sessionId]",
    "  automation.list [projectId]",
    "  appearance.get <projectId>",
    "  device-self",
    "  missions",
    "  upload <projectId> <file>",
    "",
    "The client calls host.hello, snapshot.get and events.subscribe after connecting.",
    "It prints each response, event and stream chunk as one JSON line.",
  ].join("\n");
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${helpText()}\n`);
    return;
  }
  const relay = new RelayAdapter();
  let stored;
  if (args.pairingCode) {
    stored = await claimPairing({
      relay,
      code: args.pairingCode,
      credentialsDir: args.credentialsDir,
      deviceName: args.deviceName,
      platform: args.platform,
    });
    emit({ type: "paired", deviceId: stored.credential.deviceId, hostId: stored.credential.hostId, credentialPath: stored.credentialPath });
  } else {
    stored = await loadCredential(args.credentialsDir);
  }
  const client = new DeviceClient({ relay, credential: stored.credential, onMessage: emit,
    onError: error => process.stderr.write(`${error.message}\n`),
    onClose: code => { process.exitCode = code === 1000 ? 0 : 1; },
  });
  process.once("SIGINT", () => client.close());
  await client.connect();
  if (args.command?.upload) {
    const asset = await uploadAsset({ request: (method, params) => client.call(method, params), ...args.command.upload, mime: args.mime });
    emit({ type: "upload", asset });
  } else if (args.command?.method || args.method) {
    const method = args.command?.method ?? args.method;
    const response = await client.call(method, args.command?.params ?? args.params ?? {}, { idem: args.idem });
    emit({ type: "call", method, result: args.command?.resultField ? response[args.command.resultField] : response });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
