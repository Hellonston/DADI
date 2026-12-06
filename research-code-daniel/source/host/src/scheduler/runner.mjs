import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { classifyProviderFailure } from "../../../shared/providerFailurePolicy.mjs";

const execFileAsync = promisify(execFile);

export const RUNNER_EXECUTOR = "cli";
const HARNESSES = new Set(["claude", "codex", "omp"]);
const TAIL_BYTES = 64 * 1024;
const FINAL_TEXT_LIMIT = 4_000;
const DEFAULT_QUOTA_RETRY_MS = 15 * 60_000;

// Provider credentials the app strips so the account directory decides who runs (harness.rs).
const CREDENTIAL_ENV = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_CUSTOM_HEADERS"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"],
  omp: [],
};

function invalid(message) {
  return Object.assign(new Error(message), { code: "invalid_params" });
}

export function providerOf(harness) {
  const name = String(harness ?? "").toLowerCase();
  return HARNESSES.has(name) ? name : null;
}

function effortOf(settings = {}) {
  return settings.reasoningEffort ?? settings.reasoning ?? settings.effort ?? "";
}

// Argument arrays only; the prompt travels on stdin (omp has no documented stdin prompt, so it takes argv).
export function buildInvocation(schedule, { cwd, sessionId } = {}) {
  const provider = providerOf(schedule.harness);
  const model = schedule.model === "default" ? "" : schedule.model;
  const effort = effortOf(schedule.modelSettings);
  if (provider === "claude") {
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"];
    if (model) args.push("--model", model);
    if (effort) args.push("--effort", effort);
    args.push("--permission-mode", "bypassPermissions");
    if (sessionId) args.push("--resume", sessionId);
    return { provider, command: "claude", args, stdin: schedule.prompt };
  }
  if (provider === "codex") {
    const config = ["-c", 'sandbox_mode="danger-full-access"', "-c", 'approval_policy="never"'];
    if (effort) config.push("-c", `model_reasoning_effort="${effort}"`);
    const common = ["--json", ...(model ? ["--model", model] : []), ...config, "--skip-git-repo-check"];
    const args = sessionId
      ? ["exec", "resume", ...common, sessionId, "-"]
      : ["exec", ...common, "--cd", cwd, "-"];
    return { provider, command: "codex", args, stdin: schedule.prompt };
  }
  if (provider === "omp") {
    const args = [...(schedule.ompDefaultProfile ? ["--profile", "default"] : []), "-p", "--mode", "json", "--cwd", cwd];
    if (model) args.push("--model", model);
    if (sessionId) args.push("--resume", sessionId);
    args.push(schedule.prompt);
    return { provider, command: "omp", args, stdin: "" };
  }
  throw invalid(`${schedule.harness} cannot run scheduled work yet`);
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return stdout;
}

function worktreeSlug(branch) {
  return [...branch].map((c) => (/[\p{L}\p{N}_-]/u.test(c) ? c : "-")).join("");
}

// MonoCode convention: <main>-worktrees/<branch with unsafe characters replaced by ->.
export async function ensureWorktree(cwd, scheduleId) {
  const listing = await git(cwd, ["worktree", "list", "--porcelain"]);
  const trees = listing.split("\n\n").map((block) => {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    return path ? { path, branch } : null;
  }).filter(Boolean);
  const main = trees[0]?.path;
  if (!main) throw new Error(`${cwd} is not inside a git repository`);
  const branch = `automation/${scheduleId}`;
  const path = join(dirname(main), `${basename(main)}-worktrees`, worktreeSlug(branch));
  if (trees.some((tree) => resolve(tree.path) === path)) return path;
  await mkdir(dirname(path), { recursive: true });
  const exists = await git(main, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
  await git(main, exists ? ["worktree", "add", "--", path, branch] : ["worktree", "add", "-b", branch, "--", path, "HEAD"]);
  return path;
}

export async function resolveWorkspace(schedule) {
  if (schedule.workspaceMode === "existing") return schedule.worktreeCwd;
  if (schedule.workspaceMode === "worktree") return ensureWorktree(schedule.cwd, schedule.id);
  return schedule.cwd;
}

function parseResetAt(text, now) {
  const relative = /\b(?:in|after)\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?/i.exec(text);
  if (relative && (relative[1] || relative[2] || relative[3])) {
    return now + ((Number(relative[1] ?? 0) * 24 + Number(relative[2] ?? 0)) * 60 + Number(relative[3] ?? 0)) * 60_000;
  }
  const absolute = /try again (?:at|after)\s+([^.\n]+)/i.exec(text);
  if (absolute) {
    const parsed = Date.parse(absolute[1].replace(/(\d)(st|nd|rd|th)/, "$1").trim());
    if (Number.isFinite(parsed) && parsed > now) return parsed;
  }
  return null;
}

class RunObserver {
  constructor(provider) {
    this.provider = provider;
    this.sessionId = null;
    this.finalText = "";
    this.usage = null;
    this.costUsd = null;
    this.rateLimits = [];
    this.resetAt = null;
    this.failed = false;
    this.errors = [];
  }

  add(event) {
    if (!event || typeof event !== "object") return;
    if (this.provider === "claude") this.#claude(event);
    else if (this.provider === "codex") this.#codex(event);
    else this.#generic(event);
  }

  #sum(usage) {
    this.usage ??= {};
    for (const [key, value] of Object.entries(usage ?? {})) {
      if (typeof value === "number") this.usage[key] = (this.usage[key] ?? 0) + value;
    }
  }

  #claude(event) {
    if (typeof event.session_id === "string") this.sessionId = event.session_id;
    if (event.type === "rate_limit_event" && event.rate_limit_info) {
      this.rateLimits.push(event.rate_limit_info);
      const { status, resetsAt } = event.rate_limit_info;
      if (status && status !== "allowed" && Number.isFinite(resetsAt)) this.resetAt = resetsAt * 1000;
    }
    if (event.type === "result") {
      if (typeof event.result === "string") this.finalText = event.result;
      this.usage = event.usage ?? this.usage;
      if (typeof event.total_cost_usd === "number") this.costUsd = event.total_cost_usd;
      if (event.is_error) this.failed = true;
    }
  }

  #codex(event) {
    if (event.type === "thread.started" && typeof event.thread_id === "string") this.sessionId = event.thread_id;
    if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") this.finalText = event.item.text;
    if (event.type === "turn.completed") this.#sum(event.usage);
    if (event.type === "turn.failed" || event.type === "error") {
      this.failed = true;
      const message = event.error?.message ?? event.message;
      if (message) this.errors.push(String(message));
    }
  }

  #generic(event) {
    if (event.type === "session" && typeof event.id === "string") this.sessionId = event.id;
    const delta=event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta" ? event.assistantMessageEvent.delta : null;
    if (typeof delta === "string") this.finalText += delta;
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const parts=Array.isArray(event.message.content) ? event.message.content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text) : [];
      if (parts.length) this.finalText=parts.join("");
      this.failed = event.message.stopReason === "error";
      if (this.failed && event.message.errorMessage) this.errors.push(String(event.message.errorMessage));
    }
    if (typeof event.session_id === "string") this.sessionId = event.session_id;
    if (typeof event.text === "string") this.finalText = event.text;
    if (event.usage && typeof event.usage === "object") this.usage = event.usage;
  }
}

function tailAppend(tail, chunk) {
  const next = tail + chunk;
  return next.length > TAIL_BYTES ? next.slice(next.length - TAIL_BYTES) : next;
}

// Sends SIGTERM to the process group, then SIGKILL if it outlives the grace period.
export function killGroup(child, graceMs) {
  const send = (signal) => {
    try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
  };
  send("SIGTERM");
  return new Promise(resolve => setTimeout(() => { send("SIGKILL"); resolve(); }, graceMs));
}

export function createRunnerExecutor({
  home,
  env = process.env,
  accounts = {},
  maxConcurrent = 3,
  killGraceMs = 5_000,
  now = Date.now,
} = {}) {
  if (!home) throw new TypeError("HARNESS_HOME is required");
  const runsRoot = join(resolve(home), "scheduler", "runs");
  const sessionsRoot = join(resolve(home), "scheduler", "sessions");

  function childEnvironment(provider) {
    const result = { ...env };
    for (const name of CREDENTIAL_ENV[provider]) delete result[name];
    if (provider === "claude" && accounts.claude) {
      result.CLAUDE_CONFIG_DIR = accounts.claude;
      result.CLAUDE_SECURESTORAGE_CONFIG_DIR = accounts.claude;
    }
    if (provider === "codex" && accounts.codex) result.CODEX_HOME = accounts.codex;
    return result;
  }

  async function readSession(scheduleId, provider) {
    try {
      const record = JSON.parse(await readFile(join(sessionsRoot, `${scheduleId}.json`), "utf8"));
      return record.provider === provider ? record.sessionId : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    kind: RUNNER_EXECUTOR,
    maxConcurrent,
    runsRoot,

    validateSchedule(schedule) {
      const provider = providerOf(schedule.harness);
      if (!provider) throw invalid(`${schedule.harness} cannot run scheduled work yet`);
    },

    async execute(occurrence, lease, signal, context) {
      const schedule = occurrence.schedule;
      const startedAt = now();
      const runDir = join(runsRoot, context.attemptId);
      await mkdir(runDir, { recursive: true, mode: 0o700 });
      const cwd = await resolveWorkspace(schedule);
      if (!(await stat(cwd).then((s) => s.isDirectory(), () => false))) throw new Error(`workspace ${cwd} does not exist`);
      const sessionId = schedule.reuseSession ? await readSession(schedule.id, providerOf(schedule.harness)) : undefined;
      const invocation = buildInvocation(schedule, { cwd, sessionId });
      const observer = new RunObserver(invocation.provider);
      const transcript = createWriteStream(join(runDir, "transcript.jsonl"), { mode: 0o600 });
      const stderrLog = createWriteStream(join(runDir, "stderr.log"), { mode: 0o600 });
      await context.emit([{
        type: "attempt.started",
        provider: invocation.provider,
        command: invocation.command,
        args: invocation.args.filter((arg) => arg !== schedule.prompt),
        cwd,
        transcript: join(runDir, "transcript.jsonl"),
        resumedSession: sessionId ?? null,
      }]);

      let tail = "";
      let stdoutRemainder = "";
      const handleLine = (line) => {
        if (!line.trim()) return;
        transcript.write(`${line}\n`);
        try {
          const event = JSON.parse(line);
          observer.add(event);
          let text;
          if (event.type === "content_block_delta" && event.delta?.type === "text_delta") text = event.delta.text;
          else if (event.type === "stream_event" && event.event?.type === "content_block_delta") text = event.event.delta?.text;
          else if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") text = event.assistantMessageEvent.delta;
          else if (event.type === "item.completed" && event.item?.type === "agent_message") text = event.item.text;
          else if (typeof event.text === "string") text = event.text;
          if (typeof text === "string" && text) context.onText?.(text);
        } catch { /* non-JSON output stays in the transcript only */ }
      };
      const closed = (stream) => new Promise((done) => stream.end(done));

      const result = await new Promise((done, fail) => {
        const child = spawn(invocation.command, invocation.args, {
          cwd,
          env: childEnvironment(invocation.provider),
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
        let killed = false;
        const abort = () => { killed = true; killGroup(child, killGraceMs); };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          tail = tailAppend(tail, chunk);
          const lines = (stdoutRemainder + chunk).split("\n");
          stdoutRemainder = lines.pop();
          lines.forEach(handleLine);
        });
        child.stderr.on("data", (chunk) => {
          tail = tailAppend(tail, chunk);
          stderrLog.write(chunk);
        });
        child.stdin.on("error", () => {});
        child.stdin.end(invocation.stdin);
        child.once("error", error => { if (!child.pid) error.delivery = "not_delivered"; fail(error); });
        child.once("close", (code, exitSignal) => {
          signal.removeEventListener("abort", abort);
          handleLine(stdoutRemainder);
          done({ code, exitSignal, killed });
        });
      });
      await Promise.all([closed(transcript), closed(stderrLog)]);

      const durationMs = Math.max(0, now() - startedAt);
      if (observer.sessionId && schedule.reuseSession) {
        await mkdir(sessionsRoot, { recursive: true, mode: 0o700 });
        await writeFile(join(sessionsRoot, `${schedule.id}.json`), JSON.stringify({ provider: invocation.provider, sessionId: observer.sessionId }), { mode: 0o600 });
      }
      const failedRun = result.code !== 0 || observer.failed;
      const failureText = [tail.split("\n").slice(-40).join("\n"), ...observer.errors].join("\n");
      const classification = failedRun ? classifyProviderFailure(invocation.provider, failureText) : null;
      const summary = {
        attemptId: context.attemptId,
        provider: invocation.provider,
        exitCode: result.code,
        signal: result.exitSignal,
        durationMs,
        usage: observer.usage,
        costUsd: observer.costUsd,
        rateLimits: observer.rateLimits,
        sessionId: observer.sessionId,
        classification,
        finalText: observer.finalText.slice(0, FINAL_TEXT_LIMIT),
        transcript: join(runDir, "transcript.jsonl"),
        stderr: join(runDir, "stderr.log"),
        finishedAt: now(),
      };
      await writeFile(join(runDir, "receipt.json"), JSON.stringify(summary, null, 2), { mode: 0o600 });
      if (result.killed || signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Execution was cancelled");

      const { transcript: _t, stderr: _s, ...eventData } = summary;
      const events = [{ type: "attempt.completed", ...eventData, receipt: join(runDir, "receipt.json") }];
      if (!failedRun) { context.onFinalText?.(observer.finalText); return events; }
      await context.emit(events);
      if (classification?.kind === "limit") {
        const resetAt = observer.resetAt ?? parseResetAt(failureText, now()) ?? now() + DEFAULT_QUOTA_RETRY_MS;
        await context.deferQuota(Math.max(resetAt, now() + 1_000), `Provider usage limit reached (resets ${new Date(resetAt).toISOString()})`);
        throw new Error("quota deferred");
      }
      const reason = classification ? `${classification.kind} failure` : "provider failure";
      const last = failureText.trim().split("\n").at(-1)?.slice(0, 300) ?? "";
      throw new Error(`${result.exitSignal ? `signal ${result.exitSignal}` : `exit code ${result.code}`}: ${reason}${last ? ` — ${last}` : ""}`);
    },
  };
}
