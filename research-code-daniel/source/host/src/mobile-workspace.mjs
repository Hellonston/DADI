import { WORKSPACE_ACTIONS } from "../../protocol/src/workspace.mjs";
import { validateJsonSchema } from "../../protocol/src/schema.mjs";
import { saveMobileProfile } from "./mobile-profile.mjs";
import { mobileSchedules } from "./mobile-schedules.mjs";

function reject(code, message) { throw Object.assign(new Error(message), { code }); }

export function requireWorkspaceDevice(device) {
  if (!device || device.revokedAt) reject("unauthorized", "This device is no longer paired.");
  if (device.scope?.projects !== undefined && device.scope.projects !== "all") {
    reject("forbidden_project", "Personal Inbox requires access to all projects on this computer.");
  }
}

export function createMobileWorkspace(dependencies) {
  const { platform, catalog, browser, owner } = dependencies;
  const schedules = mobileSchedules(dependencies);
  return {
    async capabilities() {
      return ["personal.inbox.v1", ...(dependencies.providerModels ? ["personal.models.v1"] : []), ...(await dependencies.creator?.available() ? ["creator.workspace.v1"] : [])];
    },
    async request(action, input, requestId) {
      const definition = WORKSPACE_ACTIONS[action];
      if (!definition || validateJsonSchema(input, definition.inputSchema).length) reject("invalid_params", "Invalid personal workspace request.");
      const needsReceipt = ["create", "configure", "submit", "retry", "remove"].includes(action.split(".")[1]);
      const identity = { ...input, userId: "local", ...(needsReceipt ? { requestId } : {}) };
      let value;
      const [group, operation] = action.split(".");
      if (action === "agents.list") {
        value = platform.runtime.list({ userId: "local" }).map((worker) => {
          const view = platform.runtime.view({ userId: "local", workerId: worker.id });
          const last = view.messages.at(-1);
          return { ...worker, ...(last ? { lastMessagePreview: last.content.slice(0, 500), lastMessageAt: last.createdAt } : {}), lastRunState: view.runs.at(-1)?.state ?? "idle" };
        });
      } else if (action === "teams.list") {
        value = platform.teams.list({ userId: "local" }).map((team) => {
          const view = platform.teams.view({ userId: "local", teamId: team.id });
          const last = view.messages.at(-1);
          return { ...team, ...(last ? { lastMessagePreview: last.content.slice(0, 500), lastMessageAt: last.createdAt } : {}), lastRunState: view.turns.at(-1)?.state ?? "idle" };
        });
      } else if (group === "agents") {
        value = ["create", "configure"].includes(operation)
          ? await saveMobileProfile(dependencies, input, requestId)
          : platform.runtime[operation](identity);
      } else if (action === "sessions.create") {
        if (!dependencies.createSession || !dependencies.providerModels) reject("unavailable", "Live model selection is unavailable on this host.");
        await dependencies.providerModels.require(input.target);
        const project = dependencies.projects().find(project => project.id === input.projectId);
        if (!project?.path) reject("not_found", "Choose an available project on this host.");
        value = await dependencies.createSession(project, { ...input, title: input.title || "Codex conversation", requestId });
      } else if (action === "providers.models") {
        if (!dependencies.providerModels) reject("unavailable", "Model discovery is unavailable on this host.");
        value = await dependencies.providerModels.list();
      } else if (group === "providers") {
        if (!dependencies.providerSetup) reject("unavailable", "Provider setup is unavailable on this host.");
        value = await dependencies.providerSetup.request(operation, input);
      } else if (group === "teams") value = platform.teams[operation](identity);
      else if (action === "assignments.read") value = await owner("assignments", {});
      else if (action === "catalog.skills") value = catalog.list({ userId: "local", kind: "skill" });
      else if (group === "integrations") value = await dependencies.integrationRequest(operation, input, requestId);
      else if (action === "catalog.integrations") value = await catalog.listIntegrations({ userId: "local" });
      else if (group === "creator") value = await dependencies.creator.request(operation, input, requestId);
      else if (group === "skills") value = await catalog[operation === "create" ? "createSkill" : "importSkill"]({ ...input, userId: "local", requestId });
      else if (group === "schedules") value = await schedules(operation, input, requestId);
      else if (group === "browser") {
        if (!browser) reject("unavailable", "Browser control is unavailable on this computer.");
        value = await browser.request(operation, { ...input, userId: "local" });
      } else if (action === "credentials.store") {
        const worker = platform.runtime.view({ userId: "local", workerId: input.workerId }).worker;
        const integrations = await catalog.listIntegrations({ userId: "local" });
        const selected = integrations.find((item) => item.id === input.integrationId && worker.integrations.some((ref) => ref.id === item.id && ref.revision === item.revision));
        if (!selected?.auth || selected.auth.vaultRef !== input.secretRef || selected.driver === "native") reject("forbidden_project", "Select an agent integration credential slot.");
        const { workerId, secret, ...slot } = input;
        await owner("storeSecret", { ...slot, secret });
        await owner("assign", { kind: "secret", workerId, ...slot, enabled: true });
        value = { stored: true };
      } else if (action === "background.install") value = await owner("background.install", {});
      else reject("forbidden_method", "Unknown personal workspace operation.");
      if (validateJsonSchema(value, definition.resultSchema).length) reject("unavailable", "The computer returned an invalid personal workspace result.");
      if (["agents.submit", "agents.retry", "agents.pause", "teams.submit", "teams.retry", "teams.pause"].includes(action)) {
        void platform.drain().catch(() => {});
      }
      return { value };
    },
  };
}
