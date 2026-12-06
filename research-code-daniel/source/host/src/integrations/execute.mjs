import { killGroup } from "../scheduler/runner.mjs";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeHttp, requestIntegration } from "../capabilities/transport.mjs";
import { validateValue } from "../capabilities/validation.mjs";
import { invalid } from "../workers/validation.mjs";

async function executeCli({
  definition,
  operation,
  input,
  secret,
  authorize,
  signal,
  deadlineMs,
}) {
  const op = definition.operations[operation];
  let termination = Promise.resolve();
  const profile = await mkdtemp(join(tmpdir(), "harness-integration-"));
  try {
    const args = op.args.map((argument) => {
      if (typeof argument === "string") return argument;
      const value = input[argument.input];
      if (!["string", "number", "boolean"].includes(typeof value))
        throw invalid("CLI arguments require scalar input");
      const argumentValue = String(value);
      if (/^[-]|[\0\r\n]/.test(argumentValue)) throw invalid("CLI input cannot change command options");
      return argumentValue;
    });
    if (!authorize() || signal?.aborted)
      throw invalid("Capability is not authorized", "forbidden");
    const output = await new Promise((resolve, reject) => {
      const child = spawn(definition.transport.command, args, {
        shell: false,
        env: {
          PATH: process.env.PATH,
          LANG: "C.UTF-8",
          HOME: profile,
          GH_CONFIG_DIR: profile,
          CODEX_HOME: profile,
          CLAUDE_CONFIG_DIR: profile,
          [definition.transport.credentialEnv]: secret,
        },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      let value = "",
        size = 0,
        stopped;
      const stop = (error) => {
        if (stopped) return;
        stopped = error;
        termination = killGroup(child, 50);
      };
      const abort = () => stop(invalid("Integration CLI request aborted"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > 1048576) {
          stop(invalid("Integration response is too large"));
        } else value += chunk;
      });
      child.stderr.resume();
      child.once("error", () =>
        reject(invalid("Integration CLI is unavailable")),
      );
      child.once("close", (code) => {
        if (!stopped) termination = killGroup(child, 50);
        signal?.removeEventListener("abort", abort);
        if (stopped) reject(stopped);
        else if (code === 0) resolve(value);
        else
          reject(
            invalid(
              "Integration CLI failed. Check its installation and credential.",
            ),
          );
      });
      child.stdin.on("error", () => {});
      child.stdin.end(op.stdin === "json" ? JSON.stringify(input) : undefined);
    });
    try {
      return JSON.parse(output);
    } catch {
      throw invalid("Integration CLI did not return JSON");
    }
  } finally {
    await termination;
    await rm(profile, { recursive: true, force: true });
  }
}

function mcpMessages(body, headers) {
  if (!String(headers["content-type"]).includes("text/event-stream"))
    return [JSON.parse(body)];
  return body
    .split(/\r?\n\r?\n/)
    .slice(0, -1)
    .flatMap((event) => {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      return data ? [JSON.parse(data)] : [];
    });
}

async function executeMcp(options) {
  const { definition, operation, input, secret } = options;
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...definition.headers,
  };
  headers[
    definition.auth.type === "bearer" ? "authorization" : definition.auth.header
  ] = definition.auth.type === "bearer" ? `Bearer ${secret}` : secret;
  let sequence = 0;
  async function request(method, params, notification = false) {
    const id = ++sequence;
    const response = await requestIntegration({
      ...options,
      url: definition.transport.endpoint,
      method: "POST",
      headers,
      responseComplete: (body, responseHeaders) => {
        if (notification) return false;
        try {
          return mcpMessages(body, responseHeaders).some(
            (message) => message.id === id,
          );
        } catch {
          return false;
        }
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        ...(notification ? {} : { id }),
        method,
        params,
      }),
    });
    if (response.headers["mcp-session-id"])
      headers["mcp-session-id"] = response.headers["mcp-session-id"];
    if (notification) return;
    let messages;
    try {
      messages = mcpMessages(response.body, response.headers);
    } catch {
      throw invalid("Invalid MCP response");
    }
    const message = messages.find((value) => value.id === id);
    if (!message || message.error || !Object.hasOwn(message, "result"))
      throw invalid("MCP request failed");
    return message.result;
  }
  const initialized = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "Harness", version: "1" },
  });
  if (
    !["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(
      initialized.protocolVersion,
    )
  )
    throw invalid("Unsupported MCP protocol version");
  headers["mcp-protocol-version"] = initialized.protocolVersion;
  await request("notifications/initialized", {}, true);
  let cursor;
  const cursors = new Set();
  let found = false;
  do {
    const page = await request("tools/list", cursor ? { cursor } : {});
    if (!Array.isArray(page.tools)) throw invalid("Invalid MCP tool catalog");
    if (
      page.tools.some(
        (tool) => tool.name === definition.operations[operation].tool,
      )
    ) {
      found = true;
      break;
    }
    cursor = page.nextCursor;
    if (
      cursor !== undefined &&
      (typeof cursor !== "string" || cursors.has(cursor) || cursors.size >= 100)
    )
      throw invalid("Invalid MCP pagination");
    cursors.add(cursor);
  } while (cursor);
  if (!found) throw invalid("MCP tool is unavailable");
  const result = await request("tools/call", {
    name: definition.operations[operation].tool,
    arguments: input,
  });
  if (result.isError) throw invalid("MCP tool reported an error");
  return result;
}

export async function executeManaged(options) {
  options = {
    ...options,
    signal: AbortSignal.any([
      ...(options.signal ? [options.signal] : []),
      AbortSignal.timeout(options.deadlineMs),
    ]),
  };
  const op = options.definition.operations[options.operation];
  validateValue(op.inputSchema, options.input);
  let result;
  try {
    switch (options.definition.transport.kind) {
      case "http":
        result = await executeHttp(options);
        break;
      case "cli":
        result = await executeCli(options);
        break;
      case "mcp":
        result = await executeMcp(options);
        break;
      default:
        throw invalid("Unsupported integration transport");
    }
  } catch (error) {
    const reason =
      error.status === 401
        ? "expired"
        : error.status === 403
          ? "scopeDenied"
          : [402, 429].includes(error.status)
            ? "quotaReached"
            : "unavailable";
    throw Object.assign(
      invalid(
        error.message.includes(options.secret)
          ? "Integration request failed"
          : error.message,
      ),
      { reason },
    );
  }
  if (!options.authorize() || options.signal?.aborted)
    throw invalid("Capability is not authorized", "forbidden");
  const containsCredential = (value) => {
    if (typeof value === "string") return value.includes(options.secret);
    if (!value || typeof value !== "object") return false;
    return Object.entries(value).some(([key, item]) => key.includes(options.secret) || containsCredential(item));
  };
  if (containsCredential(result))
    throw invalid("Integration returned a credential");
  validateValue(op.outputSchema, result);
  return result;
}
