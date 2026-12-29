"""The Python client over the real service, expressions/evaluate.mjs."""
import math
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "lib"))
import expressions  # noqa: E402

CONTEXT = {
    "github": {"event_name": "push", "actor_id": "1234567", "ref": "refs/heads/main"},
    "needs": {
        "scope": {"result": "success", "outputs": {"jobs": '["test","lint"]'}},
        "test": {"result": "failure", "outputs": {}},
    },
    "inputs": {"release": False},
}


def setUpModule():
    # CI installs the service's dependency before it runs this file, so there
    # a missing one fails; a checkout that has not run `npm ci` skips.
    installed = (ROOT / "expressions" / "node_modules" / "@actions" / "expressions").is_dir()
    if not installed and not os.environ.get("CI"):
        raise unittest.SkipTest("run `npm ci` in expressions/ first")


class EvaluatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.evaluator = expressions.Evaluator()
        cls.addClassCleanup(cls.evaluator.close)

    def test_an_expression_evaluates_to_the_value_actions_gives_it(self):
        cases = [
            ("github.event_name == 'push'", True),
            ("${{ github.actor_id }}", "1234567"),
            ("github.actor_id == 1234567", True),
            ("github.missing.deeper", None),
            ("fromJSON(needs.scope.outputs.jobs)", ["test", "lint"]),
            ("needs.test", {"result": "failure", "outputs": {}}),
            ("contains(needs.*.result, 'failure')", True),
            ("inputs.release && 'release' || 'check'", "check"),
            ("'it''s a ''test'''", "it's a 'test'"),
            ("0x10", 16),
            ("1.5", 1.5),
        ]
        for expression, expected in cases:
            with self.subTest(expression):
                self.assertEqual(self.evaluator.evaluate(expression, CONTEXT), expected)

    def test_numbers_json_does_not_carry_arrive_as_floats(self):
        self.assertTrue(math.isnan(self.evaluator.evaluate("NaN", CONTEXT)))
        self.assertEqual(self.evaluator.evaluate("Infinity", CONTEXT), math.inf)
        self.assertEqual(self.evaluator.evaluate("-Infinity", CONTEXT), -math.inf)

    def test_status_functions_return_what_the_caller_states(self):
        failed = {"success": False, "failure": True, "cancelled": False}
        self.assertIs(self.evaluator.evaluate("success()", CONTEXT), True)
        self.assertIs(self.evaluator.evaluate("success()", CONTEXT, failed), False)
        self.assertIs(self.evaluator.evaluate("failure() && !cancelled()", CONTEXT, failed), True)
        self.assertIs(self.evaluator.evaluate("always()", CONTEXT, failed), True)

    def test_an_expression_actions_would_refuse_raises_and_the_next_is_answered(self):
        cases = {
            "github.event_name ==": "Unexpected end of expression",
            "hashFiles('go.sum')": "Unrecognized function",
            # A context the caller did not supply is one the expression may not name.
            "vars.DEPLOY == 'on'": "Unrecognized named-value: 'vars'",
            "": "the expression is empty",
        }
        for expression, message in cases.items():
            with self.subTest(expression), self.assertRaisesRegex(expressions.ExpressionError, message):
                self.evaluator.evaluate(expression, CONTEXT)
        self.assertIs(self.evaluator.evaluate("true", CONTEXT), True)

    def test_a_job_runs_as_actions_decides_from_its_if_and_what_it_needs(self):
        passed = {"scope": "success"}
        failed = {"scope": "success", "test": "failure"}
        skipped = {"scope": "success", "test": "skipped"}
        cases = [
            # (if, the results of every job upstream, cancelled, whether the job runs)
            (None, passed, False, True),
            (None, failed, False, False),
            (None, skipped, False, False),
            (None, passed, True, False),
            ("github.event_name == 'push'", passed, False, True),
            ("github.event_name == 'pull_request'", passed, False, False),
            # An if that calls no status function has success() put in front of it.
            ("github.event_name == 'push'", failed, False, False),
            ("github.event_name == 'push'", skipped, False, False),
            ("always()", failed, False, True),
            ("always()", passed, True, True),
            ("${{ always() }}", failed, False, True),
            ("failure()", failed, False, True),
            ("failure()", passed, False, False),
            ("cancelled()", passed, True, True),
            ("!cancelled() && needs.scope.result == 'success'", failed, False, True),
            ("!cancelled() && needs.scope.result == 'success'", passed, True, False),
            ("!cancelled() && needs.test.result == 'success'", failed, False, False),
            ("success() || github.ref == 'refs/heads/main'", failed, False, True),
            # A string that names a status function calls none.
            ("github.event_name != 'success()'", failed, False, False),
        ]
        for gate, results, cancelled, expected in cases:
            with self.subTest(gate=gate, results=results, cancelled=cancelled):
                self.assertIs(self.evaluator.job_runs(gate, CONTEXT, results, cancelled), expected)
        # An if is checked before it is decided, whatever happened upstream.
        with self.assertRaises(expressions.ExpressionError):
            self.evaluator.job_runs("vars.DEPLOY == 'on'", CONTEXT, failed)

    def test_calls_status_finds_a_status_function_anywhere_in_an_expression(self):
        cases = {
            "success()": True,
            "github.event_name == 'push' && !cancelled()": True,
            "contains('false', failure())": True,
            "ALWAYS ( )": True,
            "github.event_name == 'push'": False,
            "needs.success.result == 'success()'": False,
        }
        for expression, expected in cases.items():
            with self.subTest(expression):
                self.assertIs(self.evaluator.calls_status(expression), expected)


class LifecycleTests(unittest.TestCase):
    def test_a_closed_evaluator_refuses_and_closing_twice_is_fine(self):
        with expressions.Evaluator() as evaluator:
            self.assertIs(evaluator.evaluate("true", {}), True)
        evaluator.close()
        with self.assertRaisesRegex(expressions.EvaluatorError, "closed"):
            evaluator.evaluate("true", {})

    def test_a_node_that_is_not_there_is_an_evaluator_error(self):
        with self.assertRaisesRegex(expressions.EvaluatorError, "starting no-such-node-binary"):
            expressions.Evaluator(node="no-such-node-binary")

    def test_a_service_that_leaves_before_it_answers_is_an_evaluator_error(self):
        with tempfile.TemporaryDirectory() as scratch:
            leaves = Path(scratch) / "node"
            leaves.write_text("#!/bin/sh\nexit 3\n")
            leaves.chmod(0o755)
            with expressions.Evaluator(node=str(leaves)) as evaluator, \
                    self.assertRaisesRegex(expressions.EvaluatorError, "exited with status 3 before it answered"):
                evaluator.evaluate("true", {})


class JobStatusTests(unittest.TestCase):
    def test_status_follows_the_results_upstream(self):
        cases = [
            ({}, False, {"success": True, "failure": False, "cancelled": False}),
            ({"a": "success", "b": "success"}, False, {"success": True, "failure": False, "cancelled": False}),
            ({"a": "success", "b": "failure"}, False, {"success": False, "failure": True, "cancelled": False}),
            ({"a": "skipped"}, False, {"success": False, "failure": False, "cancelled": False}),
            ({"a": "cancelled"}, True, {"success": False, "failure": False, "cancelled": True}),
            ({"a": "success"}, True, {"success": False, "failure": False, "cancelled": True}),
        ]
        for results, cancelled, expected in cases:
            with self.subTest(results=results, cancelled=cancelled):
                self.assertEqual(expressions.job_status(results, cancelled), expected)


if __name__ == "__main__":
    unittest.main()
