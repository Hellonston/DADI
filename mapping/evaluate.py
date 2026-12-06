#!/usr/bin/env python3
"""Compares decisions_per_request.json (mapper.py output) with labels.json (ground truth).
Usage: python3 evaluate.py capture_dir/decisions_per_request.json [dataset/labels.json]
Requests the mapper dropped in the deterministic filter count as 'not critical'.
With mapping.json next to the decisions, it also reports catalog coverage: every critical route (method-agnostic path
template) must reach an action of the catalog; a critical route no action carries is LOST. Works without labels."""
import json, os, re, sys
from urllib.parse import urlsplit


def catalog_routes(mapping):
    """Path templates the catalog's actions carry, plus the redirects their steps follow (the runner does those GETs)."""
    paths, redirects = set(), set()
    for act in (mapping.get("actions") or {}).values():
        for st in act.get("steps") or []:
            paths.add(st.get("path_template"))
            loc = (st.get("response") or {}).get("location")
            if loc:
                redirects.add(urlsplit(loc).path)
    return paths, redirects


def covered(path, routes):
    paths, redirects = routes
    pattern = re.compile("^" + re.sub(r"\\\{[^/]*?\\\}", "[^/]+", re.escape(path)) + "$")
    return path in paths or any(pattern.match(r) for r in redirects)


def coverage(pred_rows, mapping, gold_rows=None):
    routes = catalog_routes(mapping)
    crit = [r for r in pred_rows if r.get("critical") and r.get("role") != "auth" and r.get("path_template")]
    lost = {}
    for r in crit:
        if not covered(r["path_template"], routes):
            lost.setdefault(r["path_template"], []).append(r)
    total = {r["path_template"] for r in crit}
    print(f"catalog coverage {len(total) - len(lost)}/{len(total)} critical routes reach an action")
    for path, rs in lost.items():
        print(f"- LOST ROUTE: {path} ({len(rs)} critical request(s), business_action={rs[0].get('business_action')})")
    return len(total), len(lost)


pred_rows = json.load(open(sys.argv[1]))
pred = {r["index"]: r for r in pred_rows}
mapping_file = os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), "mapping.json")
if len(sys.argv) < 3:
    if not os.path.exists(mapping_file):
        sys.exit("usage: evaluate.py decisions_per_request.json [labels.json] (without labels, mapping.json must be next to it)")
    coverage(pred_rows, json.load(open(mapping_file)))
    sys.exit(0)
gold_file = json.load(open(sys.argv[2]))
gold = gold_file.get("labels") or gold_file.get("etiquetas")
tp = fp = fn = tn = 0
errors = []
field_scores = {field: [0, 0] for field in ("role", "verb")}
field_errors = []
for g in gold:
    p = pred.get(g["index"], {"critical": False, "role": "filtered", "verb": "none"})
    if g["critical"] and p["critical"]: tp += 1
    elif not g["critical"] and p["critical"]: fp += 1; errors.append(("FALSE POSITIVE", g, p))
    elif g["critical"] and not p["critical"]: fn += 1; errors.append(("MISSED", g, p))
    else: tn += 1
    for field, counts in field_scores.items():
        if g.get(field) is not None:
            guess = p.get(field)
            if field == "role" and guess == "filtered" and g[field] == "noise":
                guess = "noise"
            counts[1] += 1
            if g[field] == guess:
                counts[0] += 1
            else:
                field_errors.append((field, g, guess))
prec = tp / (tp + fp) if tp + fp else 0
rec = tp / (tp + fn) if tp + fn else 0
print(f"{len(gold)} requests | actually critical {tp+fn} | predicted {tp+fp}")
print(f"precision {prec:.2f}  recall {rec:.2f}  (tp={tp} fp={fp} fn={fn} tn={tn})")
for field, (correct, total) in field_scores.items():
    if total:
        print(f"{field} accuracy {correct / total:.2f}  ({correct}/{total} labeled)")
for kind, g, p in errors:
    print(f"- {kind}: #{g['index']} {g.get('method', '')} {g.get('url', '')[-55:]} | real={g.get('role')}/{g.get('business_action')} pred={p['role']}")
for field, g, guess in field_errors:
    print(f"- {field.upper()} MISMATCH: #{g['index']} | real={g[field]} pred={guess}")
if os.path.exists(mapping_file):
    coverage(pred_rows, json.load(open(mapping_file)))
