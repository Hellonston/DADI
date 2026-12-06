import { createHash } from "node:crypto";
import { createRunnerExecutor } from "../scheduler/runner.mjs";
import { dirname, delimiter, join } from "node:path";
import { prepareWorkerCli } from "./tool-cli.mjs";
import { CONTINUATION_PREFIX } from "./continuation.mjs";
import { agentIntegrationInstructions } from "../integrations/context.mjs";

// resolveAccount is a trusted host adapter. It returns an owned provider config directory.
export function createWorkerProviderExecutor({
  home,
  resolveAccount,
  resolveWorkspace,
  env,
  brokerUrl,
  now,
  resolveSkills = async () => [],
  hostContext = () => ({}),
}) {
  if (
    typeof resolveAccount !== "function" ||
    typeof resolveWorkspace !== "function"
  )
    throw new TypeError("Trusted account and workspace adapters are required");
  return async ({
    worker,
    run,
    attempt,
    message,
    history = [],
    signal,
    brokerToken,
    checkGrant,
    onText,
  }) => {
    const account = await resolveAccount({
      userId: worker.userId,
      provider: worker.provider,
      accountId: worker.accountId,
    });
    if (!account || typeof account.configDir !== "string" || !account.configDir)
      throw Object.assign(new Error("Provider account is unavailable"), {
        code: "forbidden",
      });
    const cwd = await resolveWorkspace({
      userId: worker.userId,
      workerId: worker.id,
    });
    if (typeof cwd !== "string" || !cwd)
      throw new Error("Worker workspace is unavailable");
    const skills = await resolveSkills({
      userId: worker.userId,
      workerId: worker.id,
      skills: worker.skills,
    });
    const brokerAvailable = Boolean(brokerToken && brokerUrl && checkGrant?.("broker"));
    const brokerInstructions = brokerAvailable
      ? "Harness platform tools are available through harness-host broker <operation> <json>. Use discovery only when the user's task needs platform capabilities. If a browser lease becomes stale after owner takeover, use browser.resume with the sessionId after the owner releases control."
      : "Harness platform tools are not assigned to this turn. Do not call harness-host broker, including discovery. Earlier platform setup instructions do not apply to this turn.";
    const modeInstructions = {
      normal: "Complete the requested task.",
      plan: "Analyze the task and present a plan. Do not implement the plan unless the user asks.",
      operator: "Carry out the requested operations and report their outcomes.",
      orchestrate: "Coordinate the requested work and track the outcomes of each delegated task.",
      draft: "Prepare a draft for review. Do not publish or send it unless the user asks.",
    };
    const prompt = [
      worker.instructions,
      `Role: ${worker.role ?? "Engineer"}. Mode: ${worker.mode ?? "normal"}. ${modeInstructions[worker.mode ?? "normal"]}`,
      "Continue the existing conversation and respond to the latest user message below. Use tools only when needed for that message.",
      brokerInstructions,
      agentIntegrationInstructions({ ...hostContext(), worker, cwd, brokerAvailable }),
      ...skills.map(
        (skill) =>
          `Read the assigned skill instructions at ${skill.source} (revision ${skill.revision}).`,
      ),
      ...(history.length
        ? [
            `${CONTINUATION_PREFIX}${JSON.stringify(history)}`,
          ]
        : []),
      `Latest user message:\n${message.content}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const childEnv = { ...(env ?? process.env) };
    const tools = await prepareWorkerCli(home);
    childEnv.PATH = [tools, dirname(process.execPath), childEnv.PATH]
      .filter(Boolean)
      .join(delimiter);
    for (const key of [
      "HARNESS_HOST_TOKEN",
      "HARNESS_CONTROL_TOKEN",
      "HARNESS_RUN_TOKEN",
      "HARNESS_BROKER_URL",
    ])
      delete childEnv[key];
    if (brokerAvailable) {
      childEnv.HARNESS_RUN_TOKEN = brokerToken;
      childEnv.HARNESS_BROKER_URL =
        typeof brokerUrl === "function" ? brokerUrl() : brokerUrl;
    }
    if (worker.provider === "omp" && worker.accountId === "default") {
      childEnv.OMP_PROFILE = "default";
      childEnv.PI_PROFILE = "default";
      childEnv.PI_CONFIG_DIR = ".omp";
      childEnv.OMP_CONFIG_DIR = ".omp";
      childEnv.PI_CODING_AGENT_DIR = join(account.configDir, ".omp", "agent");
      childEnv.OMP_CODING_AGENT_DIR = childEnv.PI_CODING_AGENT_DIR;
      // OMP redirects the default agent database when XDG_DATA_HOME/omp exists.
      // The native owner assigns this account to <home>/.omp/agent instead.
      delete childEnv.XDG_DATA_HOME;
      for (const key of ["PI_CONFIG_FILES", "OMP_CONFIG_FILES", "PI_CODING_AGENT_SESSION_DIR", "OMP_CODING_AGENT_SESSION_DIR"]) delete childEnv[key];
    }
    const runner = createRunnerExecutor({
      home,
      env: childEnv,
      now,
      accounts: { [worker.provider]: account.configDir },
    });
    const sessionKey = createHash("sha256")
      .update(JSON.stringify([worker.id, worker.provider, worker.accountId]))
      .digest("hex");
    let quota;
    let events;
    let fullText;
    try {
      events = await runner.execute(
        {
          id: run.id,
          schedule: {
            id: sessionKey,
            harness: worker.provider,
            model: worker.model,
            modelSettings: {},
            prompt,
            cwd,
            workspaceMode: "current",
            reuseSession: true,
            ompDefaultProfile: worker.provider === "omp" && worker.accountId === "default",
          },
        },
        { fencingToken: 0 },
        signal,
        {
          attemptId: attempt.id,
          emit: async () => {},
          onText,
          onFinalText: text => { fullText = text; },
          deferQuota: async (retryAt, reason) => {
            quota = { retryAt, reason };
          },
        },
      );
    } catch (error) {
      if (quota)
        throw Object.assign(new Error(quota.reason), {
          classification: { kind: "limit", scope: "account" },
          resetAt: quota.retryAt,
          delivery: "ambiguous",
        });
      throw error;
    }
    const result = events.find((event) => event.type === "attempt.completed");
    if (!result) throw new Error("Provider returned no completion");
    return {
      content: fullText ?? result.finalText,
      resultId: result.sessionId ?? run.id,
      references: { receipt: result.receipt },
    };
  };
}
