// Stable business action ids (act_N) and their revisions, kept across mapping runs.
//
// The builder looks an action up by (actionId, revision):
// - actionId names the business action ("change guide status" on this portal), never the implementation: it stays the
//   same when the portal's URLs, buttons or tokens change. Caller inputs and the account are never part of it.
// - revision goes up by one each time the mapping of that action changes (other requests, other bindings).
// - A different business action gets a new actionId.
// Matching, always within the same site: 1) same business name and verb (when the name is a business action);
// 2) same request signature and verb. Otherwise it is a new business action: the next act_N.
// A form the explorer saw and did not submit has the generic verb "write": it matches the same request once a later run
// executes it (create/update/delete), so seeing a form and then submitting it never makes two ids.
// The registry file is shared with the Python version (same format, same fingerprints).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./envfile.js";
import { asciiFold, pyCmp, pyDumps, sha1, urlsplit } from "./py.js";
import { templatePath } from "./universal.js";

export const DEFAULT_PATH = process.env.DADI_REGISTRY || join(ROOT, "..", "mapping", "action_registry.json");

export const normName = (name: unknown) =>
  asciiFold(name).toLowerCase().replace(/^(intent|intencion):\s*/, "").replace(/[^a-z0-9]+/g, " ").trim();

export const fingerprint = (obj: unknown) => sha1(pyDumps(obj, { sortKeys: true, ensureAscii: true })).slice(0, 16);

function constOf(f: any) {
  const v = f.kind === "constant" ? f.sample : undefined;
  if (v !== undefined && v !== null && ["string", "number", "boolean"].includes(typeof v) && String(v).length <= 40 && !String(v).startsWith("<opaque")) return v;
  return null;
}

/** What the revision follows: the mapping's structure, not the run's values, ids, timings, labels or probabilities. */
export function actionShape(verb: string, steps: any[]) {
  return {
    verb,
    steps: steps.map((st) => ({
      method: st.method ?? null, path: st.path_template ?? null, query: [...(st.query || [])].sort(pyCmp),
      content_type: (st.content_type || "").split(";")[0].trim().toLowerCase() || null, body_kind: st.body_kind ?? null,
      page: st.page ? templatePath(urlsplit(st.page).path) : null,
      fields: Object.entries(st.fields || {}).filter(([, f]: any) => f.kind !== "timestamp")
        .map(([k, f]: any) => [k, f.kind ?? null, f.source ?? null, f.origin ?? null, constOf(f)]).sort(pyCmp),
    })),
  };
}

export function formShape(form: any) {
  return { method: (form.method || "GET").toUpperCase(), action: templatePath(urlsplit(form.action || "").path), effect: form.effect ?? null,
    fields: (form.fields || []).filter((x: any) => x.name).map((x: any) => [x.name, x.type ?? null]).sort(pyCmp) };
}

export type Registry = { format: string; next_id: number; actions: Record<string, any>; _path?: string };

export function load(path?: string): Registry {
  const p = path || process.env.DADI_REGISTRY || DEFAULT_PATH;
  const reg: Registry = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : { format: "dadi.action_registry/1", next_id: 1, actions: {} };
  reg._path = p;
  return reg;
}

export function save(reg: Registry): string {
  const p = reg._path!;
  const { _path, ...rest } = reg;
  writeFileSync(p, JSON.stringify(rest, null, 1) + "\n");
  return p;
}

export type Item = { name: string; verb: string; named: boolean; signature: string; fingerprint: string };

const WRITES = ["create", "update", "delete", "write"];
/** The portal a site names, as a store key ("127.0.0.1:8770" and "127.0.0.1-8770" are one portal). */
export const siteKey = (site: string) => String(site).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|-+$/g, "").slice(0, 81) || "portal";
/** Same verb, or a not-yet-submitted form ("write") and the executed write it turns into. */
export const verbMatches = (a: string, b: string) => a === b || ((a === "write" || b === "write") && WRITES.includes(a) && WRITES.includes(b));
const sigKey = (s: string) => String(s).replace(/__(create|update|delete|write)_/, "__write_");
const sigMatches = (a: string, b: string, generic: boolean) => a === b || (generic && sigKey(a) === sigKey(b));

/** Returns [{action_id, revision, change}] with change in new | same | revised. */
export function assign(reg: Registry, site: string, items: Item[], run: string | null = null) {
  const claimed = new Set<string>();
  const out: { action_id: string; revision: number; change: string }[] = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const it of items) {
    const site_ = siteKey(site);
    const cands = Object.values(reg.actions).filter((e: any) => siteKey(e.site) === site_ && verbMatches(e.verb, it.verb) && !claimed.has(e.action_id));
    const nm = normName(it.name);
    let match: any = null;
    if (it.named) match = cands.find((e: any) => e.verb === it.verb && e.names.includes(nm)) || null;
    if (!match) match = cands.find((e: any) => e.verb === it.verb && e.signatures.includes(it.signature)) || null;
    if (!match) match = cands.find((e: any) => e.verb !== it.verb && e.signatures.some((s: string) => sigMatches(s, it.signature, true))) || null;
    let change: string;
    if (!match) {
      const aid = `act_${reg.next_id}`;
      reg.next_id += 1;
      match = reg.actions[aid] = { action_id: aid, site, verb: it.verb, name: it.name, names: [], signatures: [], revision: 1,
        fingerprint: it.fingerprint, history: [{ revision: 1, fingerprint: it.fingerprint, mapped_at: today, run }] };
      change = "new";
    } else if (match.fingerprint !== it.fingerprint) {
      match.revision += 1;
      match.fingerprint = it.fingerprint;
      match.history.push({ revision: match.revision, fingerprint: it.fingerprint, mapped_at: today, run });
      change = "revised";
    } else change = "same";
    if (match.verb === "write" && it.verb !== "write") match.verb = it.verb; // the form was submitted: its verb is now known
    if (it.named) {
      if (!match.names.includes(nm)) match.names.push(nm);
      match.name = it.name;
    }
    if (!match.signatures.includes(it.signature)) match.signatures.push(it.signature);
    claimed.add(match.action_id);
    out.push({ action_id: match.action_id, revision: match.revision, change });
  }
  return out;
}
