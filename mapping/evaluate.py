#!/usr/bin/env python3
"""Compares decisions_per_request.json (mapper.py output) with labels.json (ground truth).
Usage: python3 evaluate.py capture_dir/decisions_per_request.json dataset/labels.json
Requests the mapper dropped in the deterministic filter count as 'not critical'."""
import json, sys
pred = {r["index"]: r for r in json.load(open(sys.argv[1]))}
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
