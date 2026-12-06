#!/usr/bin/env python3
"""Score business decisions, workflow steps, and discovery against reviewed HAR labels."""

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
from urllib.parse import parse_qsl, urldefrag, urljoin, urlsplit


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BUSINESS_ROLES = {"business_read", "business_write"}
VERBS = {"create", "read", "update", "delete"}
COUNTS = ("requests", "ignored", "tp", "fp", "fn", "verb_correct")
SPLITS = ("dev", "holdout")
WORKFLOW_KINDS = {"auth", "csrf", "viewstate", "redirect", "form_prep"}
NEGATIVE_KINDS = {"http_200_error", "unsubmitted_form", "ui_support", "off_task", "empty_result"}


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
    known = set(ids)
    if (actions.keys() | uncertain.keys()) - known or actions.keys() & uncertain.keys():
        raise ValueError("gold keys must be present in the HAR and not both labeled and uncertain")
    if any(action["verb"] not in VERBS for action in actions.values()):
        raise ValueError("gold business verbs must be create, read, update or delete")
    if gold.get("split", "dev") not in SPLITS:
        raise ValueError("split must be dev or holdout")
    if "portal" in gold and not nonempty_string(gold["portal"]):
        raise ValueError("portal must be a nonempty string")
    for field, kinds in (("workflow_steps", WORKFLOW_KINDS), ("hard_negatives", NEGATIVE_KINDS)):
        labels = gold.get(field, {})
        if not isinstance(labels, dict):
            raise ValueError(f"{field} must be an object")
        if labels.keys() - known or labels.keys() & (actions.keys() | uncertain.keys()):
            raise ValueError(f"{field} keys must be in the HAR and disjoint from actions and uncertain")
        for label in labels.values():
            if (not isinstance(label, dict) or not isinstance(label.get("kind"), str) or label["kind"] not in kinds
                    or not nonempty_string(label.get("note"))):
                raise ValueError(f"{field} labels must have a valid kind and a note")

    expected = gold.get("expected_actions", [])
    if not isinstance(expected, list):
        raise ValueError("expected_actions must be a list")
    names = set()
    for action in expected:
        if not isinstance(action, dict) or not nonempty_string(action.get("id")) or action["id"] in names:
            raise ValueError("expected_actions must have unique, nonempty ids")
        names.add(action["id"])
        if not isinstance(action.get("verb"), str) or action["verb"] not in VERBS:
            raise ValueError("expected_actions must have valid business verbs")
        references = action.get("request_ids")
        if (not isinstance(references, list) or not references
                or any(not isinstance(key, str) or key not in known for key in references)):
            raise ValueError("expected_actions request_ids must be a nonempty list of HAR request ids")

    forms = gold.get("unsubmitted_forms", [])
    if not isinstance(forms, list) or any(
        not isinstance(form, dict) or not all(nonempty_string(form.get(key)) for key in ("method", "action", "note"))
        for form in forms
    ):
        raise ValueError("unsubmitted_forms must be a list of forms with a method, action and note")


def nonempty_string(value):
    return isinstance(value, str) and bool(value.strip())


def expected_actions(gold):
    if "expected_actions" in gold:
        return gold["expected_actions"]
    groups = {}
    for key, action in gold["actions"].items():
        name = action.get("action") or key
        group = groups.setdefault(name, {"id": name, "verb": action["verb"], "request_ids": []})
        group["request_ids"].append(key)
    return list(groups.values())


def form_identity(url, method, base=""):
    try:
        target = urlsplit(urljoin(base, url))
        if target.scheme not in ("http", "https") or not target.hostname or not method:
            return None
        port = target.port or (443 if target.scheme == "https" else 80)
        return (target.scheme, target.hostname, port, method.upper(), target.path or "/")
    except ValueError:
        return None


def catalog_evidence(entries, mapping):
    """Collect request and redirect matches by catalog action verb, workflow references, and step paths."""
    indices, destinations, preserved, paths = set(), set(), set(), set()
    login = mapping.get("login") or {}
    index = login.get("har_index")
    if type(index) is int and 0 <= index < len(entries):
        preserved.add(index)
        page = login.get("page") or login.get("url")
        if page:
            target = urldefrag(page).url
            for i in range(index - 1, -1, -1):
                request = entries[i]["request"]
                if request["method"].upper() == "GET" and urldefrag(request["url"]).url == target:
                    preserved.add(i)
                    break
    for action in (mapping.get("actions") or {}).values():
        verb = action.get("verb")
        for step in action.get("steps") or []:
            index = step.get("har_index")
            entry = entries[index] if type(index) is int and 0 <= index < len(entries) else {}
            request = entry.get("request", {})
            recorded = request.get("url", "")
            if recorded:
                indices.add((index, verb))
            source = step.get("recorded_url") or recorded or step.get("url") or step.get("path_template") or ""
            method = step.get("method") or request.get("method")
            identity = form_identity(source, method, recorded)
            if identity:
                paths.add(identity)
            for dependency in step.get("depends_on") or []:
                preserved.add(dependency.get("from_har_index"))
            response = step.get("response") or {}
            captured = entry.get("response") or {}
            status = captured.get("status", response.get("status"))
            location = next((h["value"] for h in captured.get("headers", []) if h["name"].lower() == "location"),
                            response.get("location"))
            if isinstance(status, int) and 300 <= status < 400 and isinstance(location, str) and location.strip():
                preserved.add(index)
                destinations.add((urldefrag(urljoin(source, location)).url, verb))
    return indices, destinations, preserved, paths


def discovery_report(expected, missed):
    discovered = expected - len(missed)
    return {
        "expected": expected,
        "discovered": discovered,
        "discovery_recall": discovered / expected if expected else None,
        "missed_actions": missed,
    }


def score_capture(har_entries, gold, decisions, mapping=None):
    ids = request_ids(har_entries)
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
    business_indices = set()
    for index, key in enumerate(ids):
        if key in uncertain:
            continue
        row = predictions.get(index)
        predicted = row is not None and row["critical"] and row["role"] in BUSINESS_ROLES
        if predicted:
            business_indices.add(index)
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
    workflow = gold.get("workflow_steps", {})
    negatives = gold.get("hard_negatives", {})
    forms = gold.get("unsubmitted_forms", [])
    workflow_fp = [row["request"] for row in fp if row["request"] in workflow]
    negative_fp = [row["request"] for row in fp if row["request"] in negatives]
    preserved_count = leaked = None
    expected = expected_actions(gold)
    missed = []
    if mapping is not None:
        indices, destinations, preserved, paths = catalog_evidence(har_entries, mapping)
        preserved_count = sum(key in workflow and i in preserved for i, key in enumerate(ids))
        origins = {identity[:3]: entry["request"]["url"] for entry in har_entries
                   if (identity := form_identity(entry["request"]["url"], "GET"))}
        base = next(iter(origins.values())) if len(origins) == 1 else ""
        leaked = sum(form_identity(form["action"], form["method"], form.get("page") or base) in paths
                     for form in forms)
        for action in expected:
            verb = action["verb"]
            if not any((i, verb) in indices or (urldefrag(entry["request"]["url"]).url, verb) in destinations
                       for i, entry in enumerate(har_entries) if ids[i] in action["request_ids"]):
                missed.append(action["id"])
    else:
        discovered_ids = {ids[i] for i in business_indices}
        missed = [action["id"] for action in expected if discovered_ids.isdisjoint(action["request_ids"])]
    return {
        "portal": gold.get("portal") or gold.get("site") or (
            urlsplit(har_entries[0]["request"]["url"]).hostname if har_entries else None
        ) or "unknown",
        "split": gold.get("split", "dev"),
        "metrics": metrics(counts),
        "false_positives": fp,
        "false_negatives": fn,
        "verb_errors": wrong_verb,
        "uncertain": uncertain,
        "decision_sources": dict(Counter(row.get("decided_by", "unknown") for row in decisions)),
        "workflow_steps": {
            "total": len(workflow),
            "false_positives": len(workflow_fp),
            "fp_ids": workflow_fp,
            "preserved_in_mapping": preserved_count,
        },
        "hard_negatives": {
            "total": len(negatives),
            "false_positives": len(negative_fp),
            "fp_ids": negative_fp,
            "unsubmitted_forms_total": len(forms),
            "unsubmitted_forms_leaked": leaked,
        },
        "discovery": discovery_report(len(expected), missed),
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
        mapping = work / "mapping.json"
        return read_json(work / "decisions_per_request.json"), read_json(mapping) if mapping.is_file() else None


def summarize(captures):
    business = [capture["metrics"] for capture in captures]
    discoveries = [capture["discovery"] for capture in captures]
    workflow = [capture["workflow_steps"] for capture in captures]
    negatives = [capture["hard_negatives"] for capture in captures]

    def sum_known(rows, key):
        values = [row[key] for row in rows]
        return sum(values) if all(value is not None for value in values) else None

    def false_positives(rows):
        return {
            "total": sum(row["total"] for row in rows),
            "false_positives": sum(row["false_positives"] for row in rows),
            "fp_ids": [key for row in rows for key in row["fp_ids"]],
        }

    return {
        "aggregate": metrics({key: sum(row[key] for row in business) for key in COUNTS}),
        "discovery": discovery_report(
            sum(row["expected"] for row in discoveries),
            [name for row in discoveries for name in row["missed_actions"]],
        ),
        "workflow_steps": {
            **false_positives(workflow),
            "preserved_in_mapping": sum_known(workflow, "preserved_in_mapping"),
        },
        "hard_negatives": {
            **false_positives(negatives),
            "unsubmitted_forms_total": sum(row["unsubmitted_forms_total"] for row in negatives),
            "unsubmitted_forms_leaked": sum_known(negatives, "unsubmitted_forms_leaked"),
        },
    }


def summarize_portals(captures):
    groups = {}
    for capture in captures:
        groups.setdefault(capture["portal"], []).append(capture)
    return {portal: summarize(group) for portal, group in groups.items()}


def macro_by_portal(portals):
    def average(values):
        return sum(values) / len(values) if values else None

    business = [portal["aggregate"] for portal in portals.values()]
    discovery = [portal["discovery"]["discovery_recall"] for portal in portals.values()]
    return {
        "precision": average([row["precision"] for row in business if row["tp"] + row["fp"]]),
        "recall": average([row["recall"] for row in business if row["tp"] + row["fn"]]),
        "f1": average([row["f1"] for row in business if row["tp"] + row["fp"] + row["fn"]]),
        "discovery_recall": average([value for value in discovery if value is not None]),
        "portals_counted": len(portals),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gold", type=Path, action="append", help="gold JSON; repeat to select captures (default: all bundled)")
    parser.add_argument("--decider", choices=("rules", "openai", "jev"), default="rules")
    parser.add_argument("--decisions", type=Path, help="score existing decisions_per_request.json for one --gold HAR")
    parser.add_argument("--min-f1", type=float, help="exit 1 if aggregate micro F1 falls below this threshold (0–1)")
    parser.add_argument("--split", choices=("all", *SPLITS), default="all", help="score only the selected split")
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
            if args.split != "all" and gold.get("split", "dev") != args.split:
                continue
            capture = gold["har"]
            if capture in captures:
                raise ValueError("capture supplied more than once")
            har = ROOT / capture
            entries = read_json(har)["log"]["entries"]
            validate_gold(request_ids(entries), gold)
            decisions, mapping = (read_json(args.decisions), None) if args.decisions else run_mapper(har, gold, args.decider)
            captures[capture] = score_capture(entries, gold, decisions, mapping)
        except (OSError, KeyError, TypeError, ValueError, subprocess.CalledProcessError) as exc:
            parser.error(f"{path}: {exc}")
    if not captures:
        parser.error("no gold files found for the selected split")

    overall = summarize(captures.values())
    portals = summarize_portals(captures.values())
    splits = {}
    for split in SPLITS:
        group = [capture for capture in captures.values() if capture["split"] == split]
        splits[split] = {**summarize(group), "macro_by_portal": macro_by_portal(summarize_portals(group))}
    print(json.dumps({
        "decider": args.decider if args.decisions is None else "precomputed",
        **overall,
        "portals": portals,
        "macro_by_portal": macro_by_portal(portals),
        "splits": splits,
        "captures": captures,
    }, indent=2, ensure_ascii=False))
    return int(args.min_f1 is not None and overall["aggregate"]["f1"] < args.min_f1)


if __name__ == "__main__":
    sys.exit(main())
