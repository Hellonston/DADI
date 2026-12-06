// Canonical JSON (sorted keys) and content hashes: a reference's version is the sha256 of what it points to.
import { createHash } from "node:crypto";

export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}";
}
export const sha256 = (v: unknown) => "sha256:" + createHash("sha256").update(typeof v === "string" ? v : canonical(v)).digest("hex");
export const shortId = (prefix: string, v: unknown) => prefix + sha256(v).slice(7, 23);
