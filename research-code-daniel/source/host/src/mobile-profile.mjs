const denied = (message) => Object.assign(new Error(message), { code: "forbidden_project" });

export async function saveMobileProfile({ platform, catalog, owner, projects, providerModels }, input, requestId) {
  const { config, catalogWrite } = input;
  if (providerModels) {
    for (const target of [config, ...(config.fallbackTargets ?? [])].filter(target => target.provider === "codex")) await providerModels.require(target);
  }
  const assignments = await owner("assignments", {});
  const path = input.projectId
    ? projects().find((project) => project.id === input.projectId)?.path
    : assignments.workspaces[input.workerId];
  if (input.projectId && !path) throw denied("Choose an available project workspace.");
  const skills = catalog.list({ userId: "local", kind: "skill" });
  const integrations = await catalog.listIntegrations({ userId: "local" });
  for (const ref of config.skills ?? []) {
    if (!skills.some((item) => item.id === ref.id && item.revision === ref.revision && item.projectId)) {
      throw denied(`Skill ${ref.id} has no authorized project.`);
    }
  }
  for (const ref of config.integrations ?? []) {
    if (!integrations.some((item) => item.id === ref.id && item.revision === ref.revision)) {
      throw denied(`Integration ${ref.id} is unavailable.`);
    }
  }
  if (input.workerId) platform.runtime.view({ userId: "local", workerId: input.workerId });
  for (const target of [config, ...(config.fallbackTargets ?? [])]) {
    await owner("assign", { kind: "account", provider: target.provider, accountId: target.accountId, enabled: true });
  }
  const worker = platform.runtime[input.workerId ? "configure" : "create"]({
    userId: "local", requestId, ...(input.workerId ? { workerId: input.workerId } : {}), config,
  });
  try {
    if (path) await owner("assign", { kind: "workspace", workerId: worker.id, path, enabled: true });
    for (const ref of worker.skills) {
      const skill = skills.find((item) => item.id === ref.id && item.revision === ref.revision);
      catalog.assignSkill({ userId: "local", workerId: worker.id, requestId: `${requestId}:skill:${ref.id}`, ...ref, projectId: skill.projectId });
    }
    const previous = await owner("assignments", {});
    for (const slot of previous.secretAssignments.filter((value) => value.startsWith(`${worker.id}:`))) {
      const [workerId, integrationId, accountId, secretRef] = slot.split(":");
      const selected = integrations.find((item) => worker.integrations.some((ref) => ref.id === item.id && ref.revision === item.revision) && item.id === integrationId);
      if (selected?.auth?.vaultRef !== secretRef) {
        await owner("assign", { kind: "secret", workerId, integrationId, accountId, secretRef, enabled: false });
      }
    }
    const capabilities = worker.integrations.flatMap((ref) => {
      const item = integrations.find((entry) => entry.id === ref.id && entry.revision === ref.revision);
      return (item.capabilities ?? []).map((capability) => `${ref.id}@${ref.revision}:${capability}`);
    });
    const grants = [...new Set([
      ...(previous.grants[worker.id] ?? []).filter((grant) => !grant.includes("@") && grant !== "catalog.write"),
      "broker", "browser", ...(catalogWrite ? ["catalog.write"] : []), ...capabilities,
    ])];
    await owner("assign", { kind: "grants", workerId: worker.id, grants });
    const readback = await owner("assignments", {});
    if ((path && readback.workspaces[worker.id] !== path) || grants.some((grant) => !readback.grants[worker.id]?.includes(grant)) || (!catalogWrite && readback.grants[worker.id]?.includes("catalog.write"))) {
      throw new Error("Agent setup did not match its saved assignments.");
    }
    return { worker: platform.runtime.view({ userId: "local", workerId: worker.id }).worker, complete: true };
  } catch {
    return { worker, complete: false, error: "The agent was saved, but setup is incomplete. Review its workspace and capabilities before sending a message." };
  }
}
