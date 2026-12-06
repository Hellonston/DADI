#!/usr/bin/env -S npx tsx
// DADI: from the link of a legacy site to its map of business actions.
//   dadi map <url> [--task "text" | --task-file f] [--actions "a,b,c"] [--decider auto|openai|jev|rules] [--registry f]
//                  [--max-pages 20] [--max-steps N] [--max-seconds N] [--login-url URL] [--allow-writes] [--headed] [--out dir]
//   dadi remap <capture_dir> [same mapping flags]       map a capture again (no browser)
//   dadi capture <url> [--out dir] [--flow flow.js] [--repeat 2] [--headless]   record a person (or a flow) using the site
// Keys and login go in .env (see .env.example) or the shell: OPENAI_API_KEY, OPENROUTER_API_KEY, DADI_USER, DADI_PASS.
import { readFileSync } from "node:fs";
import { loadEnv } from "../core/envfile.js";
import { mapSite } from "../core/map-site.js";
import { runPipeline } from "../core/pipeline.js";
import { runDirFor } from "../core/runs.js";
import { validateDefinition } from "../core/validate.js";
import { capture } from "../explore/capture.js";
import { parseArgs, str } from "./args.js";

const [cmd, ...rest] = process.argv.slice(2);
const { opts, pos } = parseArgs(rest, ["allowWrites", "headed", "headless", "quiet", "noJev", "noDecisionCache"]);
loadEnv(); // .env files; the shell wins
const num = (v: unknown) => (v === undefined || v === true ? undefined : Number(v));
const task = str(opts.task) || str(opts.tarea) || (str(opts.taskFile) || str(opts.tareaFile) ? readFileSync((str(opts.taskFile) || str(opts.tareaFile))!, "utf8") : undefined);
const mapping = {
  actions: str(opts.actions) || str(opts.acciones), site: str(opts.site), decider: opts.noJev ? "rules" : str(opts.decider),
  registry: str(opts.registry), quiet: !!opts.quiet, dump: str(opts.dumpDecisions), workers: num(opts.workers),
  windowMs: num(opts.windowMs), minCritical: num(opts.minCritical),
  noDecisionCache: !!opts.noDecisionCache, decisionCacheDir: str(opts.decisionCacheDir),
};

if (cmd === "map" && pos[0]) {
  const r = await mapSite({ url: pos[0], outDir: str(opts.out), maxPages: num(opts.maxPages), loginUrl: str(opts.loginUrl),
    maxSteps: num(opts.maxSteps), maxSeconds: num(opts.maxSeconds), allowWrites: !!opts.allowWrites, headed: !!opts.headed, task, ...mapping });
  console.log(`Results in ${r.outDir}: handoff.json, integration_definition.json, replay.json, mapping.json, report.md, forms.json, network.har`);
} else if (cmd === "remap" && pos[0]) {
  const r = await runPipeline({ captureDir: pos[0], task, ...mapping });
  console.log((await validateDefinition(r.definition)).message);
} else if (cmd === "capture" && pos[0]) {
  await capture({ url: pos[0], outDir: str(opts.out) || runDirFor(pos[0]), headless: !!opts.headless, flow: str(opts.flow) || str(opts.script),
    repeat: num(opts.repeat) });
} else {
  console.error(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 8).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exitCode = 2;
}
