// Decision backends. Every backend answers the same four questions about one captured HTTP request, from the
// same evidence (the request state built by the mapper):
//   role             choice   business_write | business_read | auth | form_page | ui_support | noise
//   critical         yes/no   must it be replayed (or its response used) to do the job over HTTP?
//   verb             choice   create | read | update | delete | auth | none (what it really does, not the HTTP method)
//   business_action  choice   which of the person's business actions it belongs to, or none (only with an action list)
// Backends:
//   openai  OpenAI Decisions API, POST {OPENAI_BASE_URL}/decisions, model gpt-6-luna. Key: OPENAI_API_KEY.
//   jev     OpenRouter Decisions API (alpha), POST https://openrouter.ai/api/alpha/decisions, typesafe/jev-latest.
//   rules   no API: the universal HTTP baseline (always the fallback for a declined question).
import { pyDumps } from "./py.js";

export const DECIDERS = ["openai", "jev", "rules"] as const;
export type Decider = (typeof DECIDERS)[number];

export const INSTRUCTIONS = {
  role: "What role does this HTTP request play in the person's job?",
  critical: "Must this request be replayed (or its response used) for an agent to do the person's job over HTTP, without the user interface?",
  verb: "Regardless of the HTTP method, what real operation does this request perform on the data?",
  business_action: "Which of the person's business actions does this request belong to?",
};
export const CONTEXT = "You are mapping a legacy web portal that has no API. Below is one HTTP request captured while a person did " +
  "their job in the portal's user interface, with its response summary, the UI action that triggered it and " +
  "its neighbours. Opaque tokens are trimmed. Answer about this request only.";

/** auto -> openai if OPENAI_API_KEY, else jev if OPENROUTER_API_KEY, else rules. */
export function pick(requested?: string | null, env: NodeJS.ProcessEnv = process.env): Decider {
  const r = (requested || env.DADI_DECIDER || "auto").toLowerCase();
  if (r === "auto") return env.OPENAI_API_KEY ? "openai" : env.OPENROUTER_API_KEY ? "jev" : "rules";
  if (!(DECIDERS as readonly string[]).includes(r)) throw new Error(`unknown decider ${r}; use one of: auto, ${DECIDERS.join(", ")}`);
  if (r === "openai" && !env.OPENAI_API_KEY) throw new Error("--decider openai needs OPENAI_API_KEY");
  if (r === "jev" && !env.OPENROUTER_API_KEY) throw new Error("--decider jev needs OPENROUTER_API_KEY");
  return r as Decider;
}

export function modelFor(decider: Decider, env: NodeJS.ProcessEnv = process.env): string | null {
  if (decider === "openai") return env.DADI_OPENAI_MODEL || "gpt-6-luna";
  if (decider === "jev") return env.DADI_JEV_MODEL || "typesafe/jev-latest";
  return null;
}

/** Choice values must be unique and descriptive: the person's own action names, plus none. */
export function actionChoices(businessActions: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const a of businessActions) {
    if (a && !seen.has(a.toLowerCase()) && a.toLowerCase() !== "none") {
      seen.add(a.toLowerCase());
      out.push(a);
    }
  }
  return out;
}

type Labels = Record<string, string>;

// ---------------------------------------------------------------- OpenAI Decisions API
export function openaiBody(state: any, task: string, businessActions: string[], roles: Labels, verbs: Labels, model: string, cacheKey?: string) {
  const qs: any[] = [
    { type: "choice", name: "role", instructions: INSTRUCTIONS.role, choices: Object.entries(roles).map(([value, description]) => ({ value, description })) },
    { type: "predicate", name: "critical", instructions: INSTRUCTIONS.critical },
    { type: "choice", name: "verb", instructions: INSTRUCTIONS.verb, choices: Object.entries(verbs).map(([value, description]) => ({ value, description })) },
  ];
  const acts = actionChoices(businessActions);
  if (acts.length) {
    qs.push({ type: "choice", name: "business_action", instructions: INSTRUCTIONS.business_action,
      choices: [...acts.map((value) => ({ value })), { value: "none", description: "No business action." }] });
  }
  // the shared prefix (context + task) is identical for every request of a run, so it can be cached;
  // the request itself goes last, as JSON
  const body: any = {
    model,
    input: [
      { role: "developer", content: CONTEXT },
      { role: "user", content: [
        { type: "input_text", text: "Person's job (task description):\n" + (task || "(not given)").slice(0, 4000) },
        { type: "input_json", data: state },
      ] },
    ],
    questions: qs,
  };
  if (cacheKey) body.prompt_cache_key = cacheKey.slice(0, 64);
  return body;
}

export function readOpenai(resp: any): Record<string, any> {
  const out: Record<string, any> = {};
  for (const a of resp.answers || []) {
    const n = a.name, t = a.type;
    if (t === "choice" && (n === "role" || n === "verb")) {
      out[n] = a.choice;
      out[n + "_confidence"] = a.confidence;
    } else if (t === "predicate" && n === "critical") {
      out.critical = a.probability;
    } else if (t === "choice" && n === "business_action") {
      out.business_action = a.choice === "none" || a.choice === null ? null : a.choice;
      out.business_action_confidence = a.confidence;
    }
  }
  const u = resp.usage || {};
  const cached = (u.input_tokens_details || {}).cached_tokens || 0;
  out.usage = { input_tokens: u.input_tokens, cached_tokens: cached };
  // list price: $0.10 per 1M uncached input tokens, output not charged (cache reads are cheaper; counted as 0 here)
  out.cost = Math.round(Math.max((u.input_tokens || 0) - cached, 0) * 0.1 / 1e6 * 1e8) / 1e8;
  return out;
}

// ---------------------------------------------------------------- Jev (OpenRouter Decisions API, alpha)
export function jevBody(state: any, task: string, businessActions: string[], roles: Labels, verbs: Labels, model: string) {
  const q: Record<string, any> = {
    role: { type: "choice", instructions: INSTRUCTIONS.role, criteria: { ...roles } },
    critical: { type: "noul", instructions: INSTRUCTIONS.critical },
    verb: { type: "choice", instructions: INSTRUCTIONS.verb, criteria: { ...verbs } },
  };
  const acts = actionChoices(businessActions);
  if (acts.length) {
    const crit: Record<string, string> = {};
    acts.forEach((a, i) => (crit[`a${i}`] = a));
    crit.none = "No business action.";
    q.business_action = { type: "choice", instructions: INSTRUCTIONS.business_action, criteria: crit };
  }
  const st = { ...state, person_task: (task || "").slice(0, 1500) };
  return { model, state: pyDumps(st, { ensureAscii: false }), questions: q, session_id: "dadi-mapping" };
}

export function readJev(resp: any, businessActions: string[]): Record<string, any> {
  const ans = resp.answers || {};
  const out: Record<string, any> = {};
  if (ans.role?.type === "choice") out.role = ans.role.choice;
  if (ans.critical?.type === "noul") out.critical = ans.critical.noul;
  if (ans.verb?.type === "choice") out.verb = ans.verb.choice;
  const b = ans.business_action || {};
  if (b.type === "choice") {
    const acts = actionChoices(businessActions);
    out.business_action = b.choice === "none" ? null : acts[parseInt(String(b.choice).slice(1), 10)];
  }
  out.cost = (resp.usage || {}).cost;
  return out;
}

// ---------------------------------------------------------------- transport
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function post(url: string, key: string, body: unknown, tries = 4): Promise<any> {
  const data = JSON.stringify(body);
  for (let i = 0; i < tries; i++) {
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: data,
        signal: AbortSignal.timeout(90_000) });
    } catch (ex: any) {
      if (i + 1 < tries) { await sleep(1000 * 2 ** i); continue; }
      throw new Error(`${url}: ${ex?.cause?.message || ex?.message || ex}`);
    }
    if (res.ok) return res.json();
    const detail = (await res.text()).slice(0, 600);
    if ([429, 500, 502, 503, 504].includes(res.status) && i + 1 < tries) {
      await sleep(1000 * (Number(res.headers.get("retry-after")) || 2 ** i));
      continue;
    }
    throw new Error(`HTTP ${res.status} from ${url}: ${detail}`);
  }
}

export function bodyFor(decider: Decider, state: any, task: string, businessActions: string[], roles: Labels, verbs: Labels, site = "") {
  if (decider === "openai") return openaiBody(state, task, businessActions, roles, verbs, modelFor("openai")!, `dadi-mapping-${site}`);
  return jevBody(state, task, businessActions, roles, verbs, modelFor("jev")!);
}

export async function ask(decider: Decider, state: any, task: string, businessActions: string[], roles: Labels, verbs: Labels, site = "") {
  const body = bodyFor(decider, state, task, businessActions, roles, verbs, site);
  let out: Record<string, any>;
  if (decider === "openai") {
    const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
    out = readOpenai(await post(process.env.DADI_OPENAI_URL || `${base}/decisions`, process.env.OPENAI_API_KEY!, body));
  } else {
    const url = process.env.DADI_JEV_URL || process.env.DADI_DECISIONS_URL || "https://openrouter.ai/api/alpha/decisions";
    out = readJev(await post(url, process.env.OPENROUTER_API_KEY!, body), businessActions);
  }
  // keep only valid answers: an unknown label is treated like a refusal
  if (!(out.role in roles)) delete out.role;
  if (!(out.verb in verbs)) delete out.verb;
  if ("critical" in out && typeof out.critical !== "number") delete out.critical;
  if (out.business_action && !businessActions.includes(out.business_action)) delete out.business_action;
  return out;
}
