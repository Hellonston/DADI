from contextlib import redirect_stdout
import io
import json
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from mapping.eval import score
from mapping.eval.score import digest, request_ids, score_capture, validate_gold


def entry(url, body=None):
    request = {"method": "GET" if body is None else "POST", "url": url}
    if body is not None:
        request["postData"] = {"mimeType": "application/x-www-form-urlencoded", "text": body}
    return {"request": request}


def decision(index, role, verb, critical=True):
    return {"index": index, "critical": critical, "role": role, "verb": verb}


class ScoreTests(unittest.TestCase):
    def test_request_identity_normalizes_parameter_order_and_distinguishes_actions(self):
        base = "https://example.test/form"
        a, b, c, d = request_ids([
            entry(base + "?b=2&a=1", "state=1&action=search"),
            entry(base + "?a=1&b=2", "action=search&state=1"),
            entry(base + "?a=1&b=2", "action=save&state=1"),
            entry(base + "?b=2&a=3", "action=search&state=1"),
        ])
        self.assertEqual(a.rsplit(" ", 1)[0], b.rsplit(" ", 1)[0])
        self.assertTrue(a.endswith("#1"))
        self.assertTrue(b.endswith("#2"))
        self.assertEqual(len({a.rsplit(" ", 1)[0], c.rsplit(" ", 1)[0], d.rsplit(" ", 1)[0]}), 3)

    def test_scores_filtered_requests_verb_errors_and_uncertainty(self):
        entries = [entry(f"https://example.test/{i}") for i in range(7)]
        ids = request_ids(entries)
        gold = {
            "request_set_sha256": digest(sorted(ids)),
            "actions": {ids[i]: {"verb": "read"} for i in (0, 1, 2)},
            "uncertain": {ids[4]: "Unclear whether domain data is displayed"},
        }
        report = score_capture(entries, gold, [
            decision(6, "business_read", "read", critical=False),
            decision(5, "auth", "auth"),
            decision(4, "business_read", "read"),
            decision(3, "business_write", "update"),
            decision(1, "business_write", "create"),
            decision(0, "business_read", "read"),
        ])
        self.assertEqual(report["metrics"], {
            "requests": 7, "ignored": 1, "tp": 2, "fp": 1, "fn": 1, "verb_correct": 1,
            "precision": 2/3, "recall": 2/3, "f1": 2/3, "verb_accuracy": 0.5,
        })
        self.assertEqual(report["false_positives"][0]["request"], ids[3])
        self.assertEqual(report["false_negatives"][0]["request"], ids[2])
        self.assertEqual(report["verb_errors"][0]["request"], ids[1])
        self.assertEqual(report["uncertain"], gold["uncertain"])

    def test_stale_gold_and_bad_decision_indices_are_rejected(self):
        entries = [entry("https://example.test/single")]
        ids = request_ids(entries)
        gold = {"request_set_sha256": digest(sorted(ids)), "actions": {}}
        with self.assertRaisesRegex(ValueError, "request set changed"):
            score_capture([entry("https://example.test/other")], gold, [])
        row = decision(0, "business_read", "read")
        with self.assertRaisesRegex(ValueError, "duplicate decision index"):
            score_capture(entries, gold, [row, row])
        with self.assertRaisesRegex(ValueError, "decision index"):
            score_capture(entries, gold, [decision(1, "business_read", "read")])

    def test_workflow_preservation_and_hard_negative_business_false_positives(self):
        entries = [entry(f"https://example.test/{i}") for i in range(7)]
        entries[2]["response"] = {"status": 303}
        ids = request_ids(entries)
        gold = {
            "request_set_sha256": digest(sorted(ids)),
            "actions": {ids[5]: {"verb": "read"}},
            "workflow_steps": {
                ids[0]: {"kind": "auth", "note": "Login"},
                ids[1]: {"kind": "viewstate", "note": "Dependency"},
                ids[2]: {"kind": "redirect", "note": "Redirect source"},
                ids[3]: {"kind": "form_prep", "note": "Unreferenced"},
            },
            "hard_negatives": {
                ids[4]: {"kind": "http_200_error", "note": "Error body"},
                ids[6]: {"kind": "off_task", "note": "Other table"},
            },
        }
        mapping = {"login": {"har_index": 0}, "actions": {"query": {"steps": [
            {"har_index": 2, "response": {"location": "/5"}},
            {"har_index": 5, "depends_on": [{"from_har_index": 1}, {"from_har_index": 0}]},
        ]}}}
        rows = [decision(i, "business_read", "read") for i in (1, 4, 5)]
        rows.append(decision(6, "business_read", "read", critical=False))
        report = score_capture(entries, gold, rows, mapping)
        self.assertEqual(report["metrics"]["fp"], 2)
        self.assertEqual(report["workflow_steps"], {
            "total": 4, "false_positives": 1, "fp_ids": [ids[1]], "preserved_in_mapping": 3,
        })
        self.assertEqual(report["hard_negatives"], {
            "total": 2, "false_positives": 1, "fp_ids": [ids[4]],
            "unsubmitted_forms_total": 0, "unsubmitted_forms_leaked": 0,
        })
        self.assertIsNone(score_capture(entries, gold, rows)["workflow_steps"]["preserved_in_mapping"])

    def test_unsubmitted_form_leaks_only_when_origin_method_and_path_match_a_catalog_step(self):
        entries = [entry("https://example.test/search?q=1")]
        gold = {
            "request_set_sha256": digest(sorted(request_ids(entries))),
            "actions": {},
            "unsubmitted_forms": [
                {"method": "POST", "action": "https://example.test/search?mode=form", "note": "Not submitted"},
                {"method": "POST", "action": "https://other.example.test/search", "note": "Not submitted"},
                {"method": "POST", "action": "/save", "note": "Not submitted"},
            ],
        }
        mapping = {
            "actions": {"query": {"steps": [{"har_index": 0}, {"url": "https://example.test/search?q=2"}]}},
            "unexecuted_forms": [{"action": "/save"}],
        }
        self.assertEqual(score_capture(entries, gold, [], mapping)["hard_negatives"]["unsubmitted_forms_leaked"], 0)
        mapping["actions"]["query"]["steps"][1]["method"] = "post"
        report = score_capture(entries, gold, [], mapping)
        self.assertEqual(report["hard_negatives"]["unsubmitted_forms_total"], 3)
        self.assertEqual(report["hard_negatives"]["unsubmitted_forms_leaked"], 1)
        self.assertIsNone(score_capture(entries, gold, [])["hard_negatives"]["unsubmitted_forms_leaked"])
        self.assertIsNone(report["discovery"]["discovery_recall"])

    def test_login_preserves_the_matching_get_before_the_submission(self):
        page = "https://example.test/login?flow=active"
        entries = [entry(page), entry(page + "&other=1"), entry(page, "user=example"), entry(page)]
        ids = request_ids(entries)
        gold = {
            "request_set_sha256": digest(sorted(ids)),
            "actions": {},
            "workflow_steps": {key: {"kind": "auth", "note": "Login workflow"} for key in ids},
        }
        for login in ({"page": page, "url": "https://example.test/submit"}, {"url": page}):
            mapping = {"login": {"har_index": 2, **login}}
            self.assertEqual(score.catalog_evidence(entries, mapping)[2], {0, 2})
            self.assertEqual(score_capture(entries, gold, [], mapping)["workflow_steps"]["preserved_in_mapping"], 2)

    def test_discovery_matches_catalog_indices_or_exact_resolved_redirect_url(self):
        entries = [entry("https://example.test/calendar/index.php" + query) for query in (
            "?date=1", "?date=1&edition=42", "?date=1&edition=43", "?date=2&edition=44",
        )]
        entries[0]["response"] = {"status": 302}
        ids = request_ids(entries)
        gold = {
            "request_set_sha256": digest(sorted(ids)),
            "actions": {key: {"verb": "read", "action": f"read-{i}"} for i, key in enumerate(ids[1:])},
            "expected_actions": [
                {"id": "redirected", "verb": "read", "request_ids": [ids[1]]},
                {"id": "wrong-query", "verb": "read", "request_ids": [ids[2]]},
                {"id": "direct", "verb": "read", "request_ids": [ids[3]]},
            ],
        }
        mapping = {"actions": {"query": {"verb": "read", "steps": [
            {"har_index": 0, "response": {"location": "index.php?date=1&edition=42"}},
            {"har_index": 3},
        ]}}}
        decisions = [decision(2, "business_read", "read")]
        self.assertEqual(score_capture(entries, gold, decisions, mapping)["discovery"], {
            "expected": 3, "discovered": 2, "discovery_recall": 2 / 3, "missed_actions": ["wrong-query"],
        })
        self.assertEqual(score_capture(entries, gold, decisions)["discovery"], {
            "expected": 3, "discovered": 1, "discovery_recall": 1 / 3, "missed_actions": ["redirected", "direct"],
        })
        entries[0]["response"]["status"] = 200
        self.assertEqual(score_capture(entries, gold, decisions, mapping)["discovery"]["missed_actions"],
                         ["redirected", "wrong-query"])
        mapping["actions"]["query"]["verb"] = "create"
        self.assertEqual(score_capture(entries, gold, decisions, mapping)["discovery"]["missed_actions"],
                         ["redirected", "wrong-query", "direct"])

    def test_legacy_expected_actions_are_grouped_by_action_name(self):
        entries = [entry(f"https://example.test/{i}") for i in range(3)]
        ids = request_ids(entries)
        gold = {"request_set_sha256": digest(sorted(ids)), "actions": {
            ids[0]: {"verb": "create", "action": "receipt"},
            ids[1]: {"verb": "read", "action": "receipt"},
            ids[2]: {"verb": "read", "action": "other"},
        }}
        result = score_capture(entries, gold, [decision(1, "business_read", "read")])
        self.assertEqual(result["discovery"], {
            "expected": 2, "discovered": 1, "discovery_recall": 0.5, "missed_actions": ["other"],
        })

    def test_rejects_invalid_new_labels(self):
        ids = request_ids([entry(f"https://example.test/{i}") for i in range(3)])
        gold = {"request_set_sha256": digest(sorted(ids)), "actions": {ids[0]: {"verb": "read"}},
                "uncertain": {ids[1]: "Ambiguous"}}
        valid = {"id": "query", "verb": "read", "request_ids": [ids[0]]}
        for field, value in (
            ("split", "test"),
            ("workflow_steps", {ids[0]: {"kind": "auth", "note": "overlap"}}),
            ("workflow_steps", {ids[2]: {"kind": "wrong", "note": "unknown kind"}}),
            ("hard_negatives", {ids[1]: {"kind": "off_task", "note": "overlap"}}),
            ("hard_negatives", {"unknown": {"kind": "off_task", "note": "unknown request"}}),
            ("hard_negatives", {ids[2]: {"kind": "off_task"}}),
            ("expected_actions", [valid, valid]),
            ("expected_actions", [{**valid, "verb": "auth"}]),
            ("expected_actions", [{**valid, "request_ids": ["unknown"]}]),
            ("expected_actions", [{**valid, "request_ids": []}]),
            ("unsubmitted_forms", [{"method": "POST", "action": "/save"}]),
        ):
            with self.subTest(field=field, value=value), self.assertRaisesRegex(ValueError, field):
                validate_gold(ids, {**gold, field: value})

    def test_portal_macro_pools_captures_and_omits_undefined_rates(self):
        def capture(portal, tp, fp, fn):
            entries = [entry(f"https://example.test/{i}") for i in range(tp + fp + fn)]
            ids = request_ids(entries)
            gold = {
                "portal": portal, "request_set_sha256": digest(sorted(ids)),
                "actions": {key: {"verb": "read"} for key in ids[:tp] + ids[tp + fp:]},
            }
            return score_capture(entries, gold, [decision(i, "business_read", "read") for i in range(tp + fp)])

        reports = [capture("a", 1, 0, 0), capture("a", 1, 2, 0),
                   capture("b", 0, 0, 1), capture("c", 0, 0, 0)]
        portals = score.summarize_portals(reports)
        self.assertEqual(portals["a"]["aggregate"]["precision"], 0.5)
        self.assertEqual(score.macro_by_portal(portals), {
            "precision": 0.5, "recall": 0.5, "f1": 1 / 3, "discovery_recall": 0.5, "portals_counted": 3,
        })

    def test_cli_split_filters_gold_before_running_mapper(self):
        for split, expected_count, dev, holdout in (("all", 9, 6, 3), ("dev", 6, 6, 0), ("holdout", 3, 0, 3)):
            with self.subTest(split=split), patch("sys.argv", ["score.py", "--split", split]), \
                    patch.object(score, "run_mapper", return_value=([], {})) as mapper, \
                    redirect_stdout(io.StringIO()) as output:
                self.assertEqual(score.main(), 0)
                report = json.loads(output.getvalue())
                self.assertEqual(mapper.call_count, expected_count)
                self.assertEqual(len(report["captures"]), expected_count)
                self.assertEqual(sum(c["split"] == "dev" for c in report["captures"].values()), dev)
                self.assertEqual(sum(c["split"] == "holdout" for c in report["captures"].values()), holdout)
                for name in ("dev", "holdout"):
                    self.assertEqual(report["splits"][name]["aggregate"]["requests"], sum(
                        c["metrics"]["requests"] for c in report["captures"].values() if c["split"] == name
                    ))

    def test_all_nine_bundled_gold_files_validate_against_hars(self):
        holdout = {"pensiones_filters", "sii_uf", "hard_negatives"}
        dev = {"admissions_workday", "operator_workday", "portal_php", "cmf",
               "diario_oficial_with_edition", "diario_oficial_no_edition"}
        files = list((score.HERE / "gold").glob("*.json"))
        self.assertEqual({path.stem for path in files}, dev | holdout)
        for path in files:
            with self.subTest(gold=path.name):
                gold = score.read_json(path)
                validate_gold(request_ids(score.read_json(score.ROOT / gold["har"])["log"]["entries"]), gold)
                self.assertEqual(gold["split"], "holdout" if path.stem in holdout else "dev")
                self.assertIn("portal", gold)
                self.assertIn("workflow_steps", gold)
                self.assertIn("hard_negatives", gold)

    def test_bundled_splits_are_disjoint_and_duplicate_pairs_agree_across_captures(self):
        portals = {split: set() for split in score.SPLITS}
        hosts = {split: set() for split in score.SPLITS}
        pairs = {split: set() for split in score.SPLITS}
        occurrences = {}
        for path in sorted((score.HERE / "gold").glob("*.json")):
            gold = score.read_json(path)
            split = gold["split"]
            portals[split].add(gold["portal"])
            entries = score.read_json(score.ROOT / gold["har"])["log"]["entries"]
            for index, (row, request_id) in enumerate(zip(entries, request_ids(entries))):
                url = row["request"]["url"]
                hosts[split].add(urlsplit(url).hostname)
                response = row["response"]
                content = response["content"]
                identity = request_id.rsplit(" #", 1)[0]
                pair = (identity, response["status"], digest((content.get("encoding"), content.get("text"))))
                pairs[split].add(pair)

                label = ("unlabeled", None)
                for field in ("actions", "workflow_steps", "hard_negatives", "uncertain"):
                    if request_id in gold.get(field, {}):
                        value = gold[field][request_id]
                        label = (field, value.get("kind", value.get("verb")) if field != "uncertain" else None)
                        break
                occurrences.setdefault(pair, []).append((path.stem, index, url, label))

        for name, values in (("portals", portals), ("hosts", hosts), ("pairs", pairs)):
            with self.subTest(shared=name):
                self.assertEqual(values["dev"] & values["holdout"], set())
        for records in occurrences.values():
            if len({capture for capture, _, _, _ in records}) > 1:
                self.assertEqual(len({record[-1] for record in records}), 1, records)


if __name__ == "__main__":
    unittest.main()
