from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "lib"))
import workflow_jobs  # noqa: E402

WORKFLOW = """\
name: CI
on:
  push:
x-trusted: &trusted >-
  github.actor == 'owner'
  && github.event_name != 'pull_request'
jobs:
  scope:
    runs-on: x
    steps:
      - run: echo
  lint:
    # A comment inside the job.
    needs: scope
    if: contains(needs.scope.outputs.jobs, '"lint"') # the scope chose it
    runs-on: x
    steps:
      - if: runner.os == 'Linux'
        run: echo
  test:
    needs: [scope, lint]
    if: ${{ !cancelled() && needs.scope.result == 'success' }}
    runs-on: x
    steps:
      - name: Report
        if: >-
          failure()
          && github.event_name == 'push'
        run: |
          if: not a step's if
  publish:
    needs:
      - test
      - scope # for its outputs
    if: *trusted
    runs-on: x

  "quoted":
    if: 'github.ref == ''refs/heads/main'''
    runs-on: x
env:
  A: b
"""

ACTION = """\
name: Composite
runs:
  using: composite
  steps:
    - if: inputs.mode == 'a'
      run: echo
      shell: bash
    - &shared
      if: inputs.mode == 'b'
      run: echo
      shell: bash
    - *shared
"""


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.workflow = workflow_jobs.Workflow(WORKFLOW)

    def test_jobs_are_listed_in_file_order(self):
        self.assertEqual(self.workflow.jobs(), ["scope", "lint", "test", "publish", "quoted"])

    def test_a_jobs_text_is_its_lines_up_to_the_next_job(self):
        self.assertEqual(self.workflow.text("scope"), "    runs-on: x\n    steps:\n      - run: echo\n")
        self.assertTrue(self.workflow.text("lint").startswith("    # A comment inside the job.\n    needs: scope\n"))
        self.assertTrue(self.workflow.text("publish").endswith("    if: *trusted\n    runs-on: x\n\n"))
        # The last job ends where the jobs do.
        self.assertEqual(self.workflow.text("quoted"), "    if: 'github.ref == ''refs/heads/main'''\n    runs-on: x\n")
        crlf = workflow_jobs.Workflow(WORKFLOW.replace("\n", "\r\n"))
        self.assertEqual(crlf.text("scope"), "    runs-on: x\r\n    steps:\r\n      - run: echo\r\n")

    def test_a_gate_is_the_jobs_if_as_yaml_reads_it(self):
        cases = {
            "scope": None,
            "lint": "contains(needs.scope.outputs.jobs, '\"lint\"')",
            "test": "${{ !cancelled() && needs.scope.result == 'success' }}",
            # An alias is its anchor's text, here a folded scalar.
            "publish": "github.actor == 'owner' && github.event_name != 'pull_request'",
            "quoted": "github.ref == 'refs/heads/main'",
        }
        for name, expected in cases.items():
            with self.subTest(name):
                self.assertEqual(self.workflow.gate(name), expected)

    def test_needs_is_one_id_or_a_list(self):
        cases = {"scope": [], "lint": ["scope"], "test": ["scope", "lint"], "publish": ["test", "scope"]}
        for name, expected in cases.items():
            with self.subTest(name):
                self.assertEqual(self.workflow.needs(name), expected)

    def test_upstream_follows_needs_nearest_first(self):
        self.assertEqual(self.workflow.upstream("publish"), ["test", "scope", "lint"])
        self.assertEqual(self.workflow.upstream("scope"), [])

    def test_conditions_are_every_if_of_a_job_or_step_in_file_order(self):
        self.assertEqual(workflow_jobs.conditions(WORKFLOW), [
            "contains(needs.scope.outputs.jobs, '\"lint\"')",
            "runner.os == 'Linux'",
            "${{ !cancelled() && needs.scope.result == 'success' }}",
            "failure() && github.event_name == 'push'",
            "github.actor == 'owner' && github.event_name != 'pull_request'",
            "github.ref == 'refs/heads/main'",
        ])
        # A step that is an alias is its anchor, whose if is listed once.
        self.assertEqual(workflow_jobs.conditions(ACTION), ["inputs.mode == 'a'", "inputs.mode == 'b'"])

    def test_an_anchored_scalar_is_read_behind_its_anchor(self):
        text = "jobs:\n  a:\n    if: &main github.ref == 'refs/heads/main'\n  b:\n    if: *main\n"
        workflow = workflow_jobs.Workflow(text)
        self.assertEqual(workflow.gate("a"), "github.ref == 'refs/heads/main'")
        self.assertEqual(workflow.gate("b"), "github.ref == 'refs/heads/main'")
        # An alias names the nearest anchor of its name above it.
        again = text + "  c:\n    if: &main always()\n  d:\n    if: *main\n"
        self.assertEqual(workflow_jobs.Workflow(again).gate("d"), "always()")
        self.assertEqual(workflow_jobs.Workflow(again).gate("b"), "github.ref == 'refs/heads/main'")

    def test_a_value_is_read_in_whichever_style_it_is_written(self):
        job = "jobs:\n  a:\n"
        gates = {
            "a job written as a flow mapping": ("jobs:\n  a: {runs-on: x, if: always()}\n", "always()"),
            "an if that runs past its line": (job + "    if: github.ref == 'x'\n      && always()\n", "github.ref == 'x' && always()"),
            "a quoted if that runs past its line": (job + "    if: \"github.ref == 'x'\n      && always()\"\n",
                                                    "github.ref == 'x' && always()"),
            "an if below its key": (job + "    if:\n      always()\n", "always()"),
            "an if YAML gives another type": (job + "    if: true\n", "true"),
        }
        for name, (text, expected) in gates.items():
            with self.subTest(name):
                self.assertEqual(workflow_jobs.Workflow(text).gate("a"), expected)
        needs = {
            "a list that runs past its line": (job + "    needs: [b,\n      c]\n", ["b", "c"]),
            "an alias of a list": ("x: &both [b, c]\n" + job + "    needs: *both\n", ["b", "c"]),
            "a list that holds none": (job + "    needs: []\n", []),
        }
        for name, (text, expected) in needs.items():
            with self.subTest(name):
                self.assertEqual(workflow_jobs.Workflow(text).needs("a"), expected)
        steps = "runs:\n  steps:\n"
        listed = {
            "a step written as a flow mapping": (steps + "    - {if: always(), run: echo}\n", ["always()"]),
            "a job written as a flow mapping": ("jobs:\n  a: {if: always(), steps: [{if: failure()}]}\n", ["always()", "failure()"]),
            "a step's if that runs past its line": (steps + "    - if: always()\n        && true\n", ["always() && true"]),
            "jobs that are an alias": ("x: &all\n  a:\n    if: always()\njobs: *all\n", ["always()"]),
            "a job that is an alias of another": ("jobs:\n  a: &a\n    if: always()\n    steps:\n      - if: failure()\n  b: *a\n",
                                                  ["always()", "failure()"]),
            # Only a job's steps and an action's are steps.
            "an input called steps": ("jobs:\n  a:\n    steps:\n      - uses: x\n        with:\n          steps:\n            - if: no\n", []),
            "an action that runs no steps": ("runs:\n  using: node24\n  main: index.js\n", []),
        }
        for name, (text, expected) in listed.items():
            with self.subTest(name):
                self.assertEqual(workflow_jobs.conditions(text), expected)

    def test_what_is_not_read_is_an_error(self):
        job = "jobs:\n  a:\n"
        cases = {
            "no jobs": ("on: push\n", lambda w: w.jobs(), "no jobs"),
            "an unknown job": (job + "    runs-on: x\n", lambda w: w.gate("b"), "no job b"),
            "a file that is not read whole": ("jobs:\n  *shared\n  a:\n    runs-on: x\n", lambda w: w.jobs(), "not read whole"),
            "a job ID written twice": (job + "    runs-on: x\n  a:\n    runs-on: y\n", lambda w: w.jobs(), "not read whole"),
            "a top-level key written twice": ("on: push\non: pull_request\n" + job + "    runs-on: x\n", lambda w: w.jobs(),
                                              "not read as one mapping"),
            "jobs that are a list": ("jobs:\n  - a\n", lambda w: w.jobs(), "line 1: jobs is not read as a mapping"),
            "a job that is an alias with no anchor": ("jobs:\n  a: *other\n", lambda w: w.needs("a"), "line 2: job a"),
            "a job that holds a merge key": ("x: &base\n  runs-on: x\n" + job + "    <<: *base\n", lambda w: w.gate("a"), "line 4: job a"),
            "an if behind a tag": (job + "    if: !cancelled()\n", lambda w: w.gate("a"), "line 3: the if of job a"),
            "an if that holds nothing": (job + "    if:\n    runs-on: x\n", lambda w: w.gate("a"), "line 3: the if of job a"),
            "an if that is a flow sequence": (job + "    if: [a]\n", lambda w: w.gate("a"), "line 3: the if of job a"),
            "an alias with no anchor above it": (job + "    if: *later\n  b:\n    if: &later always()\n", lambda w: w.gate("a"),
                                                 "line 3: the if of job a"),
            # The line is the one the value is written on.
            "an alias of a mapping": ("x: &shape\n  k: v\n" + job + "    if: *shape\n", lambda w: w.gate("a"), "line 1: the if of job a"),
            "needs as a mapping": (job + "    needs:\n      b: c\n", lambda w: w.needs("a"), "line 3: the needs of job a"),
            "needs as a list of lists": (job + "    needs:\n      - [b]\n", lambda w: w.needs("a"), "line 3: the needs of job a"),
            "needs that holds nothing": (job + "    needs:\n    runs-on: x\n", lambda w: w.needs("a"), "line 3: the needs of job a"),
            "needs that is an alias with no anchor": (job + "    needs: *other\n", lambda w: w.needs("a"), "line 3: the needs of job a"),
            "the text of a job written as a flow mapping": ("jobs:\n  a: {runs-on: x}\n", lambda w: w.text("a"), "job a is not written"),
            "the text of a job of jobs written as a flow mapping": ("jobs: {a: {runs-on: x}}\n", lambda w: w.text("a"),
                                                                    "job a is not written"),
            "the text of a job that is an alias": ("x: &a\n  runs-on: x\njobs:\n  a: *a\n", lambda w: w.text("a"), "job a is not written"),
        }
        for name, (text, read, message) in cases.items():
            with self.subTest(name), self.assertRaisesRegex(workflow_jobs.WorkflowError, message):
                read(workflow_jobs.Workflow(text))
        steps = "runs:\n  steps:\n"
        unread = {
            "a file that is not read whole": ("? jobs\n: a\n", "not read whole"),
            "a job that is not a mapping": ("jobs:\n  a: text\n", "line 2: job a is not read as a mapping"),
            "steps that are not a list": ("jobs:\n  a:\n    steps:\n      b: c\n", "line 3: the steps of job a"),
            "steps behind a tag": ("jobs:\n  a:\n    steps: !!seq [a]\n", "line 3: the steps of job a"),
            "a step that is not a mapping": (steps + "    - echo\n", "line 3: a step is not read as a mapping"),
            "a step that is an alias with no anchor": (steps + "    - *shared\n", "line 3: a step is not read as a mapping"),
            "a step's if behind a tag": (steps + "    - run: echo\n      if: !cancelled()\n", "line 4: the if of the step at line 3"),
            "an action whose runs is not a mapping": ("runs: composite\n", "line 1: runs is not read as a mapping"),
        }
        for name, (text, message) in unread.items():
            with self.subTest(name), self.assertRaisesRegex(workflow_jobs.WorkflowError, message):
                workflow_jobs.conditions(text)


if __name__ == "__main__":
    unittest.main()
