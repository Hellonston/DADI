#!/usr/bin/env -S npx tsx
// Compares decisions_per_request.json (mapping output) with labels.json (ground truth): precision and recall of "critical".
//   evaluate <run_dir>/decisions_per_request.json ../mapping/dataset/labels.json
// Requests the mapper dropped in the deterministic filter count as "not critical".
import { readFileSync } from "node:fs";

const [predFile, goldFile] = process.argv.slice(2);
if (!predFile || !goldFile) {
  console.error("usage: evaluate <decisions_per_request.json> <labels.json>");
  process.exit(2);
}
const pred = new Map<number, any>((JSON.parse(readFileSync(predFile, "utf8")) as any[]).map((r) => [r.index, r]));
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
