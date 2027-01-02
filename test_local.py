import io
import json
from pathlib import Path
import sqlite3
import tempfile
import argparse
import subprocess
import unittest
from unittest.mock import patch

import local
from report import render


class LocalTests(unittest.TestCase):
    def test_loaded_instance_only(self):
        for identifier in ("requested", "other"):
            response = {"models": [{"key": "requested", "loaded_instances": [{"id": identifier}]}]}
            with patch.object(local.HTTP, "open", return_value=io.BytesIO(json.dumps(response).encode())):
                if identifier == "requested":
                    local.loaded("requested")
                else:
                    with self.assertRaises(RuntimeError):
                        local.loaded("requested")

    def test_gateway_private_ephemeral_key(self):
        with tempfile.TemporaryDirectory() as d, patch.object(local.subprocess, "Popen") as start:
            root = Path(d)
            local.gateway("connectllm", root, 25000, None)
            first = start.call_args.kwargs["env"]
            local.gateway("connectllm", root, 25000, None)
            second = start.call_args.kwargs["env"]
            key = "CONNECTLLM_LEDGER_KEY"
            self.assertEqual(set(first), {"HOME", "PATH", key})
            self.assertEqual(len(first[key]), 64)
            self.assertTrue(first[key] != second[key])
            config = (root / "gateway.toml").read_text()
            self.assertIn('bind = "127.0.0.1:25000"', config)
            self.assertIn('base_url = "http://127.0.0.1:1234/v1"', config)
            self.assertFalse(first[key] in config)

    def test_resume_pins_and_atomic_save(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            args = argparse.Namespace(plan=root / "plan.json", strategy=root, memory=None,
                                      model="qwen", evaluations=6, seconds=30)
            plan = [{"repo": ".", "challenge": "test"}]
            local.save(args.plan, plan)
            with patch.object(subprocess, "check_output", return_value="a" * 40):
                initial = local.identity(args, plan)
                self.assertEqual(initial, local.identity(args, plan))
                args.evaluations = 10
                self.assertNotEqual(initial, local.identity(args, plan))
            args.evaluations = 6
            with patch.object(subprocess, "check_output", return_value="b" * 40):
                self.assertNotEqual(initial, local.identity(args, plan))
            self.assertFalse(args.plan.with_suffix(".tmp").exists())

    def test_invalid_cycle_is_distinct_from_gateway_failure(self):
        with tempfile.TemporaryDirectory() as d, patch("local.subprocess.Popen") as start:
            child = start.return_value
            child.returncode = 1
            child.communicate.return_value = ("", "error: No valid proposals in cycle")
            with self.assertRaises(local.NoProposals):
                local.execute(Path(d), ["bun"], 10)
            child.communicate.return_value = ("", "unexpected")
            with self.assertRaisesRegex(RuntimeError, "Runner stopped"):
                local.execute(Path(d), ["bun"], 10)
            self.assertNotIn("CONNECTLLM_LEDGER_KEY", start.call_args.kwargs["env"])

    def test_report_is_scoped_and_escaped(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            plan = root / "plan.json"
            plan.write_text('[{"repo":"repo","challenge":"test"}]')
            challenge = root / "repo/challenges/test"
            challenge.mkdir(parents=True)
            (challenge / "aptllm.json").write_text('{"metric":"<script>","direction":"max"}')
            journal = root / "repo/.aptllm"
            journal.mkdir()
            db = sqlite3.connect(journal / "history.sqlite")
            db.execute("CREATE TABLE trials(scope,job,body)")
            for scope in ["private", "correct"]:
                db.execute("INSERT INTO trials VALUES(?,?,?)",
                           (scope, "a", json.dumps(dict(id=scope, score=2))))
            db.commit()
            db.close()
            summary = dict(repository="repo", model="<img>", validProposals=1, challenge="test",
                           baseline=1, best=2, review=dict(state="tie", scope="correct", jobs=["a"]))
            (root / "01.json").write_text(json.dumps(summary))
            self.assertEqual(render(plan, root), 1)
            html = (root / "index.html").read_text()
            self.assertIn("correct", html)
            summary["review"].update(metric="Committed cost",direction="min",state="passed")
            (root / "01.json").write_text(json.dumps(summary))
            (challenge / "aptllm.json").write_text('{"metric":"Later checkout","direction":"max"}')
            bundle = root / "review-01"
            bundle.mkdir()
            (bundle / "candidate.patch").write_text("interrupted")
            render(plan,root)
            page=(root / "index.html").read_text()
            self.assertIn("Committed cost",page)
            self.assertIn("Development · min",page)
            self.assertNotIn("Later checkout",page)
            self.assertNotIn(">Patch</a>",page)
            self.assertNotIn("private", html)
            self.assertNotIn("<script>", html)
            self.assertNotIn("<img>", html)


if __name__ == "__main__":
    unittest.main()
