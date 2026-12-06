// Enforcement demo (spec: "temporarily substitute Save Draft for Submit, show which required check fails, restore the correct
// binding, and show the suite passing"). It edits the fixture's Submit template so that it sends action=save, then:
//   1. runs the Submit acceptance check once and prints the check that fails (expected vs observed),
//   2. runs the mandatory suite and lists the failing tests,
//   3. restores the template byte for byte (always, even on a crash) and runs both again: the check is complete, the suite passes.
// Exit code 0 only if the swap was caught AND the restored suite passes, so CI can run it as a check on the suite itself.
//   npm run demo:enforcement [-- --write]    --write saves the transcript to examples/handoff/enforcement-demo.txt
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/core/envfile.js";
import { sha256 } from "../src/handoff/hash.js";
import { describe } from "../src/handoff/gate.js";
import { MappingStore } from "../src/handoff/store.js";
import * as F from "../test/fixtures/draft-submit/mapping.js";
import { startPortal } from "../test/fixtures/draft-submit/portal.js";

const lines: string[] = [];
const log = (s = "") => { lines.push(s); console.log(s); };
const original = readFileSync(F.TEMPLATES_FILE, "utf8");
const originalHash = sha256(original);

async function submitCheck(label: string) {
  const portal = await startPortal();
  const dir = mkdtempSync(join(tmpdir(), "dadi-demo-"));
  try {
    const store = new MappingStore(join(dir, "store"), join(dir, "registry.json"));
    const t = F.putTemplates(store, portal.baseUrl);
    const ev = store.putEvidence(F.evidence("t1", "a clerk submits record A", F.FACTS.submitA));
    const p = F.submitProposal(t, { evidence: [ev], ac: F.acceptanceCase({ assertions: F.ASSERT.full, source: [ev], contrast: { name: "save draft", binding: F.binding(t.openForm, t.saveDraft) } }) });
    const r = store.submit(p, "direct");
    if (r.status !== "accepted") throw new Error(JSON.stringify(r));
    const rec = await store.verify(r.portalRef, r.actionId, r.revision, F.env(portal));
    const h = store.getMapping(r.portalRef, r.actionId, r.revision);
    const sent = JSON.parse(readFileSync(F.TEMPLATES_FILE, "utf8")).submit.body.action;
    log(`[${label}] "submit form" ${r.actionId} r${r.revision}: step 1 posts action=${sent}`);
    log(`  verification ${rec.id}: decision ${rec.decision} -> assessment ${h.assessment.status}`);
    for (const o of rec.candidate.observations) {
      log(`  ${o.passed ? "PASS" : "FAIL"} ${describe(o.assertion, p.evidence.acceptanceCase!.input)}${o.passed ? "" : `\n       expected ${JSON.stringify(o.expected)}\n       observed ${JSON.stringify(o.observed)}`}`);
    }
    for (const c of rec.contrast) log(`  contrast "${c.name}": passes the same check = ${c.passedSameCheck}`);
    return h.assessment.status;
  } finally {
    await portal.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function suite(label: string) {
  const r = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-reporter=spec", "test/handoff.test.ts"], { cwd: ROOT, encoding: "utf8" });
  const out = (r.stdout || "") + (r.stderr || "");
  const pass = /ℹ pass (\d+)/.exec(out)?.[1] ?? "?";
  const fail = /ℹ fail (\d+)/.exec(out)?.[1] ?? "?";
  const failing = [...new Set(out.split("\n").filter((l) => /^\s*✖ \d+\./.test(l)).map((l) => l.trim().replace(/ \([\d.]+m?s\)$/, "")))];
  log(`[${label}] npm run test:handoff -> ${pass} pass, ${fail} fail (exit ${r.status})`);
  for (const f of failing) log(`  ${f}`);
  return r.status === 0;
}

let caught = false, restoredOk = false;
try {
  log("== 1. Swap: the Submit template now sends action=save (Save Draft) ==");
  const spec = JSON.parse(original);
  spec.submit.body.action = "save";
  writeFileSync(F.TEMPLATES_FILE, JSON.stringify(spec, null, 2) + "\n");
  const swappedStatus = await submitCheck("swapped");
  const swappedSuite = suite("swapped");
  caught = swappedStatus === "contradicted" && !swappedSuite;
} finally {
  writeFileSync(F.TEMPLATES_FILE, original);
  log(`\n== 2. Restore: templates.json is back (sha256 matches the original: ${sha256(readFileSync(F.TEMPLATES_FILE, "utf8")) === originalHash}) ==`);
}
const restoredStatus = await submitCheck("restored");
restoredOk = restoredStatus === "complete" && suite("restored");
log(`\n== Result: swap caught = ${caught}; restored suite green = ${restoredOk} ==`);
if (process.argv.includes("--write")) {
  writeFileSync(join(ROOT, "examples", "handoff", "enforcement-demo.txt"),
    lines.join("\n").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>").replace(/ver_[0-9a-f]{16}/g, "ver_<id>") + "\n");
}
process.exitCode = caught && restoredOk ? 0 : 1;
