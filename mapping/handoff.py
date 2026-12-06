#!/usr/bin/env python3
"""Builder handoff: one entry per mapped business action, keyed by (action_id, revision).

The builder (API catalog / MCP catalog, another team) owns public endpoint paths, tool names, schemas, descriptions
and publication checks. This file gives them only what the mapping knows, by reference:

  1. meaning            does the action read or change anything, and which business action it is
  2. requests           the cleaned HTTP requests in order, pointing at the replay templates and the redacted examples
  3. bindings           for every value a request needs: where it comes from (caller | portal_session |
                        earlier_response | fixed_rule) and where it goes (req.N.query.x, req.N.body.x, req.N.path.k,
                        req.N.header.x)
  4. connection         whose portal session it runs in, and browser/anti-bot/account requirements (descriptions only)
  5. outcome_evidence   what in the response proves the result; for writes, the receipt, a readback and whether the
                        result can be checked if the response is lost

An action the mapping could not complete is status "partial" with the exact gaps.

Usage: python3 handoff.py <run_dir>   (reads mapping.json + replay.json, writes handoff.json). mapper.py calls it too.
"""
import json, os, re, sys
from urllib.parse import urlsplit, parse_qsl

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import universal as U  # noqa: E402

FORMAT = "dadi.handoff/1"
WRITE_VERBS = {"create", "update", "delete", "write"}
PURPOSE = {"business_write": "submit", "business_read": "fetch_data", "form_page": "load_page", "ui_support": "ui_support",
           "auth": "auth", "noise": "other"}


def ptr(*parts):
    """JSON pointer (RFC 6901)."""
    return "#/" + "/".join(str(p).replace("~", "~0").replace("/", "~1") for p in parts)


def base_ct(ct):
    return (ct or "").split(";")[0].strip().lower() or None


def norm(s):
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def template_text(text, values):
    """Receipt text without the run's data: caller values become {input}, other numbers {n}."""
    t = str(text)
    for name, v in sorted(values.items(), key=lambda kv: -len(str(kv[1]))):
        if v not in (None, "") and len(str(v)) >= 2:
            t = t.replace(str(v), "{" + name + "}")
    return re.sub(r"(?<![{\w])\d[\d.,-]*\d|(?<![{\w])\d(?![\w}])", "{n}", t)


def template_url(url, absolute=False):
    if not url:
        return None
    sp = urlsplit(url)
    q = "&".join(f"{k}={{{k}}}" for k, _ in parse_qsl(sp.query, keep_blank_values=True))
    base = f"{sp.scheme}://{sp.netloc}" if absolute and sp.netloc else ""
    return base + U.template_path(sp.path) + (f"?{q}" if q else "")


def operation_steps(act):
    """The steps the runner executes (same rule as to_definition): no auth; none if all are noise/ui support."""
    steps = [s for s in act.get("steps") or [] if s.get("role") != "auth"]
    if not steps or all(s.get("role") in ("noise", "ui_support") for s in steps):
        return []
    return steps


def target_of(req_ref, f):
    loc = f.get("location")
    if loc == "path":
        return f"{req_ref}.path.{f.get('position')}"
    if loc == "raw":
        return f"{req_ref}.body"
    return f"{req_ref}.{loc}.{f['field']}"


# ---------------------------------------------------------------- connection
def connection(mapping, replay):
    login = mapping.get("login")
    sess = mapping.get("session") or {}
    con = {"portal": mapping.get("origin"),
           "session": "portal session of the end user's own account, opened at runtime with that account's credential "
                      "(the mapping never stores it)" if login else "no login seen while mapping: public pages, no account",
           "credential": {"env": replay.get("credentialEnv"), "format": "user:password"} if login else None,
           "login": None, "cookies": sess.get("cookies") or [], "requirements": []}
    if login:
        con["login"] = {"ref": "mapping.json" + ptr("login"), "page": template_url(login.get("page")),
                        "request": f"{login['method']} {template_url(login['url'])}",
                        "fields": [{"field": f["field"], "kind": f["kind"]} for f in (login.get("fields") or {}).values()]}
        con["requirements"].append("account role: the same permissions as the account used while mapping "
                                   "(the portal does not expose roles over HTTP; the builder's account owner decides)")
    if sess.get("anti_bot"):
        con["requirements"].append("anti-bot service in front of the portal (" + ", ".join(sess["anti_bot"]) +
                                   "): replay may need a real browser session (dadi-run falls back to a headless browser)")
    else:
        con["requirements"].append("browser: not required; plain HTTP replay with the session cookies "
                                   "(dadi-run falls back to a headless browser if a step fails)")
    con["requirements"].append("device: none")
    return con


# ---------------------------------------------------------------- per action
def partition_fields(bindings):
    return {
        "inputs": [b for b in bindings if b["source"] == "caller"],
        "constants": [b for b in bindings if b["source"] == "fixed_rule"],
        "state": [b for b in bindings if b["source"] in ("portal_session", "earlier_response", "runtime_state")],
    }


def build_action(name, act, op_key, rep, reads, providers):
    steps = operation_steps(act)
    rsteps = rep.get("steps") or []
    by_har = {s.get("har_index"): i for i, s in enumerate(rsteps)}
    m_idx = {s.get("har_index"): j for j, s in enumerate(act.get("steps") or [])}
    requests, bindings, gaps, ref_of_har = [], [], [], {}
    n = 0
    effect = rep.get("effect") or ("write" if act.get("verb") in WRITE_VERBS else "read")

    # caller inputs from replay.json: which (step, field) each one fills
    caller = {}
    for inp, spec in (rep.get("inputs") or {}).items():
        for i, key in spec.get("targets") or []:
            caller[(i, key)] = (inp, spec)

    for i, st in enumerate(steps):
        ri = by_har.get(st.get("har_index"), i)
        page_ref = None
        if st.get("page"):
            n += 1
            page_ref = f"req.{n}"
            requests.append({"ref": page_ref, "purpose": "load_page", "method": "GET", "url": template_url(st["page"], absolute=True),
                             "why": "the form's hidden state (tokens, ViewState, defaults) is read fresh from this page",
                             "template": "replay.json" + ptr("operations", op_key, "steps", ri, "page")})
        n += 1
        ref = f"req.{n}"
        ref_of_har[st.get("har_index")] = ref
        requests.append({
            "ref": ref, "purpose": PURPOSE.get(st.get("role"), "other"), "method": st["method"],
            "url": f"{urlsplit(st['url']).scheme}://{urlsplit(st['url']).netloc}{st.get('path_template') or urlsplit(st['url']).path}",
            "query": st.get("query") or [], "content_type": base_ct(st.get("content_type")), "body_kind": st.get("body_kind"),
            "headers": sorted(st.get("headers") or {}),
            "template": "replay.json" + ptr("operations", op_key, "steps", ri),
            "example": "mapping.json" + ptr("actions", name, "steps", m_idx.get(st.get("har_index"), i)),
            "har_index": st.get("har_index"), "recorded_status": st.get("status"),
            **({"trigger": st["trigger"]} if st.get("trigger") else {})})
        if st.get("status") and st["status"] >= 400:
            gaps.append(f"{ref} failed while mapping (HTTP {st['status']}): the recorded example is an error")
        for key, f in (st.get("fields") or {}).items():
            kind, tgt = f.get("kind"), target_of(ref, f)
            b = {"target": tgt}
            dep = next((d for d in st.get("depends_on") or [] if d.get("field") == key), {})
            source_path = dep.get("response_path") or f.get("source")
            source_index = dep.get("from_har_index")
            if f.get("origin") == "previous_response" or (source_path or "").startswith(("html.link.", "location.")) or kind == "dependency":
                local = ref_of_har.get(source_index) if source_index != st.get("har_index") else None
                provider = providers.get(source_index)
                b.update({"source": "earlier_response", "response_path": source_path, "from_har_index": source_index})
                if local and source_path:
                    b["from"] = f"{local}.response"
                elif provider and provider[0] != act.get("action_id") and source_path:
                    b["from_action"] = {"action_id": provider[0], "revision": provider[1]}
                if not local or not source_path or (source_path or "").startswith(("html.link.", "location.")):
                    b["question"] = (f"Which result from {provider[0] if provider else local} supplies {tgt}, and how is it selected?"
                                     if source_path and (local or b.get("from_action")) else
                                     f"Which recorded response and extraction supply {tgt}?")
                    gaps.append(b["question"])
                b["rule"] = f"value at {source_path}" if source_path else "earlier response value"
            elif (ri, key) in caller:
                inp, spec = caller[(ri, key)]
                b.update({"source": "caller", "input": inp, "label": spec.get("label") or None, "type": "string",
                          "required": bool(spec.get("required"))})
                if spec.get("options"):
                    b["accepts"] = [o.get("text") or o.get("value") for o in spec["options"]][:50]
                    b["rule"] = "the caller passes the visible option text; dadi-run sends the option value"
            elif kind == "parameter":
                b.update({"source": "caller", "input": f.get("label") or f["field"], "type": "string", "required": False})
            elif kind == "file":
                b.update({"source": "caller", "input": "file", "type": "file", "required": True})
            elif kind == "page_state":
                b.update({"source": "earlier_response", "from": f"{page_ref or 'the page that holds the form'}.response",
                          "rule": f"current value of form control '{f['field']}' on that page"})
                if not page_ref:
                    b["question"] = f"Which recorded form page supplies {tgt}?"
                    gaps.append(b["question"])
            elif kind in ("session", "secret", "user"):
                b.update({"source": "portal_session",
                          "rule": {"session": f"issued by the portal at login ({f.get('source') or 'login response'})",
                                   "secret": "account password, resolved at runtime; never stored",
                                   "user": "account user name, resolved at runtime"}[kind]})
            elif kind == "button":
                b.update({"source": "fixed_rule", "rule": f"submit control '{f['field']}' is sent as pressed"})
            elif kind == "timestamp":
                b.update({"source": "runtime_state", "generator": "timestamp", "rule": "current time (cache buster)"})
            else:   # constant
                v = f.get("sample")
                shown = v if isinstance(v, (str, int, float, bool)) and len(str(v)) <= 60 and not str(v).startswith("<opaque") else None
                b.update({"source": "fixed_rule", "rule": f"constant value {json.dumps(shown, ensure_ascii=False)}" if shown is not None
                          else "constant taken from the template"})
            bindings.append(b)
    bindings.append({"source": "portal_session", "target": "req.*.header.Cookie", "rule": "session cookies of the account (names only in connection)"})

    # outcome evidence: the effect step's response
    eff = next((s for s in reversed(steps) if s.get("verb") in WRITE_VERBS), steps[-1] if steps else None)
    ev = (eff or {}).get("response") or {}
    eff_ref = ref_of_har.get((eff or {}).get("har_index"))
    samples = {}
    for inp, spec in (rep.get("inputs") or {}).items():
        if spec.get("sample") not in (None, ""):
            samples[inp] = spec["sample"]
    resp = {"ref": eff_ref, "status": ev.get("status"), "mime": base_ct(ev.get("mime"))}
    if ev.get("title"):
        resp["title"] = template_text(ev["title"], samples)
    for k in ("tables", "json_keys", "file"):
        if ev.get(k):
            resp[k if k != "tables" else "table_columns"] = ev[k]
    if ev.get("echoes"):
        resp["echoes_inputs"] = sorted({caller.get((by_har.get(eff.get("har_index"), 0), k), (k,))[0] for k in ev["echoes"]})
    out = {"response": {k: v for k, v in resp.items() if v not in (None, [], "")}}
    if effect == "write":
        receipt = {}
        if ev.get("messages"):
            receipt["messages"] = [template_text(m, samples) for m in ev["messages"]]
        if ev.get("location"):
            receipt["redirect"] = template_url(ev["location"])
        if ev.get("json_keys"):
            receipt["json_keys"] = ev["json_keys"]
        out["receipt"] = receipt or None
        rb = readback(act, rep, reads)
        out["readback"] = rb
        # the receipt itself may carry the new record's id (redirect query or JSON key) that a read action takes
        ids = {norm(k): k for k, _ in parse_qsl(urlsplit(ev.get("location") or "").query)}
        ids.update({norm(k): k for k in ev.get("json_keys") or []})
        for rid, rinputs in reads:
            hit = next((ids[n] for p, sp in rinputs.items() for n in (norm(p), norm(sp.get("field"))) if n in ids), None)
            if hit and rid != op_key:
                out["confirm_from_receipt"] = {"action_id": rid, "how": "by_id",
                                               "id_from": ("receipt.redirect." if ev.get("location") else "receipt.json.") + hit}
                break
        out["verifiable_if_response_lost"] = bool(rb)
        out["basis"] = (f"run {rb['action_id']} ({rb['how']}) and look for the record" if rb else
                        "no read action in this mapping can show the record: a lost response cannot be checked")
        if not receipt:
            gaps.append("submit request identified; completion receipt unknown (the response shows no message, redirect or data)")
    else:
        has_data = any(ev.get(k) for k in ("tables", "json_keys", "file", "echoes"))
        out["basis"] = ("the response carries the data: " + ", ".join(k for k in ("tables", "json_keys", "file", "echoes") if ev.get(k))
                        if has_data else "only the page title/status; no table, JSON or file was found in the recorded response")
    return requests, bindings, out, gaps, effect


def readback(act, rep, reads):
    """A read action that can show the record this write touched: by the id the caller already has (update/delete),
    or by searching/listing with what the caller sent (create)."""
    mine = {norm(spec.get("label") or spec.get("field")): spec.get("sample") for spec in (rep.get("inputs") or {}).values()}
    mine_vals = {str(v) for v in mine.values() if v not in (None, "") and len(str(v)) >= 3}
    best = None
    for rid, rinputs in reads:
        keys = {norm(s.get("label") or s.get("field")) for s in rinputs.values()}
        vals = {str(s.get("sample")) for s in rinputs.values() if s.get("sample") not in (None, "")}
        if keys & set(mine) or vals & mine_vals:
            how = "by_id" if act.get("verb") in ("update", "delete") else "by_search"
            return {"action_id": rid, "how": how}
        if not rinputs and best is None:
            best = {"action_id": rid, "how": "by_listing"}
    return best


def build(mapping, replay):
    ops = replay.get("operations") or {}
    con = connection(mapping, replay)
    actions_out = []
    reads = [(k, v.get("inputs") or {}) for k, v in ops.items() if v.get("effect") == "read" and v.get("steps") and k.startswith("act_")]
    providers = {}
    for action in (mapping.get("actions") or {}).values():
        for step in operation_steps(action):
            if action.get("action_id") and action.get("revision") is not None and step.get("har_index") is not None:
                providers.setdefault(step["har_index"], set()).add((action["action_id"], action["revision"]))
    providers = {index: next(iter(items)) for index, items in providers.items() if len(items) == 1}
    for name, act in (mapping.get("actions") or {}).items():
        aid = act.get("action_id")
        if not aid or not operation_steps(act):
            continue
        op_key = aid if aid in ops else next((k for k, v in ops.items() if v.get("action") == name), aid)
        rep = ops.get(op_key) or {}
        requests, bindings, evidence, gaps, effect = build_action(name, act, op_key, rep, reads, providers)
        named_by = act.get("named_by") or "request"
        is_intent = re.match(r"^(intent|intenci[oó]n):", name or "", re.I)
        if named_by not in ("business_action", "rule") and not is_intent:
            who = ("the rules baseline could not match it to one of the person's business actions (run with a decider, "
                   "e.g. --decider openai, and the action list)") if mapping.get("decided_by") in (None, "baseline") else \
                  "the decider did not match it to any of the person's business actions (is it in --actions?)"
            gaps.insert(0, "business action not identified: named from the " + ("UI click" if named_by == "ui" else "request path") +
                        "; " + who)
        if act.get("variant_of"):
            main = (mapping.get("actions") or {}).get(act["variant_of"]) or {}
            gaps.append(f"labeled with the same business action as {main.get('action_id') or act['variant_of']} "
                        f"(\"{act['variant_of']}\") but uses a route or write request shape that action does not carry: "
                        "confirm whether it is its own business action or another way to do that one")
        kinds = [r["purpose"] for r in requests]
        actions_out.append({
            "action_id": aid, "revision": act.get("revision"), "status": "partial" if gaps else "complete", "gaps": gaps,
            "meaning": {"name": re.sub(r"^(intent|intenci[oó]n):\s*", "", name, flags=re.I), "effect": effect, "verb": act.get("verb"),
                        "changes_data": effect == "write",
                        "summary": f"{'Changes' if effect == 'write' else 'Reads'} portal data ({act.get('verb')}) in "
                                   f"{len(requests)} request(s): " + ", ".join(f"{r['ref']} {r['method']} {r['purpose']}" for r in requests),
                        "named_by": named_by, "usage_pct": act.get("usage_pct")},
            "requests": requests, "bindings": bindings, "fields": partition_fields(bindings), "connection": {"ref": ptr("connection"),
                                                                        "session": "end user account" if con["login"] else "none (public)"},
            "outcome_evidence": evidence})
    for f in mapping.get("unexecuted_forms") or []:
        aid = f.get("action_id")
        if not aid:
            continue
        rep = ops.get(aid) or {}
        effect = f.get("effect") or "write"
        reqs = [{"ref": "req.1", "purpose": "load_page", "method": "GET", "url": template_url(f.get("page"), absolute=True),
                 "template": "replay.json" + ptr("operations", aid, "form", "page")},
                {"ref": "req.2", "purpose": "submit" if effect == "write" else "fetch_data", "method": (f.get("method") or "GET").upper(),
                 "url": template_url(f.get("action"), absolute=True), "template": "replay.json" + ptr("operations", aid, "form"),
                 "example": "mapping.json" + ptr("unexecuted_forms", (mapping.get("unexecuted_forms") or []).index(f))}]
        binds = []
        by_field = {spec.get("field"): inp for inp, spec in (rep.get("inputs") or {}).items()}
        tgt = "query" if reqs[1]["method"] == "GET" else "body"
        for fld in f.get("fields") or []:
            if not fld.get("name"):
                continue
            t = f"req.2.{tgt}.{fld['name']}"
            if fld.get("type") in ("submit", "button", "image", "reset"):
                binds.append({"source": "fixed_rule", "target": t, "rule": f"submit control '{fld['name']}' is sent as pressed"})
            elif fld.get("type") == "hidden":
                binds.append({"source": "earlier_response", "from": "req.1.response", "target": t,
                              "rule": f"current value of hidden control '{fld['name']}' on the page"})
            elif fld.get("type") == "password":
                binds.append({"source": "portal_session", "target": t, "rule": "account password, resolved at runtime; never stored"})
            else:
                binds.append({"source": "caller", "input": by_field.get(fld["name"], fld["name"]), "label": fld.get("label") or None,
                              "type": "file" if fld.get("type") == "file" else "string", "required": bool(fld.get("required")), "target": t})
        binds.append({"source": "portal_session", "target": "req.*.header.Cookie", "rule": "session cookies of the account"})
        actions_out.append({
            "action_id": aid, "revision": f.get("revision"), "status": "partial",
            "gaps": ["form seen but never submitted while mapping (safe mode): the request is inferred from the HTML form, "
                     "with no recorded response, so the outcome evidence is unknown"],
            "meaning": {"name": rep.get("action") or (f.get("submits") or [f.get("id") or "submit"])[0], "effect": effect,
                        "verb": "write" if effect == "write" else "read", "changes_data": effect == "write",
                        "summary": f"Form on \"{f.get('page_title')}\" ({len(binds) - 1} fields)", "named_by": "form"},
            "requests": reqs, "bindings": binds, "fields": partition_fields(binds), "connection": {"ref": ptr("connection"),
                                                               "session": "end user account" if con["login"] else "none (public)"},
            "outcome_evidence": {"response": None, "basis": "not executed while mapping"}})
    return {"format": FORMAT, "site": mapping.get("site"), "origin": mapping.get("origin"),
            "decided_by": mapping.get("decided_by"),
            "rules": {"action_id": "names one business action on this portal; stays when the portal implementation changes",
                      "revision": "goes up when the mapping of that action changes (requests, bindings, evidence shape)",
                      "new_action_id": "only when the business action itself changes",
                      "not_in_id": ["caller inputs", "the account used"],
                      "registry": "mapping/action_registry.json"},
            "artifacts": {"templates": "replay.json", "examples": "mapping.json", "recording": "network.har (scrubbed)",
                          "integration_definition": "integration_definition.json"},
            "connection": con, "actions": actions_out}


def write(run_dir):
    mapping = json.load(open(os.path.join(run_dir, "mapping.json"), encoding="utf-8"))
    replay = json.load(open(os.path.join(run_dir, "replay.json"), encoding="utf-8"))
    h = build(mapping, replay)
    with open(os.path.join(run_dir, "handoff.json"), "w", encoding="utf-8") as f:
        json.dump(h, f, indent=2, ensure_ascii=False)
    return h


def summary(h):
    lines = []
    for a in h["actions"]:
        lines.append(f"  {a['action_id']} r{a['revision']} {a['status']:8} {a['meaning']['effect']:5} {a['meaning']['name'][:60]}"
                     + (f"  gap: {a['gaps'][0][:90]}" if a["gaps"] else ""))
    return "\n".join(lines)


if __name__ == "__main__":
    h = write(sys.argv[1])
    print(f"handoff.json: {len(h['actions'])} actions, {sum(a['status'] == 'partial' for a in h['actions'])} partial")
    print(summary(h))
