"""Stable business action ids (act_N) and their revisions, kept across mapping runs.

The builder looks an action up by (actionId, revision):
- actionId names the business action ("change guide status" on this portal), never the implementation: it stays
  the same when the portal's URLs, buttons or tokens change. Caller inputs (which guide) and the account used are
  never part of it.
- revision goes up by one each time the mapping of that action changes (other requests, other bindings).
- A different business action gets a new actionId.

Matching a mapped action to the registry, in this order, always within the same site:
1. same business action name (when the name is a business action: from the person's task, the decider or a capture intent) and verb;
2. same request signature (universal.request_signature: the request that carries the effect) and verb.
   This keeps the id when only the name changed.
Otherwise it is a new business action: the next act_N.
A form the explorer saw and did not submit has the generic verb "write": it matches the same request once a later run
executes it (create/update/delete), so seeing a form and then submitting it never makes two ids.

The registry is a JSON file (default mapping/action_registry.json, or --registry / DADI_REGISTRY).
"""
import hashlib, json, os, re, sys, unicodedata
from datetime import date
from urllib.parse import urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import universal as U  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_PATH = os.path.join(HERE, "action_registry.json")


WRITES = ("create", "update", "delete", "write")


def site_key(site):
    """The portal a site names, as a store key ("127.0.0.1:8770" and "127.0.0.1-8770" are one portal)."""
    k = re.sub(r"^[^a-z0-9]+|-+$", "", re.sub(r"[^a-z0-9._-]+", "-", str(site).lower()))[:81]
    return k or "portal"


def verb_matches(a, b):
    """Same verb, or a not-yet-submitted form ("write") and the executed write it turns into."""
    return a == b or (("write" in (a, b)) and a in WRITES and b in WRITES)


def _sig_key(s):
    return re.sub(r"__(create|update|delete|write)_", "__write_", str(s), count=1)


def norm_name(name):
    t = unicodedata.normalize("NFKD", str(name or "")).encode("ascii", "ignore").decode().lower()
    t = re.sub(r"^(intent|intencion):\s*", "", t)
    return re.sub(r"[^a-z0-9]+", " ", t).strip()


def fingerprint(obj):
    return hashlib.sha1(json.dumps(obj, sort_keys=True, ensure_ascii=True).encode()).hexdigest()[:16]


def _const(f):
    v = f.get("sample")
    if f.get("kind") == "constant" and isinstance(v, (str, int, float, bool)) and len(str(v)) <= 40 and not str(v).startswith("<opaque"):
        return v
    return None


def action_shape(verb, steps):
    """What the revision follows: the mapping's structure (requests, where every value comes from), not the run's
    values, ids, timings, labels or the decider's probabilities."""
    out = []
    for st in steps:
        page = st.get("page")
        out.append({"method": st.get("method"), "path": st.get("path_template"), "query": sorted(st.get("query") or []),
                    "content_type": (st.get("content_type") or "").split(";")[0].strip().lower() or None,
                    "body_kind": st.get("body_kind"), "page": U.template_path(urlsplit(page).path) if page else None,
                    "fields": sorted([k, f.get("kind"), f.get("source"), f.get("origin"), _const(f)]
                                     for k, f in (st.get("fields") or {}).items() if f.get("kind") != "timestamp")})
    return {"verb": verb, "steps": out}


def form_shape(form):
    return {"method": (form.get("method") or "GET").upper(), "action": U.template_path(urlsplit(form.get("action") or "").path),
            "effect": form.get("effect"), "fields": sorted([x.get("name"), x.get("type")] for x in form.get("fields") or [] if x.get("name"))}


def load(path=None):
    path = path or os.environ.get("DADI_REGISTRY") or DEFAULT_PATH
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            reg = json.load(f)
    else:
        reg = {"format": "dadi.action_registry/1", "next_id": 1, "actions": {}}
    reg["_path"] = path
    return reg


def save(reg):
    path = reg.pop("_path")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(reg, f, indent=1, ensure_ascii=False)
        f.write("\n")
    reg["_path"] = path
    return path


def assign(reg, site, items, run=None):
    """items: [{"name", "verb", "named", "signature", "fingerprint"}] in order of appearance.
    Returns [{"action_id", "revision", "change"}] with change in new | same | revised."""
    claimed, out = set(), []
    today = date.today().isoformat()
    for it in items:
        sk = site_key(site)
        cands = [e for e in reg["actions"].values()
                 if site_key(e["site"]) == sk and verb_matches(e["verb"], it["verb"]) and e["action_id"] not in claimed]
        nm = norm_name(it["name"])
        match = None
        if it["named"]:
            match = next((e for e in cands if e["verb"] == it["verb"] and nm in e["names"]), None)
        if match is None:
            match = next((e for e in cands if e["verb"] == it["verb"] and it["signature"] in e["signatures"]), None)
        if match is None:
            match = next((e for e in cands if e["verb"] != it["verb"]
                          and any(_sig_key(s) == _sig_key(it["signature"]) for s in e["signatures"])), None)
        if match is None:
            aid = f"act_{reg['next_id']}"
            reg["next_id"] += 1
            match = reg["actions"][aid] = {
                "action_id": aid, "site": site, "verb": it["verb"], "name": it["name"], "names": [], "signatures": [],
                "revision": 1, "fingerprint": it["fingerprint"],
                "history": [{"revision": 1, "fingerprint": it["fingerprint"], "mapped_at": today, "run": run}]}
            change = "new"
        elif match["fingerprint"] != it["fingerprint"]:
            match["revision"] += 1
            match["fingerprint"] = it["fingerprint"]
            match["history"].append({"revision": match["revision"], "fingerprint": it["fingerprint"], "mapped_at": today, "run": run})
            change = "revised"
        else:
            change = "same"
        if match["verb"] == "write" and it["verb"] != "write":
            match["verb"] = it["verb"]   # the form was submitted: its verb is now known
        if it["named"]:
            if nm not in match["names"]:
                match["names"].append(nm)
            match["name"] = it["name"]
        if it["signature"] not in match["signatures"]:
            match["signatures"].append(it["signature"])
        claimed.add(match["action_id"])
        out.append({"action_id": match["action_id"], "revision": match["revision"], "change": change})
    return out
