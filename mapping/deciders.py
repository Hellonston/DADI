"""Decision backends for the mapper. Every backend answers the same four questions about one captured
HTTP request, from the same evidence (the request state built by mapper.request_state):

  role             choice   business_write | business_read | auth | form_page | ui_support | noise
  critical         yes/no   must it be replayed (or its response used) to do the job over HTTP?
  verb             choice   create | read | update | delete | auth | none (what it really does, not the HTTP method)
  business_action  choice   which of the person's business actions it belongs to, or none (only with an action list)

Backends:
  openai  OpenAI Decisions API, POST {OPENAI_BASE_URL}/decisions, model gpt-6-luna. Key: OPENAI_API_KEY.
          Docs: https://developers.openai.com/api/docs/guides/decisions
  jev     OpenRouter Decisions API (alpha), POST https://openrouter.ai/api/alpha/decisions, model typesafe/jev-latest.
          Key: OPENROUTER_API_KEY.
  rules   no API: the universal HTTP baseline in mapper.baseline (always the fallback for a declined question).

Each ask_* returns {"role", "critical", "verb", "business_action", "usage", "cost"} with only the answers the model
gave (a refused question is left out, so the caller keeps the baseline answer). Standard library only.
"""
import json, os, sys, time, urllib.error, urllib.request

import envfile

DECIDERS = ("openai", "jev", "rules")

INSTRUCTIONS = {
    "role": "What role does this HTTP request play in the person's job?",
    "critical": "Must this request be replayed (or its response used) for an agent to do the person's job over HTTP, "
                "without the user interface?",
    "verb": "Regardless of the HTTP method, what real operation does this request perform on the data?",
    "business_action": "Which of the person's business actions does this request belong to?",
}
CONTEXT = ("You are mapping a legacy web portal that has no API. Below is one HTTP request captured while a person did "
           "their job in the portal's user interface, with its response summary, the UI action that triggered it and "
           "its neighbours. Opaque tokens are trimmed. Answer about this request only.")


def pick(requested, env=os.environ):
    """auto -> openai if OPENAI_API_KEY, else jev if OPENROUTER_API_KEY, else rules."""
    requested = (requested or env.get("DADI_DECIDER") or "auto").lower()
    if requested == "auto":
        return "openai" if env.get("OPENAI_API_KEY") else "jev" if env.get("OPENROUTER_API_KEY") else "rules"
    if requested not in DECIDERS:
        raise SystemExit(f"unknown decider {requested!r}; use one of: auto, {', '.join(DECIDERS)}")
    if requested == "openai" and not env.get("OPENAI_API_KEY"):
        raise SystemExit("--decider openai needs OPENAI_API_KEY")
    if requested == "jev" and not env.get("OPENROUTER_API_KEY"):
        raise SystemExit("--decider jev needs OPENROUTER_API_KEY")
    return requested


def model_for(decider, env=os.environ):
    return {"openai": env.get("DADI_OPENAI_MODEL", "gpt-6-luna"),
            "jev": env.get("DADI_JEV_MODEL", "typesafe/jev-latest")}.get(decider)


def action_choices(business_actions):
    """Choice values must be unique and descriptive: the person's own action names, plus none."""
    out, seen = [], set()
    for a in business_actions:
        if a and a.lower() not in seen and a.lower() != "none":
            seen.add(a.lower())
            out.append(a)
    return out


# ---------------------------------------------------------------- OpenAI Decisions API
def openai_body(state, task, business_actions, roles, verbs, model, cache_key=None):
    qs = [
        {"type": "choice", "name": "role", "instructions": INSTRUCTIONS["role"],
         "choices": [{"value": k, "description": v} for k, v in roles.items()]},
        {"type": "predicate", "name": "critical", "instructions": INSTRUCTIONS["critical"]},
        {"type": "choice", "name": "verb", "instructions": INSTRUCTIONS["verb"],
         "choices": [{"value": k, "description": v} for k, v in verbs.items()]},
    ]
    acts = action_choices(business_actions)
    if acts:
        qs.append({"type": "choice", "name": "business_action", "instructions": INSTRUCTIONS["business_action"],
                   "choices": [{"value": x} for x in acts] + [{"value": "none", "description": "No business action."}]})
    # the shared prefix (context + task) is identical for every request of a run, so it can be cached;
    # the request itself goes last, as JSON
    body = {"model": model,
            "input": [{"role": "developer", "content": CONTEXT},
                      {"role": "user", "content": [
                          {"type": "input_text", "text": "Person's job (task description):\n" + (task or "(not given)")[:4000]},
                          {"type": "input_json", "data": state}]}],
            "questions": qs}
    if cache_key:
        body["prompt_cache_key"] = cache_key[:64]
    return body


def read_openai(resp, business_actions):
    out = {}
    for a in resp.get("answers") or []:
        n, t = a.get("name"), a.get("type")
        if t == "choice" and n in ("role", "verb"):
            out[n] = a["choice"]
            out[n + "_confidence"] = a.get("confidence")
        elif t == "predicate" and n == "critical":
            out["critical"] = a["probability"]
        elif t == "choice" and n == "business_action":
            out["business_action"] = None if a["choice"] in ("none", None) else a["choice"]
            out["business_action_confidence"] = a.get("confidence")
    u = resp.get("usage") or {}
    cached = (u.get("input_tokens_details") or {}).get("cached_tokens") or 0
    out["usage"] = {"input_tokens": u.get("input_tokens"), "cached_tokens": cached}
    # list price: $0.10 per 1M uncached input tokens, output not charged (cache reads are cheaper; counted as 0 here)
    out["cost"] = round(max((u.get("input_tokens") or 0) - cached, 0) * 0.10 / 1e6, 8)
    return out


# ---------------------------------------------------------------- Jev (OpenRouter Decisions API, alpha)
def jev_body(state, task, business_actions, roles, verbs, model):
    q = {
        "role": {"type": "choice", "instructions": INSTRUCTIONS["role"], "criteria": dict(roles)},
        "critical": {"type": "noul", "instructions": INSTRUCTIONS["critical"]},
        "verb": {"type": "choice", "instructions": INSTRUCTIONS["verb"], "criteria": dict(verbs)},
    }
    acts = action_choices(business_actions)
    if acts:
        crit = {f"a{i}": a for i, a in enumerate(acts)}
        crit["none"] = "No business action."
        q["business_action"] = {"type": "choice", "instructions": INSTRUCTIONS["business_action"], "criteria": crit}
    st = dict(state, person_task=(task or "")[:1500])
    return {"model": model, "state": json.dumps(st, ensure_ascii=False), "questions": q, "session_id": "dadi-mapping"}


def read_jev(resp, business_actions):
    ans, out = resp.get("answers") or {}, {}
    if ans.get("role", {}).get("type") == "choice":
        out["role"] = ans["role"]["choice"]
    if ans.get("critical", {}).get("type") == "noul":
        out["critical"] = ans["critical"]["noul"]
    if ans.get("verb", {}).get("type") == "choice":
        out["verb"] = ans["verb"]["choice"]
    b = ans.get("business_action", {})
    if b.get("type") == "choice":
        acts = action_choices(business_actions)
        out["business_action"] = None if b["choice"] == "none" else acts[int(b["choice"][1:])]
    out["cost"] = (resp.get("usage") or {}).get("cost")
    return out


# ---------------------------------------------------------------- transport
def post(url, key, body, tries=4):
    data = json.dumps(body).encode()
    for i in range(tries):
        req = urllib.request.Request(url, data=data, headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        try:
            return json.load(urllib.request.urlopen(req, timeout=90))
        except urllib.error.HTTPError as ex:
            detail = ex.read().decode("utf-8", "replace")[:600]
            if ex.code in (429, 500, 502, 503, 504) and i + 1 < tries:
                time.sleep(float(ex.headers.get("retry-after") or 2 ** i))
                continue
            raise RuntimeError(f"HTTP {ex.code} from {url}: {detail}") from None
        except (urllib.error.URLError, TimeoutError) as ex:
            if i + 1 < tries:
                time.sleep(2 ** i)
                continue
            raise RuntimeError(f"{url}: {ex}") from None


def body_for(decider, state, task, business_actions, roles, verbs, site=""):
    if decider == "openai":
        return openai_body(state, task, business_actions, roles, verbs, model_for("openai"), cache_key=f"dadi-mapping-{site}")
    return jev_body(state, task, business_actions, roles, verbs, model_for("jev"))


def ask(decider, state, task, business_actions, roles, verbs, site=""):
    body = body_for(decider, state, task, business_actions, roles, verbs, site)
    if decider == "openai":
        base = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        resp = post(os.environ.get("DADI_OPENAI_URL", f"{base}/decisions"), os.environ["OPENAI_API_KEY"], body)
        out = read_openai(resp, business_actions)
    else:
        resp = post(os.environ.get("DADI_JEV_URL", os.environ.get("DADI_DECISIONS_URL", "https://openrouter.ai/api/alpha/decisions")),
                    os.environ["OPENROUTER_API_KEY"], body)
        out = read_jev(resp, business_actions)
    # keep only valid answers: an unknown label is treated like a refusal
    if out.get("role") not in roles:
        out.pop("role", None)
    if out.get("verb") not in verbs:
        out.pop("verb", None)
    if "critical" in out and not isinstance(out["critical"], (int, float)):
        out.pop("critical")
    if out.get("business_action") and out["business_action"] not in business_actions:
        out.pop("business_action")
    return out


if __name__ == "__main__":   # smoke test: python3 deciders.py [openai|jev]  (one tiny request, prints the answers)
    envfile.load()
    d = pick(sys.argv[1] if len(sys.argv) > 1 else "auto")
    if d == "rules":
        raise SystemExit("no OPENAI_API_KEY or OPENROUTER_API_KEY: nothing to test")
    roles = {"business_read": "Fetches business data.", "noise": "Telemetry or nothing useful."}
    verbs = {"read": "Only queries data.", "none": "Not a business operation."}
    st = {"request": {"method": "GET", "url": "portal.example/orders/{id}", "query": {}, "body": None},
          "response": {"status": 200, "summary": "{\"order\": {\"id\": 42, \"status\": \"shipped\"}}"}}
    print(d, model_for(d), json.dumps(ask(d, st, "Check order status", ["check order status"], roles, verbs, "smoke"), indent=1))
