// Loads mapping-agent/.env (and ./.env, and ../mapping/.env) into process.env. Variables already set win.
// Format: KEY=value per line; # comments, optional quotes and a leading `export` are accepted.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function loadEnv(paths?: string[]): string[] {
  const loaded: string[] = [];
  const list = paths ?? [join(ROOT, ".env"), join(process.cwd(), ".env"), join(ROOT, "..", "mapping", ".env")];
  for (const p of list) {
    const abs = resolve(p);
    if (!existsSync(abs) || loaded.includes(abs)) continue;
    for (const line of readFileSync(abs, "utf8").split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let v = m[2].trim();
      if (v.length >= 2 && (v[0] === "'" || v[0] === '"') && v[v.length - 1] === v[0]) v = v.slice(1, -1);
      else v = v.replace(/\s+#.*$/, "");
      if (v && !process.env[m[1]]) process.env[m[1]] = v;
    }
    loaded.push(abs);
  }
  return loaded;
}
