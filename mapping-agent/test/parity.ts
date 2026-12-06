// Parity test: the TypeScript pipeline must produce exactly what the Python mapper produces (mapping.json, replay.json,
// integration_definition.json, handoff.json, decisions_per_request.json and the act_N registry) on the captures in the repo.
// Uses the rules decider (no network). Run: npm test
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "../src/core/envfile.js";
import { runPipeline } from "../src/core/pipeline.js";

const REPO = join(ROOT, "..");
const M = join(REPO, "mapping");
const lastLine = (p: string) => readFileSync(p, "utf8").trim().split("\n").pop()!;
const CASES = [
  { name: "operator", files: [[join(M, "dataset", "operator_workday.har"), "network.har"]], site: "intranet.transportes-ejemplo.cl",
    taskFile: join(M, "dataset", "task_operator.md") },
  { name: "admissions", files: [[join(M, "dataset2", "admissions_workday.har"), "network.har"]], site: "sistemas.centromedico-ejemplo.cl",
    taskFile: join(M, "dataset2", "task_admissions.md") },
  { name: "portal_php", files: [[join(REPO, "connector", "catalog", "portal_php", "network.har"), "network.har"],
    [join(REPO, "connector", "catalog", "portal_php", "forms.json"), "forms.json"]] },
] as { name: string; files: string[][]; site?: string; taskFile?: string }[];
const FILES = ["decisions_per_request.json", "mapping.json", "replay.json", "integration_definition.json", "handoff.json"];

function diff(a: any, b: any, path = "", out: string[] = [], limit = 12): string[] {
  if (out.length >= limit) return out;
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(k in a)) out.push(`${path}/${k}: only in ts`);
      else if (!(k in b)) out.push(`${path}/${k}: only in py`);
      else diff(a[k], b[k], `${path}/${k}`, out, limit);
    }
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}: length py=${a.length} ts=${b.length}`);
    a.slice(0, b.length).forEach((x, i) => diff(x, b[i], `${path}[${i}]`, out, limit));
  } else if (a !== b && !(typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 1e-9)) {
    out.push(`${path}: py=${JSON.stringify(a)?.slice(0, 120)} ts=${JSON.stringify(b)?.slice(0, 120)}`);
  }
  return out;
}

const python = spawnSync("python3", ["--version"]).status === 0;
if (!python) {
  console.log("SKIPPED: python3 is not available, nothing to compare with");
  process.exit(0);
}
const base = join(tmpdir(), `dadi_parity_${process.pid}`);
let failures = 0;
for (const impl of ["py", "ts"]) mkdirSync(join(base, impl), { recursive: true });
for (const c of CASES) {
  if (c.files.some(([src]) => !existsSync(src))) { console.log(`${c.name}: capture missing, skipped`); continue; }
  const task = c.taskFile ? readFileSync(c.taskFile, "utf8") : undefined;
  const actions = c.taskFile ? lastLine(c.taskFile) : undefined;
  for (const impl of ["py", "ts"]) {
    const dir = join(base, impl, c.name);
    mkdirSync(dir, { recursive: true });
    for (const [src, dst] of c.files) copyFileSync(src, join(dir, dst));
    const registry = join(base, impl, "registry.json");
    if (impl === "py") {
      const args = [join(M, "mapper.py"), dir, "--decider", "rules", "--quiet", "--registry", registry];
      if (c.site) args.push("--site", c.site);
      if (c.taskFile) args.push("--task-file", c.taskFile, "--actions", actions!);
      const p = spawnSync("python3", args, { encoding: "utf8", env: { ...process.env, OPENAI_API_KEY: "", OPENROUTER_API_KEY: "" } });
      if (p.status !== 0) { console.log(`${c.name}: python mapper failed\n${p.stderr.slice(-800)}`); failures++; }
    } else {
      await runPipeline({ captureDir: dir, task, actions, site: c.site, decider: "rules", quiet: true, registry, log: () => {} });
    }
  }
  for (const f of FILES) {
    const a = JSON.parse(readFileSync(join(base, "py", c.name, f), "utf8"));
    const b = JSON.parse(readFileSync(join(base, "ts", c.name, f), "utf8"));
    if (f === "mapping.json") { delete a.registry; delete b.registry; }
    const ds = diff(a, b);
    failures += ds.length ? 1 : 0;
    console.log(`${c.name}/${f}: ${ds.length ? `${ds.length}+ differences` : "OK"}`);
    for (const d of ds.slice(0, 6)) console.log("   ", d);
  }
}
const ds = diff(JSON.parse(readFileSync(join(base, "py", "registry.json"), "utf8")), JSON.parse(readFileSync(join(base, "ts", "registry.json"), "utf8")));
failures += ds.length ? 1 : 0;
console.log(`registry: ${ds.length ? ds.slice(0, 6).join("; ") : "OK"}`);
rmSync(base, { recursive: true, force: true });
console.log(failures ? `PARITY FAILED (${failures})` : "PARITY OK");
process.exitCode = failures ? 1 : 0;
