// Fixture portal "draft-submit": Save Draft and Submit post to the SAME URL, both answer HTTP 200 and both echo the record id
// with the same page. Only Submit creates a submission receipt for that record. "Request close" only acknowledges: it creates an
// "accepted" receipt and the processing never completes. Two tenants share the record id "A". The reset/readback channel
// (/__fixture/*, admin key) is the independent observation source: it reads the portal's own state, not the candidate's response.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { sha256 } from "../../../src/handoff/hash.js";

export const FIXTURE_ID = "draft-submit";
const CODE_VERSION = "draft-submit-portal/1"; // bump when the portal's behavior changes
export const SEEDS: Record<string, any> = {
  default: {
    t1: { A: { status: "draft", notes: "" }, B: { status: "draft", notes: "" } },
    t2: { A: { status: "draft", notes: "" } },
  },
};
export const FIXTURE_VERSION = sha256({ code: CODE_VERSION, seeds: SEEDS });

type State = { records: Record<string, Record<string, Record<string, string>>>; receipts: Record<string, { id: string; recordId: string; receiptType: string; stage: string }[]> };
export type PortalOptions = { password?: string; adminKey?: string; hang?: (path: string) => boolean; down?: boolean; sessionTtlMs?: number; port?: number };

const readBody = (req: IncomingMessage) => new Promise<string>((r) => { let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => r(d)); });

export async function startPortal(o: PortalOptions = {}) {
  const password = o.password || randomBytes(9).toString("hex");
  const adminKey = o.adminKey || randomBytes(9).toString("hex");
  const accounts: Record<string, { password: string; tenants: string[]; home: string; role: string }> = {
    clerk: { password, tenants: ["t1", "t2"], home: "t1", role: "clerk" },
  };
  const sessions = new Map<string, { user: string; csrf: string; at: number }>();
  let state: State = { records: {}, receipts: {} };
  let seq = 0;
  const reset = (seed: string) => {
    const s = SEEDS[seed];
    if (!s) return false;
    state = { records: JSON.parse(JSON.stringify(s)), receipts: Object.fromEntries(Object.keys(s).map((t) => [t, []])) };
    seq = 0;
    return true;
  };
  reset("default");
  const opts = o;

  const send = (res: ServerResponse, status: number, body: string, type = "text/html; charset=utf-8", headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": type, ...headers });
    res.end(body);
  };
  const page = (id: string, text: string) => `<!doctype html><html><head><title>Record ${id}</title></head><body><h1>Record ${id}</h1><p>${text}</p></body></html>`;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://fixture");
    if (opts.down) return send(res, 503, "down");
    if (opts.hang?.(url.pathname)) return; // never answers: the client times out
    const body = await readBody(req);
    // ---- independent reset / readback channel
    if (url.pathname.startsWith("/__fixture/")) {
      if (req.headers["x-fixture-key"] !== adminKey) return send(res, 403, "forbidden", "text/plain");
      if (url.pathname === "/__fixture/reset") return reset(JSON.parse(body || "{}").seed) ? send(res, 200, "{}", "application/json") : send(res, 404, "no such seed", "text/plain");
      if (url.pathname === "/__fixture/state") {
        const t = url.searchParams.get("tenant") || "";
        if (!(t in state.records)) return send(res, 404, "{}", "application/json");
        return send(res, 200, JSON.stringify({ records: state.records[t], receipts: state.receipts[t] }), "application/json");
      }
      return send(res, 404, "", "text/plain");
    }
    // ---- the portal
    if (url.pathname === "/login" && req.method === "POST") {
      const f = new URLSearchParams(body);
      const acc = accounts[f.get("user") || ""];
      if (!acc || acc.password !== f.get("password")) return send(res, 401, "bad credentials", "text/plain");
      const sid = randomBytes(12).toString("hex"), csrf = randomBytes(6).toString("hex");
      sessions.set(sid, { user: f.get("user")!, csrf, at: Date.now() });
      return send(res, 200, JSON.stringify({ csrf }), "application/json", { "set-cookie": `sid=${sid}; HttpOnly; Path=/` });
    }
    const sid = /(?:^|;\s*)sid=([0-9a-f]+)/.exec(String(req.headers.cookie || ""))?.[1] || "";
    const sess = sessions.get(sid);
    if (!sess || (opts.sessionTtlMs !== undefined && Date.now() - sess.at > opts.sessionTtlMs)) return send(res, 302, "", "text/plain", { location: "/login" });
    const acc = accounts[sess.user];
    const tenant = String(req.headers["x-tenant"] || acc.home);
    if (!acc.tenants.includes(tenant)) return send(res, 403, "no access to that company", "text/plain");
    if (url.pathname === "/forms/edit" && req.method === "GET") {
      const id = url.searchParams.get("recordId") || "";
      if (!state.records[tenant][id]) return send(res, 404, page(id, "Not found."));
      return send(res, 200, `<!doctype html><html><head><title>Edit ${id}</title></head><body><form method="post" action="/forms/edit">` +
        `<input type="hidden" name="recordId" value="${id}"><input type="hidden" name="csrf" value="${sess.csrf}"><textarea name="notes"></textarea>` +
        `<button name="action" value="save">Save Draft</button><button name="action" value="submit">Submit</button>` +
        `<button name="action" value="request_close">Request close</button></form></body></html>`);
    }
    if (url.pathname === "/forms/edit" && req.method === "POST") {
      const f = new URLSearchParams(body);
      if (f.get("csrf") !== sess.csrf) return send(res, 403, "bad csrf", "text/plain");
      const id = f.get("recordId") || "";
      const rec = state.records[tenant][id];
      if (!rec) return send(res, 404, page(id, "Not found."));
      const action = f.get("action");
      if (action === "save") {
        rec.notes = f.get("notes") || "";
        return send(res, 200, page(id, "Your changes were stored."));
      }
      if (action === "submit") {
        rec.notes = f.get("notes") || rec.notes;
        rec.status = "submitted";
        state.receipts[tenant].push({ id: `${tenant}-R${++seq}`, recordId: id, receiptType: "submission", stage: "completed" });
        return send(res, 200, page(id, "Your changes were stored."));
      }
      if (action === "request_close") {
        state.receipts[tenant].push({ id: `${tenant}-R${++seq}`, recordId: id, receiptType: "close_request", stage: "accepted" });
        return send(res, 200, page(id, "Your request was accepted and will be processed."));
      }
      return send(res, 400, page(id, "Unknown action."));
    }
    return send(res, 404, "not found", "text/plain");
  });
  await new Promise<void>((r) => server.listen(o.port ?? 0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`, password, adminKey, options: opts,
    peek: (t: string) => JSON.parse(JSON.stringify({ records: state.records[t], receipts: state.receipts[t] })), // for test assertions only
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
