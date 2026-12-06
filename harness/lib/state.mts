import { HarnessError } from "./util.mts";
import type { State } from "./check.mts";

// The test portal's /admin endpoints, read straight from the harness. They bypass the agent and
// the connector on purpose: a write is only proven by the system that stores it.

async function admin(portalUrl: string, path: string, method: "GET" | "POST"): Promise<unknown> {
  try {
    const res = await fetch(`${portalUrl}${path}`, { method, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    throw new HarnessError("infra", `test portal ${method} ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export const resetState = (portalUrl: string) => admin(portalUrl, "/admin/reset", "POST");

export async function readState(portalUrl: string, tables: string[]): Promise<State> {
  const state: State = {};
  for (const t of tables) {
    const rows = await admin(portalUrl, `/admin/${t}.json`, "GET");
    if (!Array.isArray(rows)) throw new HarnessError("infra", `test portal /admin/${t}.json did not return a list`);
    state[t] = rows;
  }
  return state;
}
