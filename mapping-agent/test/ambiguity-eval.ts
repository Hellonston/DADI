// Held-out evaluation of ambiguity detection, separate from the mandatory suite and from the gate.
//   npm run test:ambiguity              rules + a confidently wrong stub (deterministic, runs in CI)
//   npm run test:ambiguity -- --model   adds the OpenAI Decisions API (needs OPENAI_API_KEY; not in CI)
//   --out <file.json>                   also writes the per-detector report (rows, missed ambiguities, unnecessary questions)
// Missed ambiguities (a question was needed and not asked) and unnecessary questions are reported separately.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, loadEnv } from "../src/core/envfile.js";
import { decisionsDetector, evaluate, rulesDetector, stubConfidentDetector, type AmbiguityCase } from "../src/handoff/ambiguity.js";

loadEnv();
const cases: AmbiguityCase[] = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "ambiguity", "heldout.json"), "utf8"));
const detectors = [rulesDetector, stubConfidentDetector];
if (process.argv.includes("--model")) {
  if (!process.env.OPENAI_API_KEY) { console.error("--model needs OPENAI_API_KEY"); process.exit(2); }
  detectors.push(decisionsDetector);
}
let fail = false;
const reports: unknown[] = [];
for (const d of detectors) {
  const r = await evaluate(cases, d);
  reports.push(r);
  console.log(`${r.detector}: accuracy ${r.accuracy} on ${r.cases} held-out cases | missed ambiguities ${r.missedAmbiguities.length} ` +
    `[${r.missedAmbiguities.join(", ")}] | unnecessary questions ${r.unnecessaryQuestions.length} [${r.unnecessaryQuestions.join(", ")}]`);
  if (d === rulesDetector && (r.missedAmbiguities.length || r.unnecessaryQuestions.length)) fail = true; // the rules are the regression baseline
}
const out = process.argv.indexOf("--out");
if (out > 0 && process.argv[out + 1]) writeFileSync(process.argv[out + 1], JSON.stringify({ heldOutCases: cases.length, reports }, null, 2) + "\n");
console.log("The gate never reads these answers: a model's view cannot override a failed acceptance check.");
process.exitCode = fail ? 1 : 0;
