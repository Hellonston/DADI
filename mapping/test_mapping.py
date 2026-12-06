import os
import tempfile
import unittest
from unittest.mock import patch

import deciders
import mapper


class MappingTests(unittest.TestCase):
    def test_dependencies_require_same_run_and_a_consumed_value(self):
        url = "https://portal.example.com"

        def call(path, text="", *, run=0, pass_="pass1", body=None):
            return dict(run=run, capture_pass=pass_, url=url + path, path=path.split("?")[0],
                        host="portal.example.com", status=200, referer=None, res_mime="text/html",
                        res_text=text, res_headers=[], res_hdr={}, req_headers={}, req_body=body)

        unrelated = call("/intro", '<a href="/another?scope=company">Other page</a>')
        state = '<input type="hidden" name="csrf" value="long-csrf-token">'
        provider = call("/records", state)
        unrelated_use = call("/search?scope=company")
        same_run_use = call("/records", body={"csrf": "long-csrf-token"})
        other_pass_use = call("/records", pass_="pass2", body={"csrf": "long-csrf-token"})
        other_run_use = call("/records", run=1, body={"csrf": "long-csrf-token"})
        mapper.find_dependencies([unrelated, provider, unrelated_use, same_run_use, other_pass_use, other_run_use])
        self.assertEqual(unrelated_use["depends_on"], [])
        self.assertEqual(same_run_use["depends_on"], [
            {"field": "body.csrf", "from_call": 1, "from_response_path": "html.input.csrf"},
        ])
        self.assertEqual(other_pass_use["depends_on"], [])
        self.assertEqual(other_run_use["depends_on"], [])

    def test_confidence_and_invalid_probability_fall_back_per_field(self):
        payload = {"answers": [
            {"type": "choice", "name": "role", "choice": "noise", "confidence": 0.25},
            {"type": "choice", "name": "verb", "choice": "read", "confidence": 0.9},
            {"type": "predicate", "name": "critical", "probability": True},
            {"type": "refusal", "name": "business_action"},
        ]}
        call = dict(method="GET", url="https://portal.example.com/results", path="/results", req_body=None, req_headers={},
                    res_json={}, res_text="", status=200, res_mime="application/json", res_hdr={}, polling=False,
                    html_evidence={}, resource_type=None, ui_action=None, prev=None, next=None, depends_on=[],
                    sends_secret=False)
        with patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), patch.object(deciders, "post", return_value=payload):
            out = mapper.decide_with("openai", call, "find records", ["find records"], "portal.example.com")
        self.assertEqual(out["source"], "mixed")
        self.assertEqual(out["role"], "business_read")
        self.assertEqual(out["field_sources"]["role"], {"source": "baseline", "reason": "low_confidence", "confidence": 0.25})
        self.assertEqual(out["field_sources"]["critical"]["reason"], "invalid_probability")
        self.assertEqual(out["field_sources"]["business_action"]["reason"], "missing_or_refused")
        self.assertEqual(out["field_sources"]["verb"], {"source": "openai", "reason": None, "confidence": 0.9})
        for invalid in (float("nan"), float("inf"), -0.1, 1.1, False, "0.9"):
            self.assertFalse(deciders.probability(invalid))

    def test_cache_separates_evidence_task_model_and_opt_out(self):
        payload = {"answers": [
            {"type": "choice", "name": "role", "choice": "business_read"},
            {"type": "choice", "name": "verb", "choice": "read"},
            {"type": "predicate", "name": "critical", "probability": 0.9},
        ]}

        def ask(summary, task="read results", cache=None):
            state = {"request": {"url": "/results"}, "response": {"summary": summary}}
            return deciders.ask("openai", state, task, [], mapper.ROLES, mapper.VERBS, cache_dir=cache)

        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}), \
                patch.object(deciders, "post", return_value=payload) as post:
            self.assertFalse(ask("result A", cache=directory).get("cache_hit", False))
            self.assertTrue(ask("result A", cache=directory)["cache_hit"])
            self.assertFalse(ask("result B", cache=directory).get("cache_hit", False))
            self.assertFalse(ask("result A", task="another task", cache=directory).get("cache_hit", False))
            with patch.dict(os.environ, {"DADI_OPENAI_MODEL": "different-model"}):
                self.assertFalse(ask("result A", cache=directory).get("cache_hit", False))
            self.assertFalse(ask("result A").get("cache_hit", False))
            self.assertEqual(post.call_count, 5)

    def test_shared_label_keeps_every_critical_route(self):
        import json, subprocess, sys
        table = lambda h: f"<table><tr><th>{h}</th><th>Date</th></tr><tr><td>Example</td><td>2026-01-01</td></tr></table>"
        page = lambda t, b: f"<!doctype html><title>{t}</title><main><h1>{t}</h1>{b}</main>"
        paths = [("/regulations/search.php?type=law", page("Regulations", table("Regulation"))),
                 ("/records/view.php?id=7", page("Record", table("Field"))),
                 ("/regulations/search.php?type=decree", page("Regulations", table("Regulation"))),
                 ("/records/view.php?id=9", page("Record", table("Field"))),
                 ("/regulations/resolutions.php?year=2025", page("Resolutions", table("Resolution")))]
        entries = [{"startedDateTime": f"2026-01-01T00:00:0{i}.000Z", "_resourceType": "document", "_dadiPass": "pass1",
                    "_dadiAction": 0, "request": {"method": "GET", "url": "https://portal.example.com" + p, "headers": []},
                    "response": {"status": 200, "headers": [], "content": {"mimeType": "text/html", "text": t}}}
                   for i, (p, t) in enumerate(paths)]
        here = os.path.dirname(os.path.abspath(__file__))
        with tempfile.TemporaryDirectory() as d:
            json.dump({"log": {"entries": entries}}, open(os.path.join(d, "network.har"), "w"))
            open(os.path.join(d, "actions.jsonl"), "w").write(json.dumps(
                {"i": 0, "t": 1767225600000, "pass": "pass1", "kind": "start", "page": "https://portal.example.com/"}))
            env = {**os.environ, "OPENAI_API_KEY": "", "OPENROUTER_API_KEY": ""}
            subprocess.run([sys.executable, os.path.join(here, "mapper.py"), d, "--task", "Search regulations and view records",
                            "--actions", "search regulations,view record", "--decider", "rules", "--quiet",
                            "--registry", os.path.join(d, "registry.json")], check=True, capture_output=True, env=env)
            acts = json.load(open(os.path.join(d, "mapping.json")))["actions"]
            self.assertEqual({n: [s["path_template"] for s in a["steps"]] for n, a in acts.items()}, {
                "search regulations": ["/regulations/search.php"],
                "search regulations (resolutions.php)": ["/regulations/resolutions.php"],
                "view record": ["/records/view.php"]})
            self.assertEqual(acts["search regulations (resolutions.php)"]["variant_of"], "search regulations")
            handoff = {a["meaning"]["name"]: a for a in json.load(open(os.path.join(d, "handoff.json")))["actions"]}
            self.assertEqual(handoff["search regulations (resolutions.php)"]["status"], "partial")
            self.assertEqual(handoff["search regulations"]["status"], "complete")
            out = subprocess.run([sys.executable, os.path.join(here, "evaluate.py"), os.path.join(d, "decisions_per_request.json")],
                                 check=True, capture_output=True, text=True).stdout
            self.assertIn("catalog coverage 3/3 critical routes reach an action", out)

if __name__ == "__main__":
    unittest.main()
