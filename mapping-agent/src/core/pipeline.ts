// The whole mapping of one capture folder, as the Python mapper did it: mapping.json, decisions_per_request.json,
// report.md, integration_definition.json, replay.json and handoff.json, with act_N ids from the registry.
import { writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { ROOT } from "./envfile.js";
import * as H from "./handoff.js";
import * as R from "./registry.js";
import { build as buildDefinition } from "./definition.js";
import { mapCapture, report, type MapOptions } from "./mapper.js";

export type PipelineOptions = MapOptions & { registry?: string; quiet?: boolean };

const dump = (p: string, obj: unknown, indent = 2) => writeFileSync(p, JSON.stringify(obj, null, indent));

export async function runPipeline(o: PipelineOptions) {
  const log = o.log || ((m: string) => process.stderr.write(m + "\n"));
  const r = await mapCapture(o);
  const out = r.mapping;
  const od = o.captureDir;
  dump(join(od, "decisions_per_request.json"), r.perRequest, 1);

  // stable business action ids (act_N) and revisions, kept across runs in the registry
  const reg = R.load(o.registry);
  const items: R.Item[] = [], owners: any[] = [];
  for (const [name, act] of Object.entries<any>(out.actions)) {
    if (act.verb === "auth" || !H.operationSteps(act).length) {
      act.action_id = act.revision = null; // login: the connection, not a business action
      continue;
    }
    // a route kept apart from its label's main sequence is found again by its request signature, not by the shared name
    const named = (act.named_by === "business_action" || /^(intent|intenci[oó]n):/i.test(name)) && !act.variant_of;
    items.push({ name, verb: act.verb, named, signature: act.signature, fingerprint: R.fingerprint(R.actionShape(act.verb, H.operationSteps(act))) });
    owners.push(act);
  }
  for (const f of out.unexecuted_forms || []) {
    const label = (f.submits && f.submits.length ? f.submits : [f.id || "submit"])[0];
    items.push({ name: `${label} (${f.page_title ?? "None"})`, verb: f.effect, named: false, signature: f.signature, fingerprint: R.fingerprint(R.formShape(f)) });
    owners.push(f);
  }
  R.assign(reg, r.site, items, r.runName).forEach((a, i) => {
    owners[i].action_id = a.action_id;
    owners[i].revision = a.revision;
    owners[i].registry_change = a.change;
  });
  const regPath = R.save(reg);
  out.registry = relative(join(ROOT, "..", "mapping"), resolve(regPath));
  dump(join(od, "mapping.json"), out);
  const rep = report(out);
  writeFileSync(join(od, "report.md"), rep);
  if (!o.quiet) log(rep);

  let definition: any = null, replay: any = null, handoff: any = null;
  try {
    [definition, replay] = buildDefinition(out);
    dump(join(od, "integration_definition.json"), definition);
    dump(join(od, "replay.json"), replay);
    const ops = Object.values<any>(definition.operations);
    log(`integration_definition.json: ${ops.length} operations (${ops.filter((x) => x.effect === "write").length} write), probe=${definition.probe.operation}`);
    handoff = H.build(out, replay);
    dump(join(od, "handoff.json"), handoff);
    log(`handoff.json: ${handoff.actions.length} actions (${handoff.actions.filter((x: any) => x.status === "partial").length} partial), registry ${out.registry}`);
    if (!o.quiet) log(H.summary(handoff));
  } catch (ex: any) {
    log(String(ex?.message || ex));
  }
  return { mapping: out, definition, replay, handoff, report: rep, perRequest: r.perRequest, decider: r.decider, dir: od };
}
