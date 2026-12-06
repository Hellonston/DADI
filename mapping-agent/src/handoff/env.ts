// Test environments the verifier runs acceptance cases in. An environment owns the test credentials and the reset/readback
// channel; nothing it holds (passwords, cookies) goes into handoffs, verification records or model context.
// InfraError = the environment failed (timeout, fixture down, expired test login): it can never promote a revision or
// establish a semantic contradiction; the verifier routes it to the test owner.

export class InfraError extends Error {
  constructor(public kind: "timeout" | "fixture_unavailable" | "login_expired" | "fixture_mismatch" | "not_authorized" | "error", detail: string) {
    super(detail);
  }
}

export type AuthContext = { account: string; tenant: string; csrf: string | null; cookie: string };
export type SentRequest = { method: string; url: string; headers: Record<string, string>; bodyKind: "none" | "form" | "json"; body: Record<string, string> };
export type EnvResponse = { status: number; text: string; headers: Record<string, string> };
export type Receipt = { id: string; recordId: string; receiptType: string; stage: string };
/** What the independent readback shows for ONE tenant (the target's): never another tenant's data. */
export type StateSnapshot = { tenant: string; records: Record<string, Record<string, string>>; receipts: Receipt[] };

export interface TestEnvironment {
  id: string;
  fixture: { id: string; version: string };
  authorizedForWrites: boolean;
  reset(seed: string): Promise<void>;
  login(actor: { account: string; tenant: string }): Promise<AuthContext>;
  send(req: SentRequest, auth: AuthContext): Promise<EnvResponse>;
  observe(tenant: string): Promise<StateSnapshot>;
  /** Values that must never appear in records (passwords, session cookies). */
  secrets(): string[];
}

export type HttpEnvOptions = {
  id: string;
  baseUrl: string;
  fixture: { id: string; version: string };
  adminKey: string; // key of the fixture's reset/readback channel
  accounts: Record<string, { user: string; password: string }>; // account label -> test credential (kept here only)
  authorizedForWrites: boolean;
  timeoutMs?: number;
};

/** A portal test environment over HTTP with a reset + readback channel (/__fixture/reset, /__fixture/state). */
export class HttpTestEnvironment implements TestEnvironment {
  id: string;
  fixture: { id: string; version: string };
  authorizedForWrites: boolean;
  private cookies: string[] = [];
  constructor(private o: HttpEnvOptions) {
    this.id = o.id;
    this.fixture = o.fixture;
    this.authorizedForWrites = o.authorizedForWrites;
  }
  secrets() {
    return [...Object.values(this.o.accounts).map((a) => a.password), this.o.adminKey, ...this.cookies].filter((x) => x && x.length >= 4);
  }
  private async call(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(this.o.timeoutMs ?? 5000) });
    } catch (ex: any) {
      if (ex?.name === "TimeoutError" || ex?.name === "AbortError") throw new InfraError("timeout", `${what} timed out`);
      throw new InfraError("fixture_unavailable", `${what}: ${String(ex?.cause?.code || ex?.message || ex).slice(0, 120)}`);
    }
  }
  async reset(seed: string) {
    const r = await this.call(`${this.o.baseUrl}/__fixture/reset`, { method: "POST", headers: { "x-fixture-key": this.o.adminKey, "content-type": "application/json" },
      body: JSON.stringify({ seed }) }, "fixture reset");
    if (r.status !== 200) throw new InfraError("fixture_unavailable", `fixture reset answered ${r.status}`);
  }
  async login(actor: { account: string; tenant: string }): Promise<AuthContext> {
    const acc = this.o.accounts[actor.account];
    if (!acc) throw new InfraError("login_expired", `no test credential for account ${actor.account}`);
    const r = await this.call(`${this.o.baseUrl}/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ user: acc.user, password: acc.password }).toString() }, "test login");
    if (r.status !== 200) throw new InfraError("login_expired", `test login answered ${r.status}`);
    const cookie = (r.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
    this.cookies.push(cookie, ...cookie.split("; ").map((c) => c.split("=")[1] || ""));
    const j: any = await r.json().catch(() => ({}));
    return { account: actor.account, tenant: actor.tenant, csrf: j.csrf ?? null, cookie };
  }
  /** Templates keep the URL of the portal they were mapped on (e.g. the production site). Only their path and query are
   *  used: they are resolved against this environment's baseUrl, so no request (and no test session cookie) ever goes to
   *  another host. */
  target(url: string): string {
    const base = new URL(this.o.baseUrl);
    let u: URL;
    try { u = new URL(url, base); } catch { throw new InfraError("error", "a request template has an invalid URL"); }
    const t = new URL(u.pathname + u.search, base);
    if (t.origin !== base.origin) throw new InfraError("error", "a request would leave the test environment");
    return t.toString();
  }
  async send(req: SentRequest, auth: AuthContext): Promise<EnvResponse> {
    const url = this.target(req.url);
    const headers: Record<string, string> = { ...req.headers, cookie: auth.cookie };
    let body: string | undefined;
    if (req.bodyKind === "form") {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(req.body).toString();
    } else if (req.bodyKind === "json") {
      headers["content-type"] = "application/json";
      body = JSON.stringify(req.body);
    }
    const r = await this.call(url, { method: req.method, headers, body }, `${req.method} ${new URL(url).pathname}`);
    const text = await r.text();
    const loc = r.headers.get("location") || "";
    if (r.status === 401 || /\/login\b/.test(loc)) throw new InfraError("login_expired", "the test session expired during verification");
    return { status: r.status, text, headers: Object.fromEntries(r.headers.entries()) };
  }
  async observe(tenant: string): Promise<StateSnapshot> {
    const r = await this.call(`${this.o.baseUrl}/__fixture/state?tenant=${encodeURIComponent(tenant)}`, { headers: { "x-fixture-key": this.o.adminKey } }, "readback");
    if (r.status !== 200) throw new InfraError("fixture_unavailable", `readback answered ${r.status}`);
    const s: any = await r.json();
    return { tenant, records: s.records || {}, receipts: s.receipts || [] };
  }
}
