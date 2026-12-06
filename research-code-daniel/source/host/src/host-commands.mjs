import { skillCreationTask } from "./capabilities/skill-session.mjs";
import { HOST_COMMANDS, hostCommand } from "../../protocol/src/host-commands.mjs";
import { validateJsonSchema } from "../../protocol/src/schema.mjs";
import { invalid } from "./workers/validation.mjs";
import { workerDiscovery } from "./workers/runtime.mjs";
import { ownerRequest } from "./workers/owner-cli.mjs";
import { pairingPresentation, pairedDevices } from "./host-management.mjs";
import { realpath } from "node:fs/promises";

export function createHostCommands({ context, catalog, browserOwner, owner }) {
  return async ({ domain, action, input }, { mutating, requestKey }) => {
    const descriptor = hostCommand(domain, action);
    if (!descriptor || descriptor.mutating !== mutating) throw invalid("Unknown host command", "forbidden_method");
    if (validateJsonSchema(input, descriptor.input).length) throw invalid("Invalid host command input");
    let value;
    const identity = { ...input, userId: "local" };
    switch (domain) {
      case "presentation": value = action === "get" ? { presentation: context.presentation.get() } : { presentation: context.presentation.update(input) }; break;
      case "host":
        if (action === "status") value = context.status();
        else if (action === "devices") value = pairedDevices(context);
        else if (action === "pair") value = await pairingPresentation(context, input, requestKey);
        else value = { device: await context.revokeDevice(input.deviceId) };
        break;
      case "owner": value = owner ? await owner.request(action, input) : await ownerRequest(context.home, action, input); break;
      case "worker":
        if (action === "discovery") value = workerDiscovery;
        else if (action === "create" && input.projectId) {
          const project = context.state.projects.find(project => project.id === input.projectId);
          if (!project?.path) throw invalid("Choose an existing host project", "not_found");
          const cwd = await realpath(project.path);
          const { projectId, ...creation } = identity;
          value = context.workerPlatform.runtime.create(creation, { projectId, cwd });
        }
        else {
          value = context.workerPlatform.runtime[action](identity);
          if (["submit", "retry", "pause"].includes(action)) void context.workerPlatform.drain().catch(() => {});
        }
        break;
      case "integrations":
        if (!context.integrationConnections) throw invalid("Integration setup is unavailable", "unavailable");
        value = await context.integrationConnections.ownerRequest(action, input, input.requestId ?? requestKey);
        break;
      case "capabilities":
        if (!catalog) throw invalid("Capability catalog unavailable", "unavailable");
        value = action === "discovery"
          ? Object.fromEntries(HOST_COMMANDS.filter(command => command.domain === domain).map(command => [command.action, command.input]))
          : action === "skillCreationTask"
            ? await skillCreationTask({ home: context.home, port: context.status().localAddress?.port }, identity)
            : await catalog[action](identity);
        break;
      case "browser":
        if (!browserOwner) throw invalid("Host browser unavailable", "unavailable");
        value = await browserOwner.request(action, identity);
        break;
      case "scheduler": {
        const scheduler = context.scheduler;
        switch (action) {
          case "list": value = { schedules: scheduler.listSchedules() }; break;
          case "occurrences": value = scheduler.listOccurrences({ limit: 100 }); break;
          case "upsert":
            if (Object.hasOwn(input.schedule, "userId") || !input.schedule.workerId) throw invalid("Choose a host agent. User identity is assigned by Harness.");
            value = { schedule: await scheduler.upsertSchedule({ ...input.schedule, userId: "local" }) }; break;
          case "pause": value = { schedule: await scheduler.pauseSchedule(input.id) }; break;
          case "resume": value = { schedule: await scheduler.resumeSchedule(input.id) }; break;
          case "remove": value = { schedule: await scheduler.deleteSchedule(input.id) }; break;
          case "run": value = { occurrence: await scheduler.runNow(input.id, requestKey) }; break;
        }
        break;
      }
    }
    if (mutating && Buffer.byteLength(JSON.stringify(value)) > 650000) throw invalid("This response exceeds the connection limit. Request fewer records.", "unavailable");
    return { value };
  };
}
