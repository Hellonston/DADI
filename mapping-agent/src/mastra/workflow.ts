// Workflow "map-site": the fixed path from a link to the builder handoff, without a language model.
// explore -> map (Decisions API per request) -> definition + handoff + validation -> optional verify.
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import { runPipeline } from "../core/pipeline.js";
import { runDirFor } from "../core/runs.js";
import { validateDefinition } from "../core/validate.js";
import { explore } from "../explore/explore.js";
import { install, verify } from "../runner/runner.js";

const say = (m: string) => process.stderr.write(m + "\n");
const Input = z.object({
  url: z.string(),
  task: z.string().optional(),
  businessActions: z.array(z.string()).optional(),
  maxPages: z.number().int().optional(),
  loginUrl: z.string().optional(),
  decider: z.enum(["auto", "openai", "jev", "rules"]).optional(),
  registry: z.string().optional(),
  allowWrites: z.boolean().optional(),
  verify: z.boolean().optional(),
  outDir: z.string().optional(),
});
type In = z.infer<typeof Input>;
const Explored = Input.extend({ runDir: z.string(), pages: z.number(), forms: z.number() });
const Mapped = Explored.extend({
  actions: z.array(z.any()), operations: z.number(), valid: z.boolean().nullable(), validation: z.string(), decider: z.string(),
});
const Output = Mapped.extend({ verification: z.any().nullable() });

const exploreStep = createStep({
  id: "explore",
  inputSchema: Input,
  outputSchema: Explored,
  execute: async ({ inputData: i }) => {
    const runDir = i.outDir || runDirFor(i.url);
    const r = await explore({ url: i.url, outDir: runDir, maxPages: i.maxPages, loginUrl: i.loginUrl, task: i.task, allowWrites: i.allowWrites, log: say });
    return { ...i, runDir, pages: r.pages, forms: r.forms };
  },
});

const mapStep = createStep({
  id: "map",
  inputSchema: Explored,
  outputSchema: Mapped,
  execute: async ({ inputData: i }) => {
    const r = await runPipeline({ captureDir: i.runDir, task: i.task, actions: i.businessActions, decider: i.decider, registry: i.registry, quiet: true, log: say });
    const v = await validateDefinition(r.definition);
    const actions = (r.handoff?.actions || []).map((a: any) => ({ action_id: a.action_id, revision: a.revision, name: a.meaning?.name,
      effect: a.meaning?.effect, status: a.status, gaps: a.gaps || [] }));
    return { ...i, actions, operations: r.definition ? Object.keys(r.definition.operations).length : 0, valid: v.valid, validation: v.message,
      decider: r.decider };
  },
});

const verifyStep = createStep({
  id: "verify",
  inputSchema: Mapped,
  outputSchema: Output,
  execute: async ({ inputData: i }) => {
    if (!i.verify || !i.operations) return { ...i, verification: null };
    const inst = install(i.runDir);
    const { summary, ok } = await verify(inst.installed, { allowWrites: !!i.allowWrites });
    return { ...i, verification: { ok, verified: summary.verified, total: summary.total,
      operations: Object.fromEntries(Object.entries<any>(summary.operations).map(([k, v]) => [k, v.status])) } };
  },
});

export const mapSiteWorkflow = createWorkflow({ id: "map-site", inputSchema: Input, outputSchema: Output })
  .then(exploreStep)
  .then(mapStep)
  .then(verifyStep)
  .commit();

export type MapSiteInput = In;
