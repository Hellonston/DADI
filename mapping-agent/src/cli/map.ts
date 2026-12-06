#!/usr/bin/env -S npx tsx
// Map one capture folder (network.har [+ actions.jsonl, forms.json]) -> mapping.json, replay.json,
// integration_definition.json, handoff.json. Same flags as the Python mapper.py.
//   tsx src/cli/map.ts capture/ --task-file task.md --actions "a,b" [--decider auto|openai|jev|rules] [--registry f]
import { loadEnv } from "../core/envfile.js";
import { runPipeline } from "../core/pipeline.js";
import { parseArgs, str } from "./args.js";

const { opts, pos } = parseArgs(process.argv.slice(2), ["quiet", "noJev"]);
if (!pos[0]) {
  console.error("usage: map <capture_dir> [--task text | --task-file f] [--actions a,b] [--site host] [--decider auto|openai|jev|rules] [--registry f] [--quiet]");
  process.exit(2);
}
loadEnv();
await runPipeline({
  captureDir: pos[0], task: str(opts.task) || str(opts.tarea), taskFile: str(opts.taskFile) || str(opts.tareaFile),
  actions: str(opts.actions) || str(opts.acciones), site: str(opts.site),
  decider: opts.noJev ? "rules" : str(opts.decider), registry: str(opts.registry), quiet: !!opts.quiet,
  dump: str(opts.dumpDecisions) || str(opts.dumpJev),
  windowMs: opts.windowMs ? Number(opts.windowMs) : undefined, minCritical: opts.minCritical ? Number(opts.minCritical) : undefined,
  workers: opts.workers ? Number(opts.workers) : undefined,
});
