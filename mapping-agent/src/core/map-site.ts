// From the link of a legacy site to its map of business actions: explore -> map -> definition/handoff -> validate.
// The deterministic pipeline behind `dadi map <url>` and the Mastra workflow "map-site".
import { explore, type ExploreOptions } from "../explore/explore.js";
import { runPipeline, type PipelineOptions } from "./pipeline.js";
import { runDirFor } from "./runs.js";
import { validateDefinition } from "./validate.js";

export type MapSiteOptions = Omit<ExploreOptions, "outDir"> & Omit<PipelineOptions, "captureDir" | "task"> & { outDir?: string };

export async function mapSite(o: MapSiteOptions) {
  const outDir = o.outDir || runDirFor(o.url);
  const say = o.log || ((m: string) => process.stderr.write(m + "\n"));
  const ex = await explore({ ...o, outDir, log: say });
  const res = await runPipeline({ ...o, captureDir: outDir, task: o.task, log: say });
  const validation = await validateDefinition(res.definition);
  say(validation.message);
  return { outDir, explore: ex, ...res, validation };
}
