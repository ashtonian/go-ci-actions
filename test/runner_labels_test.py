import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

LIB = Path(__file__).parents[1] / "lib"
sys.path.insert(0, str(LIB))
spec = importlib.util.spec_from_file_location("runner_labels", LIB / "runner_labels.py")
runner_labels = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner_labels)

WORKFLOW = """
on:
  workflow_call:
    inputs:
      runner:
        type: string
        default: arc-gone-default
jobs:
  literal:
    runs-on: arc-live
  hosted:
    runs-on: ubuntu-26.04
  flow:
    runs-on: [arc-live, arc-gone-flow]
  block:
    runs-on:
      - arc-live
      - arc-gone-block
  grouped:
    runs-on:
      group: arc
      labels: arc-gone-group
  flowmap:
    runs-on: {group: arc, labels: [arc-live, arc-gone-flowmap]}
  groupmap:
    runs-on: {group: arc}
  flowscalar:
    runs-on: {labels: arc-gone-flowscalar, group: "a, b"}
  quotedmap:
    runs-on: {group: "x, y", labels: "${{ vars.R || 'arc-gone-quotedmap' }}"}
  paren:
    runs-on: ${{ (vars.LARGE && 'arc-gone-paren') || 'arc-live' }}
  fallback:
    runs-on: ${{ vars.RUNNER || 'arc-gone-fallback' }}
  chosen:
    runs-on: ${{ github.event_name == 'push' && 'arc-live' || 'arc-gone-choice' }}
  matrix:
    strategy:
      matrix:
        runner: [arc-live, arc-gone-matrix]
        include:
          - runner: arc-gone-include
    runs-on: ${{ matrix.runner }}
  json:
    strategy:
      matrix:
        os: ${{ fromJSON(vars.MAC == 'on' && '["arc-live","macos-latest"]' || '["arc-gone-json"]') }}
    runs-on: ${{ matrix.os }}
  call:
    uses: ./.github/workflows/reusable.yml
    with:
      runner: arc-gone-call
      lint-runner: ${{ inputs.fast || 'arc-live' }}
      other: arc-not-a-runner
  unchecked:
    runs-on: ${{ inputs.runner }}
"""


class Answer(http.server.BaseHTTPRequestHandler):
    status = 200
    body = {"labels": ["arc-live"]}
    seen = []

    def do_GET(self):
        Answer.seen.append(self.path)
        data = json.dumps(self.body).encode()
        self.send_response(self.status)
        if 300 <= self.status < 400:
            self.send_header("Location", "/elsewhere")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class Workflows(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        (self.root / "ci.yml").write_text(WORKFLOW)

    def tearDown(self):
        self.directory.cleanup()

    def run_main(self, **inputs):
        env = {"GITHUB_REPOSITORY": "owner/repo", "INPUT_WORKFLOWS": str(self.root)}
        env.update({"INPUT_" + key.upper(): value for key, value in inputs.items()})
        out = io.StringIO()
        with patch("sys.stdout", out), patch.dict(os.environ, {}, clear=False):
            os.environ.pop("GITHUB_OUTPUT", None)
            os.environ.pop("GITHUB_STEP_SUMMARY", None)
            code = runner_labels.main(env)
        return code, out.getvalue()


class LabelTests(Workflows):
    def test_reads_every_place_a_workflow_names_a_runner(self):
        found = {label for _, label, _ in runner_labels.workflow_labels(WORKFLOW)}
        gone = {label for label in found if label.startswith("arc-gone")}
        self.assertEqual(gone, {"arc-gone-default", "arc-gone-flow", "arc-gone-block", "arc-gone-group",
                                "arc-gone-fallback", "arc-gone-choice", "arc-gone-matrix", "arc-gone-include",
                                "arc-gone-json", "arc-gone-call", "arc-gone-flowmap", "arc-gone-flowscalar",
                                "arc-gone-paren", "arc-gone-quotedmap"})
        self.assertNotIn("push", found, "a comparison operand is no label")
        self.assertFalse(any(label.startswith(("{", "group")) for label in found), "a flow mapping is no label")
        self.assertNotIn("arc-not-a-runner", found, "only runner inputs name runners")
        self.assertIn("macos-latest", found)

    def test_reads_the_jobs_after_a_value_that_holds_a_quote_or_a_bracket(self):
        text = (
            "jobs:\n"
            "  build:\n"
            "    env: {MSG: back in the '90s}\n"
            "    runs-on: arc-live\n"
            "    steps:\n"
            "      - run: &setup |\n"
            "          echo \"matrix: {\"\n"
            "  deploy:\n"
            "    runs-on: arc-gone-later\n"
        )
        self.assertEqual(runner_labels.workflow_labels(text),
                         [(4, "arc-live", "job `build`"), (9, "arc-gone-later", "job `deploy`")])

    def test_reads_the_entries_of_an_item_that_starts_with_an_anchor(self):
        text = (
            "jobs:\n"
            "  build:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        include:\n"
            "          - &linux\n"
            "            runner: arc-gone-item\n"
            "    runs-on: ${{ matrix.runner }}\n"
        )
        self.assertEqual(runner_labels.workflow_labels(text), [(7, "arc-gone-item", "job `build`")])

    def test_reads_a_label_behind_an_anchor_and_an_alias_as_what_it_names(self):
        text = (
            "jobs:\n"
            "  build:\n"
            "    runs-on: &runner arc-gone-anchored\n"
            "  again:\n"
            "    runs-on: *runner\n"
            "  pair:\n"
            "    runs-on: &pair [arc-live, *runner]\n"
            "  block:\n"
            "    runs-on: &block\n"
            "      - arc-gone-block\n"
            "  aliases:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        runner: *block\n"
            "    runs-on: ${{ matrix.runner }}\n"
            "  rebound:\n"
            "    runs-on: &runner arc-live\n"
            "  latest:\n"
            "    runs-on: {labels: *runner}\n"
            "  unbound:\n"
            "    runs-on: *nothing\n"
        )
        self.assertEqual(runner_labels.workflow_labels(text), [
            (3, "arc-gone-anchored", "job `build`"),
            (3, "arc-gone-anchored", "job `again`"),
            (7, "arc-live", "job `pair`"), (3, "arc-gone-anchored", "job `pair`"),
            (10, "arc-gone-block", "job `block`"),
            (10, "arc-gone-block", "job `aliases`"),
            (17, "arc-live", "job `rebound`"),
            (17, "arc-live", "job `latest`"),
            (21, runner_labels.UNREAD, "job `unbound`"),
        ])

    def test_reads_a_label_in_whichever_style_it_is_written(self):
        text = (
            "jobs:\n"
            "  flow-matrix:\n"
            "    strategy: {matrix: {runner: [arc-gone-flowmatrix], include: [{runner: arc-gone-flowinclude}]}}\n"
            "    runs-on: ${{ matrix.runner }}\n"
            "  lists:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        runner: [[self-hosted, arc-gone-nested], {group: g, labels: [arc-gone-object]}]\n"
            "    runs-on: ${{ matrix.runner }}\n"
            "  path:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        os: [{name: linux, runner: arc-gone-path}]\n"
            "        include:\n"
            "          - os: {runner: arc-gone-includepath}\n"
            "    runs-on: ${{ matrix.os.runner }}\n"
            "  item:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        arch: [arc-gone-item]\n"
            "    runs-on: [self-hosted, \"${{ matrix.arch }}\"]\n"
            "  lines:\n"
            "    runs-on: [self-hosted, # the pool\n"
            "      arc-gone-lines]\n"
            "  folded:\n"
            "    runs-on: >-\n"
            "      ${{ github.event_name == 'push' && 'arc-gone-folded' ||\n"
            "          'arc-live' }}\n"
            "  below:\n"
            "    runs-on:\n"
            "      arc-gone-below\n"
            "  quoted:\n"
            "    runs-on: \"${{ inputs.big &&\n"
            "      'arc-gone-quoted' || 'arc-live' }}\"\n"
            "  keyed:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        c#: [\"11\"]\n"
            "        runner: [arc-gone-keyed]\n"
            "    runs-on: ${{ matrix.runner }}\n"
            # Neither names a label in its text: a label built around an
            # expression, and a matrix made when the workflow runs.
            "  built:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        size: [gone-small]\n"
            "    runs-on: arc-${{ matrix.size }}\n"
            "  joined:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        size: [gone-large]\n"
            "    runs-on: ${{ matrix.size }}-${{ 'gone-pool' }}\n"
            "  computed:\n"
            "    strategy:\n"
            "      matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}\n"
            "    runs-on: ${{ matrix.runner }}\n"
        )
        self.assertEqual(runner_labels.workflow_labels(text), [
            (3, "arc-gone-flowmatrix", "job `flow-matrix`"), (3, "arc-gone-flowinclude", "job `flow-matrix`"),
            (8, "self-hosted", "job `lists`"), (8, "arc-gone-nested", "job `lists`"), (8, "arc-gone-object", "job `lists`"),
            (13, "arc-gone-path", "job `path`"), (15, "arc-gone-includepath", "job `path`"),
            (21, "self-hosted", "job `item`"), (20, "arc-gone-item", "job `item`"),
            (23, "self-hosted", "job `lines`"), (23, "arc-gone-lines", "job `lines`"),
            (26, "arc-gone-folded", "job `folded`"), (26, "arc-live", "job `folded`"),
            (30, "arc-gone-below", "job `below`"),
            (33, "arc-gone-quoted", "job `quoted`"), (33, "arc-live", "job `quoted`"),
            (39, "arc-gone-keyed", "job `keyed`"),
        ])

    def test_names_each_place_it_does_not_read(self):
        text = (
            "on:\n"
            "  workflow_call:\n"
            "    inputs:\n"
            "      runner:\n"
            "        default: !!str arc-gone\n"
            "jobs:\n"
            "  alias:\n"
            "    runs-on: *nothing\n"
            "  item:\n"
            "    runs-on: [arc-live, *nothing]\n"
            "  expression:\n"
            "    runs-on: [self-hosted, ${{ matrix.arch }}]\n"
            "  matrix:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        runner: [arc-gone]\n"
            "        runner: [arc-live]\n"
            "    runs-on: ${{ matrix.runner }}\n"
            "  include:\n"
            "    strategy:\n"
            "      matrix:\n"
            "        include:\n"
            "          - *nothing\n"
            "          - runner: arc-gone-read\n"
            "    runs-on: ${{ matrix.runner }}\n"
            "  body:\n"
            "    runs-on: arc-gone\n"
            "    runs-on: arc-live\n"
            "  call:\n"
            "    uses: ./.github/workflows/build.yml\n"
            "    with:\n"
            "      runner: {labels: [a: b]}\n"
            "  merged:\n"
            "    <<: *nothing\n"
            "    steps: []\n"
        )
        unread = runner_labels.UNREAD
        self.assertEqual(runner_labels.workflow_labels(text), [
            (5, unread, "input `runner`'s default"),
            (8, unread, "job `alias`"),
            (10, "arc-live", "job `item`"), (10, unread, "job `item`"),
            (12, unread, "job `expression`"),
            (15, unread, "job `matrix`"),
            (23, unread, "job `include`"), (24, "arc-gone-read", "job `include`"),
            (26, unread, "job `body`"),
            (32, unread, "job `call` input `runner`"),
            (33, unread, "job `merged`"),
        ])
        whole = [
            ("a second document", "jobs:\n  a:\n    runs-on: arc-gone\n---\njobs: {}\n", [(0, unread, "the workflow")]),
            ("a job behind an explicit key", "jobs:\n  ? a\n  : runs-on: arc-gone\n", [(0, unread, "the workflow")]),
            ("a quote opened behind a second dash, which takes the lines after it",
             "jobs:\n  a:\n    strategy:\n      matrix:\n        v:\n        - - \"s\nt: |\n          \"\n    runs-on: arc-gone\n",
             [(0, unread, "the workflow")]),
            ("jobs written twice", "jobs:\n  a:\n    runs-on: arc-live\njobs:\n  a:\n    runs-on: arc-gone\n",
             [(0, unread, "the workflow")]),
            ("a job ID written twice, which leaves the jobs unread and the inputs read",
             "on:\n  workflow_call:\n    inputs:\n      runner:\n        default: arc-gone\n"
             "jobs:\n  a:\n    runs-on: arc-live\n  a:\n    runs-on: arc-gone\n",
             [(5, "arc-gone", "input `runner`'s default"), (6, unread, "`jobs`")]),
        ]
        for name, workflow, expected in whole:
            with self.subTest(name):
                self.assertEqual(runner_labels.workflow_labels(workflow), expected)

    def test_reads_the_json_a_runner_input_or_an_expression_holds(self):
        unread = runner_labels.UNREAD
        call = "jobs:\n  a:\n    uses: ./.github/workflows/build.yml\n    with:\n      runner: %s\n"
        runs = "jobs:\n  a:\n    runs-on: %s\n"
        matrix = "jobs:\n  a:\n    strategy:\n      matrix:\n%s    runs-on: ${{ %s }}\n"
        tests = [
            ("an input that is a JSON list", call % """'["self-hosted", "arc-gone"]'""",
             [(5, "self-hosted", "job `a` input `runner`"), (5, "arc-gone", "job `a` input `runner`")]),
            ("an input that is a JSON object", call % """'{"group": "g", "labels": ["arc-gone"]}'""",
             [(5, "arc-gone", "job `a` input `runner`")]),
            ("an input that is a JSON string", call % """'"arc-gone"'""", [(5, "arc-gone", "job `a` input `runner`")]),
            ("an input that starts as JSON and is none", call % "'[arc-gone]'", [(5, unread, "job `a` input `runner`")]),
            ("an input's default that is a JSON list",
             "on:\n  workflow_call:\n    inputs:\n      runner:\n        default: '[\"arc-gone\"]'\njobs: {}\n",
             [(5, "arc-gone", "input `runner`'s default")]),
            ("runs-on itself is the label it holds", runs % """'["arc-gone"]'""", [(3, '["arc-gone"]', "job `a`")]),
            ("fromJSON of an object", runs % """${{ fromJSON('{"labels":["arc-gone"]}') }}""", [(3, "arc-gone", "job `a`")]),
            ("fromJSON of a string, in any case", runs % """${{ FROMJSON('"arc-gone"') }}""", [(3, "arc-gone", "job `a`")]),
            ("fromJSON of text that is no JSON", runs % "${{ fromJSON('arc-gone') }}", [(3, unread, "job `a`")]),
            ("a JSON list among an expression's results", runs % """${{ fromJSON(inputs.runner || '["arc-gone"]') }}""",
             [(3, "arc-gone", "job `a`")]),
            ("a JSON string among the results fromJSON reads", runs % """${{ fromJSON(inputs.runner || '"arc-gone"') }}""",
             [(3, "arc-gone", "job `a`")]),
            ("a result fromJSON reads that is no JSON", runs % "${{ fromJSON(inputs.runner || '[arc-gone]') }}", [(3, unread, "job `a`")]),
            ("JSON outside fromJSON, which is the one label it is as a string", runs % """${{ inputs.runner || '["arc-gone"]' }}""",
             [(3, '["arc-gone"]', "job `a`")]),
            ("what an index takes from fromJSON's list, which is not followed", runs % """${{ fromJSON('["arc-gone"]')[0] }}""", []),
            ("JSON that is parsed twice, which is not followed", runs % """${{ fromJSON(fromJSON('"arc-gone"')) }}""", []),
            ("matrix values fromJSON reads", matrix % ("""        r: ['["self-hosted", "arc-gone"]', '"arc-live"', arc-text]\n""", "fromJSON(matrix.r)"),
             [(5, "self-hosted", "job `a`"), (5, "arc-gone", "job `a`"), (5, "arc-live", "job `a`"), (5, unread, "job `a`")]),
            ("an input given a matrix value, as the string it is",
             "jobs:\n  a:\n    strategy:\n      matrix:\n        r: ['[\"self-hosted\", \"arc-gone\"]', arc-live]\n"
             "    uses: ./.github/workflows/build.yml\n    with:\n      runner: ${{ matrix.r }}\n",
             [(5, "self-hosted", "job `a` input `runner`"), (5, "arc-gone", "job `a` input `runner`"),
              (5, "arc-live", "job `a` input `runner`")]),
            ("an input given a literal, as the string it is", call % """${{ inputs.runner || '"arc-gone"' }}""",
             [(5, "arc-gone", "job `a` input `runner`")]),
            # A plain scalar holds no colon before a blank, so a workflow quotes such an expression.
            ("an object written with blanks, in the quotes YAML then needs",
             runs % "\"${{ fromJSON('{ \\\"labels\\\": [\\\"arc-gone\\\"] }') }}\"", [(3, "arc-gone", "job `a`")]),
            ("an axis made by fromJSON, of labels and of lists of them",
             matrix % ("""        r: ${{ fromJSON('[["self-hosted", "arc-gone"], "arc-live"]') }}\n""", "matrix.r"),
             [(5, "self-hosted", "job `a`"), (5, "arc-gone", "job `a`"), (5, "arc-live", "job `a`")]),
            ("an axis of objects made by fromJSON", matrix % ("""        c: ${{ fromJSON('[{"r":"arc-gone"}]') }}\n""", "matrix.c.r"),
             [(5, "arc-gone", "job `a`")]),
            ("include made by fromJSON", matrix % ("""        include: ${{ fromJSON('[{"runner":"arc-gone"}]') }}\n""", "matrix.runner"),
             [(5, "arc-gone", "job `a`")]),
            ("a matrix made by fromJSON of what its text holds",
             "jobs:\n  a:\n    strategy:\n      matrix: ${{ fromJSON('{\"runner\":[\"arc-gone\"]}') }}\n    runs-on: ${{ matrix.runner }}\n",
             [(4, "arc-gone", "job `a`")]),
            ("an axis made by fromJSON of text that is no JSON", matrix % ("        r: ${{ fromJSON('[arc-gone') }}\n", "matrix.r"),
             [(5, unread, "job `a`")]),
            ("an axis made by an expression that holds no JSON", matrix % ("        r: ${{ vars.R || 'arc-gone' }}\n", "matrix.r"), []),
            ("an axis made by an expression that is none", matrix % ("        r: ${{ vars.R | 'arc-gone' }}\n", "matrix.r"),
             [(5, unread, "job `a`")]),
        ]
        for name, workflow, expected in tests:
            with self.subTest(name):
                self.assertEqual(runner_labels.workflow_labels(workflow), expected)

    def test_reads_what_an_expression_may_evaluate_to_and_no_operand(self):
        matrix = "jobs:\n  a:\n    strategy:\n      matrix:\n        arch: [amd64, arm64]\n    runs-on: ${{ %s }}\n"
        both = [(6, "arc-gone", "job `a`"), (6, "arc-live", "job `a`")]
        values = [(5, "amd64", "job `a`"), (5, "arm64", "job `a`")]
        tests = [
            ("a matrix value that is the result", "matrix.arch", values),
            ("a matrix value read by index", "matrix['arch']", values),
            ("a matrix value among the results", "(matrix.arch) || 'arc-live'", values + [(6, "arc-live", "job `a`")]),
            ("a matrix value that is compared", "matrix.arch == 'arm64' && 'arc-gone' || 'arc-live'", both),
            ("a comparison in grouping brackets", "(matrix.arch == 'arm64' && 'arc-gone') || 'arc-live'", both),
            ("a literal in brackets that is compared", "('arc-none') == matrix.arch && 'arc-gone' || 'arc-live'", both),
            ("a matrix value that is the condition", "matrix.arch && 'arc-gone' || 'arc-live'", both),
            ("a literal that is the condition", "'arc-none' && matrix.arch", values),
            ("a matrix value that is negated", "!matrix.arch", []),
            ("a comparison that is the result", "vars.POOL || matrix.arch == 'arc-none'", []),
            ("a matrix value given to a function", "contains(matrix.arch, 'arm') && 'arc-gone' || 'arc-live'", both),
            ("a label a function builds", "format('arc-{0}', matrix.arch)", []),
            ("a function's only argument", "hashFiles('go.mod')", []),
            ("a group among a function's arguments", "contains((vars.POOL || 'arc-none'), matrix.arch)", []),
            ("fromJSON among a function's arguments",
             """contains(fromJSON('["arc-none"]'), matrix.arch) && 'arc-gone' || 'arc-live'""", both),
            ("fromJSON that is compared", """fromJSON('"arc-none"') == matrix.arch && 'arc-gone' || 'arc-live'""", both),
            ("a matrix value an expression indexes", "matrix[vars.KEY]", []),
            ("a property called matrix of another context", "needs.plan.outputs.matrix.arch", []),
            ("another context's property of a name the matrix has", "inputs.arch", []),
            ("the word in a literal", "vars.POOL || 'matrix.arch'", [(6, "matrix.arch", "job `a`")]),
            ("a literal that holds what starts an expression", "vars.POOL == '${{' && 'arc-gone' || 'arc-live'", both),
            ("a literal that holds what ends one", "vars.POOL == '}}' && 'arc-gone' || 'arc-live'", both),
            ("an empty literal", "vars.POOL || ''", []),
            ("each value case may give, its default too, and no condition",
             "case(matrix.arch == 'arc-none', 'arc-gone', vars.POOL == 'arc-none', matrix.arch, 'arc-live')",
             [(6, "arc-gone", "job `a`")] + values + [(6, "arc-live", "job `a`")]),
            ("case whose last value has a condition", "case(matrix.arch == 'arc-none', 'arc-gone', matrix.arch, 'arc-live')", both),
            ("the JSON case may give fromJSON", """fromJSON(case(matrix.arch == 'arm64', '["arc-gone"]', '["arc-live"]'))""", both),
            ("case with no value to give", "case(matrix.arch, 'arc-none')", []),
            ("case, whatever the case of its name", "CASE(vars.POOL == 'arc-none', 'arc-gone', 'arc-live')", both),
        ]
        for name, expression, expected in tests:
            with self.subTest(name):
                self.assertEqual(runner_labels.workflow_labels(matrix % expression), expected)

    def test_reads_no_value_whose_expression_github_reads_as_none(self):
        unread = [(6, runner_labels.UNREAD, "job `a`")]
        matrix = "jobs:\n  a:\n    strategy:\n      matrix:\n        arch: [amd64, arm64]\n    runs-on: %s\n"
        tests = [
            ("an expression that is none", "${{ matrix.arch = 'arm64' && 'arc-gone' }}", unread),
            ("an empty expression", "${{ }}", unread),
            ("an expression that does not end", "${{ matrix.arch", unread),
            ("an expression whose string does not end", "${{ 'arc-gone }}", unread),
            ("a label built around an expression that is none", "arc-${{ matrix.arch = 'arm64' }}", unread),
            ("a label built around an expression", "arc-${{ matrix.arch }}", []),
            ("a label built of two expressions", "${{ matrix.arch }}${{ 'arc-gone' }}", []),
            ("an expression with text after its end", "${{ matrix.arch }}}", []),
        ]
        for name, written, expected in tests:
            with self.subTest(name):
                self.assertEqual(runner_labels.workflow_labels(matrix % written), expected)

    def test_an_empty_string_names_no_label(self):
        call = "jobs:\n  a:\n    uses: ./.github/workflows/build.yml\n    with:\n      runner: %s\n"
        tests = [
            ("an input's default", "on:\n  workflow_call:\n    inputs:\n      runner:\n        default: ''\njobs: {}\n", []),
            ("an input", call % "''", []),
            ("a job's runs-on", "jobs:\n  a:\n    runs-on: ''\n", []),
            ("an item of a list", "jobs:\n  a:\n    runs-on: ['', arc-gone]\n", [(3, "arc-gone", "job `a`")]),
            ("an include entry's value",
             "jobs:\n  a:\n    strategy:\n      matrix:\n        include:\n          - runner: ''\n"
             "    runs-on: ${{ matrix.runner || 'arc-gone' }}\n", [(7, "arc-gone", "job `a`")]),
        ]
        for name, workflow, expected in tests:
            with self.subTest(name):
                self.assertEqual(runner_labels.workflow_labels(workflow), expected)

    def test_reads_a_matrix_property_through_brackets_and_list_items(self):
        matrix = ("jobs:\n  a:\n    strategy:\n      matrix:\n        pool: [[self-hosted, arc-gone]]\n        os: [{runner: arc-live}]\n"
                  "        0: [arc-nought]\n    runs-on: ${{ %s }}\n")
        gone = [(5, "arc-gone", "job `a`")]
        live = [(6, "arc-live", "job `a`")]
        tests = [
            ("an item of a list", "matrix.pool[1]", gone),
            ("an item no list has", "matrix.pool[2]", []),
            ("an item of what is no list", "matrix.os[0]", []),
            ("a number that is no whole one", "matrix.pool[1.5]", []),
            ("a number below nought", "matrix.pool[-1]", []),
            ("a number where a key is taken, which is the key of its digits", "matrix[0]", [(7, "arc-nought", "job `a`")]),
            ("the matrix in grouping brackets", "(matrix).os.runner", live),
            ("a matrix value in grouping brackets", "((matrix.os)).runner", live),
            ("two values in grouping brackets", "(matrix.os || matrix.pool).runner", []),
        ]
        for name, expression, expected in tests:
            with self.subTest(name):
                self.assertEqual(runner_labels.workflow_labels(matrix % expression), expected)

    def test_reads_a_matrix_property_whatever_its_case(self):
        unread = runner_labels.UNREAD
        matrix = "jobs:\n  a:\n    strategy:\n      matrix:\n%s    runs-on: ${{ %s }}\n"
        tests = [
            ("the property", matrix % ("        runner: [arc-gone]\n", "matrix.Runner"), [(5, "arc-gone", "job `a`")]),
            ("the context", matrix % ("        runner: [arc-gone]\n", "MATRIX.runner"), [(5, "arc-gone", "job `a`")]),
            ("the key", matrix % ("        Runner: [arc-gone]\n", "matrix.runner"), [(5, "arc-gone", "job `a`")]),
            ("a key further down the path", matrix % ("        os: [{Runner: arc-gone}]\n", "matrix.OS.runner"), [(5, "arc-gone", "job `a`")]),
            ("an include entry's key", matrix % ("        include:\n          - RUNNER: arc-gone\n", "matrix.runner"),
             [(6, "arc-gone", "job `a`")]),
            ("two keys that differ by case alone", matrix % ("        runner: [arc-gone]\n        Runner: [arc-live]\n", "matrix.runner"),
             [(4, unread, "job `a`")]),
        ]
        for name, workflow, expected in tests:
            with self.subTest(name):
                self.assertEqual(runner_labels.workflow_labels(workflow), expected)

    def test_warns_of_a_place_it_does_not_read_and_checks_the_rest(self):
        labels = self.root / "labels.json"
        labels.write_text(json.dumps(["arc-live"]))
        (self.root / "ci.yml").write_text("jobs:\n  build:\n    runs-on: [arc-live, *nothing]\n")
        (self.root / "two.yml").write_text("jobs:\n  a:\n    runs-on: arc-live\n---\njobs: {}\n")
        code, out = self.run_main(labels_file=str(labels))
        self.assertEqual(code, 0, out)
        self.assertEqual(out.splitlines(), [
            f"::warning file={self.root / 'ci.yml'},line=3::job `build` holds YAML or an expression this does not read, so the runner labels "
            "named there are not checked (see Runner labels in the README)",
            f"::warning file={self.root / 'two.yml'},line=1::the workflow holds YAML or an expression this does not read, so the runner labels "
            "named there are not checked (see Runner labels in the README)",
            "runner labels: 2 workflow(s), 1 label(s), 0 problem(s), 2 place(s) not read",
        ])
        (self.root / "ci.yml").write_text("jobs:\n  build:\n    runs-on: [arc-gone, *nothing]\n")
        code, out = self.run_main(labels_file=str(labels))
        self.assertEqual(code, 1, out)
        self.assertIn("names runner label `arc-gone`", out)
        self.assertIn("2 place(s) not read", out)

    def test_reads_a_file_with_its_line_ends_as_written(self):
        labels = self.root / "labels.json"
        labels.write_text(json.dumps(["arc-live"]))
        # Read as a line break, the carriage return would start a second job, whose label no runner carries.
        (self.root / "ci.yml").write_bytes(b"jobs:\n  build:\n    runs-on: arc-live # a comment\r  other:\n    runs-on: arc-gone\n")
        code, out = self.run_main(labels_file=str(labels))
        self.assertEqual(code, 0, out)
        self.assertEqual(out.splitlines(), [
            f"::warning file={self.root / 'ci.yml'},line=1::the workflow holds YAML or an expression this does not read, so the runner labels "
            "named there are not checked (see Runner labels in the README)",
            "runner labels: 1 workflow(s), 1 label(s), 0 problem(s), 1 place(s) not read",
        ])

    def test_fails_on_each_label_no_runner_carries(self):
        file = self.root / "labels.json"
        file.write_text(json.dumps({"labels": ["arc-live"]}))
        code, out = self.run_main(labels_file=str(file))
        self.assertEqual(code, 1)
        self.assertEqual(out.count("::error"), 14)
        self.assertIn("names runner label `arc-gone-matrix`", out)
        self.assertNotIn("`ubuntu-26.04`", out)
        self.assertNotIn("`macos-latest`", out)
        # A file written as one flow mapping is read, and annotated at its first line.
        (self.root / "ci.yml").write_text("{on: push, jobs: {build: {runs-on: arc-gone}}}\n")
        code, out = self.run_main(labels_file=str(file))
        self.assertEqual(code, 1)
        self.assertIn(f"::error file={self.root / 'ci.yml'},line=1::job `build` names runner label `arc-gone`", out)

    def test_allow_accepts_further_runners(self):
        file = self.root / "labels.json"
        file.write_text(json.dumps(["arc-live"]))
        code, _ = self.run_main(labels_file=str(file), allow="arc-gone-*\n")
        self.assertEqual(code, 0)

    def test_fails_when_the_directory_holds_no_workflow(self):
        file = self.root / "labels.json"
        file.write_text(json.dumps(["arc-live"]))
        empty = self.root / "empty"
        empty.mkdir()
        (empty / "notes.txt").write_text("not a workflow\n")
        for directory in [self.root / "missing", empty]:
            for inputs in [{"labels_file": str(file)}, {}]:
                with self.subTest(directory=directory.name, inputs=sorted(inputs)):
                    with self.assertRaisesRegex(ValueError, "holds no workflow file"):
                        self.run_main(workflows=str(directory), **inputs)

    def test_a_per_scope_file_gives_the_repository_its_own_and_its_owners_labels(self):
        index = {"owner": ["arc-live"], "owner/repo": ["arc-gone-flow"], "owner/other": ["arc-gone-block"]}
        self.assertEqual(runner_labels.scoped(index, "owner/repo"), ["arc-live", "arc-gone-flow"])


class ServiceTests(Workflows):
    def setUp(self):
        super().setUp()
        Answer.status, Answer.body, Answer.seen = 200, {"labels": ["arc-live"]}, []
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Answer)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.endpoint = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def test_asks_the_service_for_the_repositorys_labels(self):
        code, out = self.run_main(endpoint=self.endpoint)
        self.assertEqual(code, 1)
        self.assertEqual(Answer.seen, ["/v1/labels?repository=owner%2Frepo"])
        self.assertIn("arc-gone-call", out)

    def test_passes_with_a_warning_when_the_service_has_no_answer(self):
        for status, body in [(503, {"error": "no fresh view"}), (200, {"labels": "arc-live"}), (200, [])]:
            Answer.status, Answer.body = status, body
            with self.subTest(status=status, body=body):
                code, out = self.run_main(endpoint=self.endpoint)
                self.assertEqual(code, 0)
                self.assertIn("::warning::", out)
                self.assertNotIn("::error", out)

    def test_follows_no_redirect(self):
        Answer.status = 302
        code, out = self.run_main(endpoint=self.endpoint)
        self.assertEqual(code, 0)
        self.assertIn("HTTP 302", out)
        self.assertEqual(len(Answer.seen), 1, "the redirect target is never requested")

    def test_passes_with_a_warning_when_unreachable_or_unconfigured(self):
        self.server.shutdown()
        self.server.server_close()
        code, out = self.run_main(endpoint=self.endpoint)
        self.assertEqual((code, "::warning::" in out), (0, True))
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("CI_RUNNER_LABELS_URL", None)
            code, out = self.run_main()
        self.assertEqual(code, 0)
        self.assertIn("no runner label list", out)
        # tearDown shuts the server down again; give it a fresh one to close.
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Answer)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def test_the_runner_bundle_names_the_service_for_job_containers(self):
        bundle = self.root / "tool" / "go-ci-cache" / "v1"
        bundle.mkdir(parents=True)
        (bundle / "config.json").write_text(json.dumps({"version": 1, "runnerLabelsURL": self.endpoint}))
        with patch("sys.stdout", io.StringIO()):
            code = runner_labels.main({"GITHUB_REPOSITORY": "owner/repo", "INPUT_WORKFLOWS": str(self.root),
                                       "RUNNER_TOOL_CACHE": str(self.root / "tool")})
        self.assertEqual(code, 1)
        self.assertEqual(len(Answer.seen), 1)

    def test_a_broken_runner_setting_skips_and_a_broken_input_fails(self):
        for url in ["ftp://host", "http://user:secret@host", "http://host/#frag", "http://a,http://b"]:
            with self.subTest(url=url):
                with patch("sys.stdout", io.StringIO()) as stdout:
                    code = runner_labels.main({"GITHUB_REPOSITORY": "owner/repo", "INPUT_WORKFLOWS": str(self.root),
                                               "CI_RUNNER_LABELS_URL": url})
                self.assertEqual(code, 0)
                self.assertIn("runner label check skipped", stdout.getvalue())
                with self.assertRaises(ValueError):
                    self.run_main(endpoint=url)

    def test_the_runner_variable_names_the_service(self):
        with patch("sys.stdout", io.StringIO()):
            code = runner_labels.main({"GITHUB_REPOSITORY": "owner/repo", "INPUT_WORKFLOWS": str(self.root),
                                       "CI_RUNNER_LABELS_URL": self.endpoint})
        self.assertEqual(code, 1)
        self.assertEqual(len(Answer.seen), 1)


if __name__ == "__main__":
    unittest.main()
