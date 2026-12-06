#!/usr/bin/env python3
"""Score request-level business action decisions against reviewed HAR labels."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import parse_qsl, urlsplit


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BUSINESS_ROLES = {"business_read", "business_write"}
VERBS = {"create", "read", "update", "delete"}
COUNTS = ("requests", "ignored", "tp", "fp", "fn", "verb_correct")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode("utf-8")).hexdigest()


def request_ids(entries):
    ids = []
    occurrences = Counter()
    for entry in entries:
        request = entry["request"]
        url = urlsplit(request["url"])
        path = re.sub(r"%[0-9a-fA-F]{2}", lambda m: m[0].upper(), url.path or "/")
        query = sorted(parse_qsl(url.query, keep_blank_values=True))
        post = request.get("postData") or {}
        mime = post.get("mimeType", "").split(";", 1)[0].strip().lower()
        body = post.get("text")
        if body is None:
            body = sorted((p["name"], p.get("value", ""), p.get("fileName", "")) for p in post.get("params", []))
        elif mime == "application/x-www-form-urlencoded":
            body = sorted(parse_qsl(body, keep_blank_values=True))
        elif mime == "application/json" or mime.endswith("+json"):
            try:
                body = json.loads(body)
            except ValueError:
                pass
        signature = digest([url.netloc.lower(), query, mime, body])[:16]
        key = f"{request['method'].upper()} {path} @{signature}"
        occurrences[key] += 1
        ids.append(f"{key} #{occurrences[key]}")
    return ids


def metrics(counts):
    tp, fp, fn = (counts[k] for k in ("tp", "fp", "fn"))
    return {
        **counts,
        "precision": tp / (tp + fp) if tp + fp else 0.0,
        "recall": tp / (tp + fn) if tp + fn else 0.0,
        "f1": 2 * tp / (2 * tp + fp + fn) if tp + fp + fn else 0.0,
        "verb_accuracy": counts["verb_correct"] / tp if tp else None,
    }


def validate_gold(ids, gold):
    if digest(sorted(ids)) != gold["request_set_sha256"]:
        raise ValueError("HAR request set changed; review the gold file against this HAR")
    actions, uncertain = gold["actions"], gold.get("uncertain", {})
    unknown = (actions.keys() | uncertain.keys()) - set(ids)
    if unknown or actions.keys() & uncertain.keys():
        raise ValueError("gold keys must be present in the HAR and not both labeled and uncertain")
    if any(action["verb"] not in VERBS for action in actions.values()):
        raise ValueError("gold business verbs must be create, read, update or delete")


def score_capture(ids, gold, decisions):
    validate_gold(ids, gold)
    actions, uncertain = gold["actions"], gold.get("uncertain", {})
    predictions = {}
    for row in decisions:
        index = row["index"]
        if type(index) is not int or not 0 <= index < len(ids) or index in predictions:
            raise ValueError(f"invalid or duplicate decision index: {index}")
        predictions[index] = row

    counts = dict.fromkeys(COUNTS, 0)
    counts.update(requests=len(ids), ignored=len(uncertain))
    fp, fn, wrong_verb = [], [], []
    for index, key in enumerate(ids):
        if key in uncertain:
            continue
        row = predictions.get(index)
        predicted = row is not None and row["critical"] and row["role"] in BUSINESS_ROLES
        expected = actions.get(key)
        detail = {"index": index, "request": key}
        if row is not None:
            detail.update(predicted_role=row["role"], predicted_verb=row["verb"])
        if expected is not None:
            detail["expected"] = expected
        if predicted and expected is not None:
            counts["tp"] += 1
            if row["verb"] == expected["verb"]:
                counts["verb_correct"] += 1
            else:
                wrong_verb.append(detail)
        elif predicted:
            counts["fp"] += 1
            fp.append(detail)
        elif expected is not None:
            counts["fn"] += 1
            fn.append(detail)
    return {
        "metrics": metrics(counts),
        "false_positives": fp,
        "false_negatives": fn,
        "verb_errors": wrong_verb,
        "uncertain": uncertain,
        "decision_sources": dict(Counter(row.get("decided_by", "unknown") for row in decisions)),
    }


def run_mapper(har, gold, decider):
    with tempfile.TemporaryDirectory(prefix="dadi-eval-") as directory:
        work = Path(directory)
        shutil.copyfile(har, work / har.name)
        for name in ("forms.json", f"actions{har.stem.replace('network', '')}.jsonl"):
            source = har.with_name(name)
            if source.is_file():
                shutil.copyfile(source, work / name)
        command = [
            sys.executable, str(HERE.parent / "mapper.py"), str(work), "--quiet",
            "--decider", decider, "--registry", str(work / "registry.json"),
        ]
        task = ROOT / gold["task_file"] if "task_file" in gold else har.with_name("task.md")
        if "task_file" in gold or task.is_file():
            command.extend(["--task-file", str(task)])
        if gold.get("site"):
            command.extend(["--site", gold["site"]])
        subprocess.run(command, stdout=subprocess.DEVNULL, check=True)
        return read_json(work / "decisions_per_request.json")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gold", type=Path, action="append", help="gold JSON; repeat to select captures (default: all bundled)")
    parser.add_argument("--decider", choices=("rules", "openai", "jev"), default="rules")
    parser.add_argument("--decisions", type=Path, help="score existing decisions_per_request.json for one --gold HAR")
    parser.add_argument("--min-f1", type=float, help="exit 1 if aggregate micro F1 falls below this threshold (0–1)")
    args = parser.parse_args()
    gold_files = args.gold or sorted((HERE / "gold").glob("*.json"))
    if args.decisions is not None and len(gold_files) != 1:
        parser.error("--decisions requires exactly one --gold")
    if args.min_f1 is not None and not 0 <= args.min_f1 <= 1:
        parser.error("--min-f1 must be between 0 and 1")

    captures = {}
    for path in gold_files:
        try:
            gold = read_json(path)
            capture = gold["har"]
            if capture in captures:
                raise ValueError("capture supplied more than once")
            har = ROOT / capture
            ids = request_ids(read_json(har)["log"]["entries"])
            validate_gold(ids, gold)
            decisions = read_json(args.decisions) if args.decisions else run_mapper(har, gold, args.decider)
            captures[capture] = score_capture(ids, gold, decisions)
        except (OSError, KeyError, ValueError, subprocess.CalledProcessError) as exc:
            parser.error(f"{path}: {exc}")
    if not captures:
        parser.error("no gold files found")

    aggregate = metrics({k: sum(r["metrics"][k] for r in captures.values()) for k in COUNTS})
    print(json.dumps({
        "decider": args.decider if args.decisions is None else "precomputed",
        "aggregate": aggregate,
        "captures": captures,
    }, indent=2, ensure_ascii=False))
    return int(args.min_f1 is not None and aggregate["f1"] < args.min_f1)


if __name__ == "__main__":
    sys.exit(main())
