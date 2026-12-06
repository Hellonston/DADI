import { invoke } from "@tauri-apps/api/core";
import type { Appearance } from "../../features/personal-inbox/model";

export type CapabilityRef = { id: string; revision: string };
export type RecoveryTarget = {
  provider: "claude" | "codex" | "omp";
  accountId: string;
  model: string;
};
export type WorkerConfig = {
  name: string;
  provider: "claude" | "codex" | "omp";
  accountId: string;
  model: string;
  instructions: string;
  role?: string;
  mode?: "normal" | "plan" | "operator" | "orchestrate" | "draft";
  skills: CapabilityRef[];
  integrations: CapabilityRef[];
  filesystemMode: "full";
  fallbackTargets?: RecoveryTarget[];
  appearance?: Appearance;
};
export type Worker = WorkerConfig & { id: string; paused: boolean };
export type WorkerView = {
  worker: Worker;
  messages: {
    id: string;
    role: "user" | "assistant";
    content: string;
    createdAt: number;
  }[];
  runs: {
    id: string;
    state: string;
    result?: {
      error?: string;
      failure?: { reason?: string; delivery?: string };
    };
  }[];
  attempts?: { id: string; runId: string; state: string }[];
  events?: {
    sequence: number;
    runId: string | null;
    type: string;
    attemptId?: string;
    text?: string;
  }[];
  continuations?: {
    sequence?: number;
    runId?: string;
    state: string;
    target?: RecoveryTarget;
    failure?: {
      classification?: { kind?: string };
      delivery?: string;
      reason?: string;
    };
    reason?: string;
    coverage?: string[];
  }[];
};
export type Assignments = {
  remoteHostId?: string;
  accounts: { provider: string; accountId: string }[];
  workspaces: Record<string, string>;
  grants?: Record<string, string[]>;
  secretAssignments?: string[];
};
export type CatalogItem = CapabilityRef & {
  name: string;
  projectId?: string;
  source?: string;
  hash?: string;
  importRequestId?: string;
  adapterId?: string | null;
  category?: string;
  svg?: string;
  executable?: boolean;
  driver?: "native" | "http" | "mcp" | "cli";
  capabilities?: string[];
  auth?: { vaultRef: string };
};

export type BrowserFrame = {
  data: string;
  mediaType: string;
  width: number;
  height: number;
  url: string;
  title: string;
};
export type BrowserCommand =
  | { type: "navigate"; url: string }
  | { type: "pointer" | "scroll"; x: number; y: number }
  | { type: "text"; text: string }
  | { type: "key"; key: string };
type Schedule = import("../../features/personal-inbox/workerSchedule").Schedule;
export type ScheduleInput = Schedule & {
  workerId: string;
  harness: string;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: "full-access";
  triggerKind: "time";
  triggerEvent: string;
  scheduleKind: "daily";
  minute: number;
  time: string;
  dayOfWeek: number;
  missedRunGraceMinutes: number;
  concurrencyKey: string;
  reuseSession: boolean;
};
type ActionMap = {
  list: [{}, Worker[]];
  view: [{ workerId: string }, WorkerView];
  create: [{ requestId: string; config: WorkerConfig }, Worker];
  configure: [
    { requestId: string; workerId: string; config: WorkerConfig },
    Worker,
  ];
  submit: [
    { workerId: string; content: string; requestId: string },
    { messageId: string; runId: string },
  ];
  pause: [{ workerId: string; paused: boolean }, Worker];
  cancel: [{ workerId: string; runId: string }, WorkerView["runs"][number]];
  "browser.open": [{ workerId: string }, object];
  "browser.frame": [{ workerId: string }, BrowserFrame];
  "browser.command": [{ workerId: string; command: BrowserCommand }, object];
  "browser.close": [{ workerId: string }, object];
  "scheduler.list": [{}, { schedules: Schedule[] }];
  "scheduler.upsert": [{ schedule: ScheduleInput }, object];
  "scheduler.pause": [{ id: string }, object];
  "scheduler.resume": [{ id: string }, object];
  "scheduler.remove": [{ id: string }, object];
  "scheduler.run": [{ id: string }, object];
};
type CapabilityMap = {
  skillCreationTask: [
    { name: string; projectPath: string; requestId: string },
    { requestId: string; prompt: string },
  ];
  list: [{ kind: "skill" | "integration" }, CatalogItem[]];
  listIntegrations: [{}, CatalogItem[]];
  assignSkill: [
    {
      workerId: string;
      id: string;
      revision: string;
      projectId: string;
      requestId: string;
    },
    object,
  ];
  importProjectSkill: [
    { name: string; projectPath: string; source: string; requestId: string },
    CatalogItem,
  ];
  importSkill: [
    {
      id: string;
      revision: string;
      name: string;
      projectId: string;
      source: string;
      requestId: string;
    },
    CatalogItem,
  ];
  createSkill: [
    {
      id: string;
      revision: string;
      name: string;
      projectId: string;
      source: string;
      content: string;
      requestId: string;
    },
    CatalogItem,
  ];
};
type Assignment =
  | {
      kind: "account";
      provider: RecoveryTarget["provider"];
      accountId: string;
      enabled: boolean;
    }
  | { kind: "workspace"; workerId: string; path: string; enabled: boolean }
  | { kind: "project"; projectId: string; path: string; enabled: boolean }
  | {
      kind: "secret";
      workerId: string;
      integrationId: string;
      accountId: string;
      secretRef: string;
      enabled: boolean;
    }
  | { kind: "grants"; workerId: string; grants: string[] };
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
function validate(action: string, value: unknown): void {
  const optionalString = (value: unknown) =>
    value === undefined || typeof value === "string";
  const target = (value: unknown) =>
    object(value) &&
    typeof value.provider === "string" &&
    typeof value.accountId === "string" &&
    typeof value.model === "string";
  const failure = (value: unknown) =>
    value === undefined ||
    (object(value) &&
      optionalString(value.reason) &&
      optionalString(value.delivery) &&
      (value.classification === undefined ||
        (object(value.classification) &&
          optionalString(value.classification.kind))));
  const worker = (v: unknown) =>
    object(v) &&
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    typeof v.provider === "string" &&
    typeof v.accountId === "string" &&
    typeof v.model === "string" &&
    typeof v.instructions === "string" &&
    (v.fallbackTargets === undefined ||
      (Array.isArray(v.fallbackTargets) && v.fallbackTargets.every(target))) &&
    (v.appearance === undefined ||
      (object(v.appearance) &&
        typeof v.appearance.shape === "string" &&
        typeof v.appearance.color === "string" &&
        (v.appearance.image === null ||
          typeof v.appearance.image === "string"))) &&
    Array.isArray(v.skills) &&
    v.skills.every(
      (ref) =>
        object(ref) &&
        typeof ref.id === "string" &&
        typeof ref.revision === "string",
    ) &&
    Array.isArray(v.integrations) &&
    v.integrations.every(
      (ref) =>
        object(ref) &&
        typeof ref.id === "string" &&
        typeof ref.revision === "string",
    ) &&
    typeof v.paused === "boolean";
  let valid = object(value);
  if (action === "list") valid = Array.isArray(value) && value.every(worker);
  else if (action === "create" || action === "configure" || action === "pause")
    valid = worker(value);
  else if (action === "view")
    valid =
      object(value) &&
      worker(value.worker) &&
      Array.isArray(value.messages) &&
      value.messages.every(
        (message) =>
          object(message) &&
          typeof message.id === "string" &&
          (message.role === "user" || message.role === "assistant") &&
          typeof message.content === "string",
      ) &&
      Array.isArray(value.runs) &&
      value.runs.every(
        (run) =>
          object(run) &&
          typeof run.id === "string" &&
          typeof run.state === "string" &&
          (run.result === undefined ||
            (object(run.result) &&
              optionalString(run.result.error) &&
              failure(run.result.failure))),
      ) &&
      (value.attempts === undefined ||
        (Array.isArray(value.attempts) &&
          value.attempts.every(
            (attempt) =>
              object(attempt) &&
              typeof attempt.id === "string" &&
              typeof attempt.runId === "string" &&
              typeof attempt.state === "string",
          ))) &&
      (value.events === undefined ||
        (Array.isArray(value.events) &&
          value.events.every(
            (event) =>
              object(event) &&
              typeof event.sequence === "number" &&
              typeof event.type === "string" &&
              optionalString(event.text) &&
              optionalString(event.attemptId),
          ))) &&
      (value.continuations === undefined ||
        (Array.isArray(value.continuations) &&
          value.continuations.every(
            (entry) =>
              object(entry) &&
              typeof entry.state === "string" &&
              optionalString(entry.reason) &&
              failure(entry.failure) &&
              (entry.target === undefined || target(entry.target)) &&
              (entry.coverage === undefined ||
                (Array.isArray(entry.coverage) &&
                  entry.coverage.every((id) => typeof id === "string"))),
          )));
  else if (action === "submit")
    valid =
      object(value) &&
      typeof value.messageId === "string" &&
      typeof value.runId === "string";
  else if (action === "browser.frame")
    valid =
      object(value) &&
      typeof value.data === "string" &&
      typeof value.mediaType === "string" &&
      typeof value.width === "number" &&
      typeof value.height === "number" &&
      typeof value.url === "string" &&
      typeof value.title === "string";
  else if (action === "scheduler.list")
    valid =
      object(value) &&
      Array.isArray(value.schedules) &&
      value.schedules.every(
        (item) =>
          object(item) &&
          typeof item.id === "string" &&
          typeof item.cron === "string" &&
          typeof item.name === "string" &&
          typeof item.prompt === "string" &&
          typeof item.timezone === "string" &&
          typeof item.enabled === "boolean",
      );
  else if (
    action === "capabilities.list" ||
    action === "capabilities.listIntegrations"
  )
    valid =
      Array.isArray(value) &&
      value.every(
        (item) =>
          object(item) &&
          typeof item.id === "string" &&
          typeof item.name === "string" &&
          typeof item.revision === "string",
      );
  else if (action === "capabilities.importProjectSkill")
    valid =
      object(value) &&
      typeof value.id === "string" &&
      typeof value.revision === "string" &&
      typeof value.name === "string" &&
      typeof value.projectId === "string" &&
      typeof value.source === "string" &&
      typeof value.hash === "string";
  if (!valid)
    throw new Error(`Worker host protocol v1: invalid ${action} response.`);
}
function createWorkerHost(expectedHostId?: string) {
  const scope = expectedHostId === undefined ? {} : { expectedHostId };
  return {
    async request<K extends keyof ActionMap>(
      action: K,
      input: ActionMap[K][0],
    ): Promise<ActionMap[K][1]> {
      const result: unknown = await invoke("worker_host_request", {
        action,
        input,
        ...scope,
      });
      validate(action, result);
      return result as ActionMap[K][1];
    },
    assign(assignment: Assignment): Promise<void> {
      return invoke("worker_host_assign", { assignment, ...scope });
    },
    installBackground(): Promise<{
      running: boolean;
      processId: number;
      backgroundRegistered: boolean;
    }> {
      return invoke("worker_host_background_install", scope);
    },
    async assignments(): Promise<Assignments> {
      const value: unknown = await invoke("worker_host_assignments", scope);
      if (
        !object(value) ||
        !Array.isArray(value.accounts) ||
        !value.accounts.every(
          (account) =>
            object(account) &&
            typeof account.provider === "string" &&
            typeof account.accountId === "string",
        ) ||
        !object(value.workspaces) ||
        !Object.values(value.workspaces).every(
          (path) => typeof path === "string",
        ) ||
        !object(value.grants) ||
        !Object.values(value.grants).every(
          (grants) =>
            Array.isArray(grants) &&
            grants.every((grant) => typeof grant === "string"),
        ) ||
        !Array.isArray(value.secretAssignments) ||
        !value.secretAssignments.every((slot) => typeof slot === "string")
      )
        throw new Error(
          "Worker host protocol v1: invalid assignments response.",
        );
      return value as Assignments;
    },
    storeSecret(input: {
      integrationId: string;
      accountId: string;
      secretRef: string;
      secret: string;
    }): Promise<void> {
      return invoke("worker_host_store_secret", { input, ...scope });
    },
    async capability<K extends keyof CapabilityMap>(
      action: K,
      input: CapabilityMap[K][0],
    ): Promise<CapabilityMap[K][1]> {
      const result: unknown = await invoke("worker_host_request", {
        action: `capabilities.${action}`,
        input,
        ...scope,
      });
      validate(`capabilities.${action}`, result);
      return result as CapabilityMap[K][1];
    },
  };
}

export const workerHost = createWorkerHost();
export type WorkerHostClient = typeof workerHost;
export function scopedWorkerHost(hostId: string | null): WorkerHostClient {
  return createWorkerHost(hostId ?? "local");
}
