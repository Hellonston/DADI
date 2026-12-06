const reject = (message, code = "forbidden_project") => { throw Object.assign(new Error(message), { code }); };

export function mobileSchedules({ platform, scheduler, projects, now = Date.now }) {
  const owned = (schedule) => {
    if (!schedule || schedule.userId !== "local" || !schedule.workerId) reject("Personal-agent schedule was not found.", "not_found");
    platform.runtime.view({ userId: "local", workerId: schedule.workerId });
    return schedule;
  };
  return async (action, input, requestId) => {
    if (action === "list") return scheduler.listSchedules().filter((schedule) => {
      try { owned(schedule); return true; } catch { return false; }
    });
    if (action === "save") {
      const previous = scheduler.getSchedule(input.id);
      if (previous) owned(previous);
      const worker = platform.runtime.view({ userId: "local", workerId: input.workerId }).worker;
      const project = projects().find((entry) => entry.id === input.projectId);
      if (!project?.path) reject("Choose an available project.");
      return scheduler.upsertSchedule({
        ...input, userId: "local", cwd: project.path, harness: worker.provider, model: worker.model,
        modelSettings: {}, runtimeMode: "full-access", triggerKind: "time", triggerEvent: "",
        scheduleKind: "daily", minute: 0, time: "09:00", dayOfWeek: 1,
        missedRunGraceMinutes: 360, nextRunAt: now() + 60000, concurrencyKey: worker.id,
      });
    }
    owned(scheduler.getSchedule(input.id));
    const operations = { pause: "pauseSchedule", resume: "resumeSchedule", remove: "deleteSchedule", run: "runNow" };
    return scheduler[operations[action]](input.id, action === "run" ? requestId : undefined);
  };
}
