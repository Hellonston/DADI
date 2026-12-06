#!/usr/bin/env -S npx tsx
// Compares decisions_per_request.json (mapping output) with labels.json (ground truth): precision and recall of "critical".
//   evaluate <run_dir>/decisions_per_request.json ../mapping/dataset/labels.json
// Requests the mapper dropped in the deterministic filter count as "not critical".
// With mapping.json next to the decisions, it also reports catalog coverage: every critical route (path template) must reach
// an action of the catalog; a critical route no action carries is LOST. Works without labels.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const [predFile, goldFile] = process.argv.slice(2);
const mappingFile = predFile ? join(dirname(resolve(predFile)), "mapping.json") : "";
if (!predFile || (!goldFile && !existsSync(mappingFile))) {
  console.error("usage: evaluate <decisions_per_request.json> [labels.json] (without labels, mapping.json must be next to it)");
  process.exit(2);
}
const predRows: any[] = JSON.parse(readFileSync(predFile, "utf8"));

function coverage(mapping: any) {
  const paths = new Set<string>(), redirects = new Set<string>();
  for (const act of Object.values<any>(mapping.actions || {})) {
    for (const st of act.steps || []) {
      paths.add(st.path_template);
      if (st.response?.location) redirects.add(new URL(st.response.location, "http://x").pathname);
    }
  }
  const covered = (path: string) => {
    const re = new RegExp("^" + path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\{[^/]*?\\\}/g, "[^/]+") + "$");
    return paths.has(path) || [...redirects].some((r) => re.test(r));
  };
  const crit = predRows.filter((r) => r.critical && r.role !== "auth" && r.path_template);
  const lost = new Map<string, any[]>();
  for (const r of crit) if (!covered(r.path_template)) (lost.get(r.path_template) || lost.set(r.path_template, []).get(r.path_template)!).push(r);
  const total = new Set(crit.map((r) => r.path_template)).size;
  console.log(`catalog coverage ${total - lost.size}/${total} critical routes reach an action`);
  for (const [path, rs] of lost) console.log(`- LOST ROUTE: ${path} (${rs.length} critical request(s), business_action=${rs[0].business_action ?? "None"})`);
}

if (!goldFile) {
  coverage(JSON.parse(readFileSync(mappingFile, "utf8")));
  process.exit(0);
}
const pred = new Map<number, any>(predRows.map((r) => [r.index, r]));
const gf = JSON.parse(readFileSync(goldFile, "utf8"));
const gold: any[] = gf.labels || gf.etiquetas;
let tp = 0, fp = 0, fn = 0, tn = 0;
const errors: [string, any, any][] = [];
for (const g of gold) {
  const p = pred.get(g.index) || { critical: false, role: "filtered" };
  if (g.critical && p.critical) tp++;
  else if (!g.critical && p.critical) { fp++; errors.push(["FALSE POSITIVE", g, p]); }
  else if (g.critical && !p.critical) { fn++; errors.push(["MISSED", g, p]); }
  else tn++;
}
const prec = tp + fp ? tp / (tp + fp) : 0, rec = tp + fn ? tp / (tp + fn) : 0;
console.log(`${gold.length} requests | actually critical ${tp + fn} | predicted ${tp + fp}`);
console.log(`precision ${prec.toFixed(2)}  recall ${rec.toFixed(2)}  (tp=${tp} fp=${fp} fn=${fn} tn=${tn})`);
for (const [kind, g, p] of errors) console.log(`- ${kind}: #${g.index} ${g.method} ${String(g.url).slice(-55)} | real=${g.role}/${g.business_action} pred=${p.role}`);
if (existsSync(mappingFile)) coverage(JSON.parse(readFileSync(mappingFile, "utf8")));
