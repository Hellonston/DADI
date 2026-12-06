import unittest

from mapping.eval.score import digest, request_ids, score_capture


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
        ids = request_ids([entry(f"https://example.test/{i}") for i in range(7)])
        gold = {
            "request_set_sha256": digest(sorted(ids)),
            "actions": {ids[i]: {"verb": "read"} for i in (0, 1, 2)},
            "uncertain": {ids[4]: "Unclear whether domain data is displayed"},
        }
        report = score_capture(ids, gold, [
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
        ids = request_ids([entry("https://example.test/single")])
        gold = {"request_set_sha256": digest(sorted(ids)), "actions": {}}
        with self.assertRaisesRegex(ValueError, "request set changed"):
            score_capture(request_ids([entry("https://example.test/other")]), gold, [])
        row = decision(0, "business_read", "read")
        with self.assertRaisesRegex(ValueError, "duplicate decision index"):
            score_capture(ids, gold, [row, row])
        with self.assertRaisesRegex(ValueError, "decision index"):
            score_capture(ids, gold, [decision(1, "business_read", "read")])


if __name__ == "__main__":
    unittest.main()
