// Where runs go and how a run folder is named: runs/<host_path>_<HHMMSS>, like the Python ./dadi.
import { join } from "node:path";
import { ROOT } from "./envfile.js";

export function runDirFor(url: string, base = process.env.DADI_RUNS || join(ROOT, "runs")) {
  const slug = url.replace(/^https?:\/\//, "").replace(/[^A-Za-z0-9]+/g, "_").slice(0, 40);
  const d = new Date();
  const hms = [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join("");
  return join(base, `${slug}_${hms}`);
}
