#!/usr/bin/env -S npx tsx
// Run the DADI mapping agent (Mastra) on a site:
//   agent <url> --task "what the person does there" [--actions "a,b"] [--verify] [--allow-writes]
//         [--decider auto|openai|jev|rules] [--registry f] [--max-steps 30]
//   agent <url> --workflow ...        the fixed workflow (explore -> map -> validate -> verify), no language model
// Brain: DADI_AGENT_MODEL (default openai/gpt-6.2-sol) at DADI_AGENT_EFFORT (default medium). Keys in .env.
// --allow-writes only on test sites: it lets the explorer and verify submit forms that change data.
import { readFileSync } from "node:fs";
import { loadEnv } from "../core/envfile.js";
import { parseArgs, str } from "./args.js";

loadEnv(); // before importing the agent: the model and keys come from the environment
const { RequestContext } = await import("@mastra/core/request-context");
const { mastra } = await import("../mastra/index.js");
const { AGENT_MODEL, AGENT_EFFORT } = await import("../mastra/agent.js");

const { opts, pos } = parseArgs(process.argv.slice(2), ["verify", "allowWrites", "workflow", "headed"]);
const url = pos[0];
if (!url) {
  console.error(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 8).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(2);
}
const task = str(opts.task) || (str(opts.taskFile) ? readFileSync(str(opts.taskFile)!, "utf8") : "");
const actions = (str(opts.actions) || "").split(",").map((x) => x.trim()).filter(Boolean);
const decider = str(opts.decider) as any;

if (opts.workflow) {
  const run = await mastra.getWorkflow("mapSiteWorkflow").createRun();
  const res = await run.start({ inputData: { url, task: task || undefined, businessActions: actions.length ? actions : undefined, decider,
    maxPages: opts.maxPages ? Number(opts.maxPages) : undefined, loginUrl: str(opts.loginUrl), registry: str(opts.registry),
    allowWrites: !!opts.allowWrites, verify: !!opts.verify, outDir: str(opts.out) } });
  if (res.status !== "success") {
    console.error(`workflow ${res.status}:`, (res as any).error?.message || JSON.stringify(res).slice(0, 2000));
    process.exit(1);
  }
  console.log(JSON.stringify(res.result, null, 2));
  process.exit(0);
}

if (AGENT_MODEL.startsWith("openai/") && !process.env.OPENAI_API_KEY) {
  console.error("OPENAI_API_KEY is missing: put it in mapping-agent/.env (see .env.example) or run with --workflow (no language model).");
  process.exit(2);
}
const rc = new RequestContext();
rc.set("allowWrites", !!opts.allowWrites);
if (decider) rc.set("decider", decider);
if (str(opts.registry)) rc.set("registry", str(opts.registry));

const prompt = [`Site: ${url}`, `Task: ${task || "(none given: map the main business actions you find)"}`,
  actions.length ? `Business actions the person named: ${actions.join("; ")}` : "",
  `Writes on this site: ${opts.allowWrites ? "allowed (test site)" : "NOT allowed"}`,
  `Verification requested: ${opts.verify ? "yes" : "no"}`,
  opts.maxPages ? `Start with maxPages ${opts.maxPages}.` : "", str(opts.loginUrl) ? `Login page: ${str(opts.loginUrl)}` : "",
  str(opts.out) ? `Use run folder ${str(opts.out)} for the first pass.` : ""].filter(Boolean).join("\n");

console.error(`mapping agent: ${AGENT_MODEL} (reasoning effort ${AGENT_EFFORT})`);
const agent = mastra.getAgent("mappingAgent");
const out = await agent.generate(prompt, {
  maxSteps: opts.maxSteps ? Number(opts.maxSteps) : 30,
  requestContext: rc,
  onStepFinish: ({ toolCalls }: any) => {
    for (const c of toolCalls || []) {
      const p = c.payload || c;
      console.error(`  -> ${p.toolName} ${JSON.stringify(p.args ?? p.input ?? {}).slice(0, 300)}`);
    }
  },
});
console.log(out.text);
