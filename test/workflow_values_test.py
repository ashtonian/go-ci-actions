from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).parents[1] / "lib"))
import workflow_values  # noqa: E402

UNREAD = workflow_values.UNREAD


def held(value):
    """A Value as plain data: None, a str, a list, a dict or UNREAD."""
    if isinstance(value.data, list):
        return [held(item) for item in value.data]
    if isinstance(value.data, dict):
        return {key: held(item) for key, item in value.data.items()}
    return value.data


class ValueTests(unittest.TestCase):
    def check(self, cases):
        for name, (text, expected) in cases.items():
            with self.subTest(name):
                self.assertEqual(held(workflow_values.values(text)), expected)

    def test_a_scalar_is_its_text_wherever_it_is_written(self):
        self.check({
            "on its key's line, before a comment": ("v: arc-live # note\n", {"v": "arc-live"}),
            "as written, whatever type YAML gives it": ("a: 1.10\nb: true\nc: 0x1F\n", {"a": "1.10", "b": "true", "c": "0x1F"}),
            "before a blank line and a comment": ("v: one\n\n# note\n  # deeper\nw: \"two\"\n\n  # note\nx: [a]\n\n# end\n",
                                                  {"v": "one", "w": "two", "x": ["a"]}),
            "a null, and nothing": ("a: ~\nb: null\nc:\nd: # note\n", {"a": None, "b": None, "c": None, "d": None}),
            "single-quoted": ("v: 'it''s # here'\n", {"v": "it's # here"}),
            "double-quoted": ('v: "a\\tb \\"c\\""\n', {"v": 'a\tb "c"'}),
            "a quoted null is text": ("v: 'null'\n", {"v": "null"}),
            "below its key": ("v:\n  arc-live\nw: x\n", {"v": "arc-live", "w": "x"}),
            "below its key, after an indented comment": ("v:\n\n  # note\n  arc-live\nw: x\n", {"v": "arc-live", "w": "x"}),
            "over several lines": ("v: ${{ a &&\n  'x' ||\n    'y' }}\nw: x\n", {"v": "${{ a && 'x' || 'y' }}", "w": "x"}),
            "quoted over several lines": ("v: \"one\n  two\"\nw: 'three\n  four'\n", {"v": "one two", "w": "three four"}),
            "a backslash it escapes before a line break": ('v: "one\\\\\n  two"\n', {"v": "one\\ two"}),
            "folded": ("v: >-\n  ${{ a &&\n  'x' }}\nw: x\n", {"v": "${{ a && 'x' }}", "w": "x"}),
            "literal, its # lines text": ("v: |\n  one\n  # two\n\n  three\nw: x\n", {"v": "one\n# two\n\nthree\n", "w": "x"}),
            "kept and stripped line breaks": ("a: |+\n  one\n\nb: |-\n  two\n\nc: >\n  three\n",
                                              {"a": "one\n\n", "b": "two", "c": "three\n"}),
            "indented as its header says": ("v: |2\n    one\n   two\n", {"v": "  one\n two\n"}),
            "ended by a comment left of it": ("v: |\n    one\n  # no text\nw: x\n", {"v": "one\n", "w": "x"}),
            "ended by a comment that ends the file": ("v: |\n  one\n# end", {"v": "one\n"}),
            "stripped, at a file's end without a line break": ("v: |-\n  one", {"v": "one"}),
            "a comment after its last line": ("v: one\n  two # note\nw: x\n", {"v": "one two", "w": "x"}),
            "the whole document, up to its end marker": ("one\n...\n", "one"),
            "a key with a # or a colon inside": ("c#: a\nnode:version: b\nhttp://x: c\n",
                                                 {"c#": "a", "node:version": "b", "http://x": "c"}),
        })

    def test_a_block_scalar_keeps_and_folds_its_lines_as_yaml_does(self):
        cases = [
            # (header, the lines under it, the text)
            ("|", ["  a", "   b", "", "  c", ""], "a\n b\n\nc\n"),
            ("|-", ["  a", "  b", "", ""], "a\nb"),
            ("|+", ["  a", "", ""], "a\n\n\n"),
            ("|", [], ""),
            ("|+", ["", ""], "\n\n"),
            (">", ["  a", "  b", "", "  c"], "a b\nc\n"),
            (">-", ["  a", "", "", "  b"], "a\n\nb"),
            # A line indented past the others keeps the breaks around it.
            (">", ["  a", "   b", "  c", "  d"], "a\n b\nc d\n"),
            (">+", ["", "  a", ""], "\na\n\n"),
            # Spaces past the indentation are text, in a line of nothing else too.
            ("|", ["  a", "    ", "  b"], "a\n  \nb\n"),
            ("|", ["  a", " ", "  b"], "a\n\nb\n"),
            # The header may state the indentation, and carry an anchor.
            ("|2", ["   a", "  b"], " a\nb\n"),
            ("|-2", ["    a"], "  a"),
            ("&anchor >-", ["  a", "  b"], "a b"),
        ]
        for header, lines, expected in cases:
            with self.subTest(header=header, lines=lines):
                text = "\n".join(["key: " + header] + lines + ["after: z"]) + "\n"
                self.assertEqual(held(workflow_values.values(text)), {"key": expected, "after": "z"})

    def test_a_collection_is_read_in_block_and_in_flow_style(self):
        self.check({
            "a block mapping and sequence": ("v:\n  a: 1\n  b:\n    - x\n    - y\n", {"v": {"a": "1", "b": ["x", "y"]}}),
            "a sequence at its key's indent": ("v:\n- x\n- y\nw: z\n", {"v": ["x", "y"], "w": "z"}),
            "a mapping in an item": ("v:\n  - a: 1\n    b: 2\n  - c: 3\n", {"v": [{"a": "1", "b": "2"}, {"c": "3"}]}),
            "an item below its dash": ("v:\n  -\n    a: 1\n  - # note\n    b: 2\n", {"v": [{"a": "1"}, {"b": "2"}]}),
            "items that start on one line": ("v:\n  - - a\n    - b\n  - - - c\nw:\n  - - k: 1\n      j: 2\n",
                                             {"v": [["a", "b"], [["c"]]], "w": [[{"k": "1", "j": "2"}]]}),
            "a flow sequence": ("v: [a, 'b, c', \"d\", e f]\n", {"v": ["a", "b, c", "d", "e f"]}),
            "a flow mapping": ("v: {a: 1, \"b\": {c: d}, e, f: }\n", {"v": {"a": "1", "b": {"c": "d"}, "e": None, "f": None}}),
            "nested, with a comma after the last": ("v: [[a, b], {k: [c,]},]\n", {"v": [["a", "b"], {"k": ["c"]}]}),
            "empty": ("a: []\nb: {}\n", {"a": [], "b": {}}),
            "over several lines": ("v: [a, # one\n  b,\n\n  c\n]\nw: {k:\n    x}\n", {"v": ["a", "b", "c"], "w": {"k": "x"}}),
            "below its key": ("v:\n  [a, b]\nw:\n  {k: x}\n", {"v": ["a", "b"], "w": {"k": "x"}}),
            "a colon that ends no key": ("v: [a:b, http://x]\n", {"v": ["a:b", "http://x"]}),
            "the whole file in flow style": ("{on: push, jobs: {a: {runs-on: x}}}\n", {"on": "push", "jobs": {"a": {"runs-on": "x"}}}),
        })

    def test_an_alias_is_what_the_nearest_anchor_above_it_holds(self):
        self.check({
            "a scalar": ("a: &x arc\nv: *x\n", {"a": "arc", "v": "arc"}),
            "a block collection": ("a: &x\n  - arc\nv: *x\n", {"a": ["arc"], "v": ["arc"]}),
            "an item that starts with its anchor": ("a:\n  - &x\n    k: 1\nv: *x\n", {"a": [{"k": "1"}], "v": {"k": "1"}}),
            "inside a flow collection": ("a: [&x arc, {k: &y [b]}]\nv: [*x, *y]\n",
                                         {"a": ["arc", {"k": ["b"]}], "v": ["arc", ["b"]]}),
            "below its key": ("a:\n  &x arc\nv:\n  *x\n", {"a": "arc", "v": "arc"}),
            "on a block scalar": ("a: &x >-\n  arc\nv: *x\n", {"a": "arc", "v": "arc"}),
            "on a key, which it then names": ("&x a: 1\nv: *x\n", {"a": "1", "v": "a"}),
            "on a key that is a null": ("&x ~: 1\nv: *x\n", {"~": "1", "v": None}),
            "on a key that quotes a null": ("&x \"~\": 1\nv: *x\n", {"~": "1", "v": "~"}),
            "the nearest above": ("a: &x old\nb: *x\nc: &x new\nd: *x\n", {"a": "old", "b": "old", "c": "new", "d": "new"}),
            "the nearest above, whatever unread text above that may define": ("a: !!str &x old\nb: &x new\nv: *x\n",
                                                                              {"a": UNREAD, "b": "new", "v": "new"}),
            "a key's, whatever unread text above it may define": ("a: !!str &x old\n&x b: 1\nv: *x\n", {"a": UNREAD, "b": "1", "v": "b"}),
            "an inner anchor of the same name": ("a: &x [&x in]\nv: *x\n", {"a": ["in"], "v": "in"}),
            "quoted, it is text": ("a: &x arc\nv: \"*x\"\nw: ['*x']\n", {"a": "arc", "v": "*x", "w": ["*x"]}),
        })

    def test_what_is_not_read_is_unread(self):
        self.check({
            "an alias without its anchor": ("v: *nothing\nw: [a, *nothing]\n", {"v": UNREAD, "w": ["a", UNREAD]}),
            "an alias inside its own anchor": ("v: &x [*x]\n", {"v": [UNREAD]}),
            "an alias whose anchor unread text may hold": ("a: &x arc\nb: [&x other, ${{ c }}]\nv: *x\n",
                                                           {"a": "arc", "b": UNREAD, "v": UNREAD}),
            "an anchor alone on a line, and what is under its key": ("a: &x arc\nb:\n  &x\n  k: other\nv: *x\nw: y\n",
                                                                     {"a": "arc", "b": UNREAD, "v": UNREAD, "w": "y"}),
            "an alias whose anchor is under a collection that is not read": ("a:\n  k: &x arc\n  k: other\nv: *x\n",
                                                                             {"a": UNREAD, "v": UNREAD}),
            "an anchor whose name YAML versions read differently": ("a: &x:y arc\nv: *x\n", {"a": UNREAD, "v": UNREAD}),
            "a tag": ("a: !!str 1\nb: !custom\n  k: 1\nc: [!!str 1]\n", {"a": UNREAD, "b": UNREAD, "c": UNREAD}),
            "a file that holds an explicit key": ("v:\n  ? a\n  : b\nw: x\n", UNREAD),
            "a file that holds an explicit value alone": ("v:\n  - : b\nw: x\n", UNREAD),
            "a file whose value starts with an indicator": ("v: - a\nw: x\n", UNREAD),
            "a file whose item's anchor comes before a dash": ("v:\n  - &a - b\nw: x\n", UNREAD),
            "a file whose value holds an entry": ("v: a: b\nw: x\n", UNREAD),
            "a file with a line that is no entry, item or value": ("v:\n  a: 1\n  [b]: 2\nw: x\n", UNREAD),
            "a file with a tag before a colon": ("!t : !u:\n", UNREAD),
            "a file with a line break of YAML 1.1 alone": ("a: x #\u2028b: y\n", UNREAD),
            "a file with a carriage return alone": ("a: x # c\rb: y\n", UNREAD),
            "a file whose item starts below its dash after a comment in the first column":
                ("v:\n  -\n\n# c\n    a\n  - b\n", UNREAD),
            "a file whose value starts below its key after a comment in the first column": ("v:\n# c\n  a\nw: x\n", UNREAD),
            "a file with a next-line character": ("a: x\u0085\n", UNREAD),
            "a file with a paragraph separator": ("a: \"x\u2029y\"\n", UNREAD),
            "a file whose quote opens behind a second dash": ("a:\n- - 's\nname: s'\n", UNREAD),
            "a scalar document followed by another": ("one\n---\ntwo\n", UNREAD),
            "an expression without quotes in a flow collection": ("v: [a, ${{ b }}]\n", {"v": UNREAD}),
            "an entry among a flow sequence's items": ("v: [a: b]\n", {"v": UNREAD}),
            "an entry on a later line of a plain scalar": ("v: d\n  e: f\n", {"v": UNREAD}),
            "text after a value": ("a: [b] c\nv: 'd' e\n", {"a": UNREAD, "v": UNREAD}),
            "an entry behind a dash on a later line of a plain scalar": ("v: a\n  - b: c\nw: x\n", {"v": UNREAD, "w": "x"}),
            "entries and items under one key": ("v:\n  a: 1\n  - b\n", {"v": UNREAD}),
            "a merge key, which YAML versions read differently": ("a: &x {k: 1}\nv:\n  <<: *x\n  j: 2\nw: {<<: *x}\n",
                                                                  {"a": {"k": "1"}, "v": UNREAD, "w": UNREAD}),
            "a key written twice": ("v:\n  a: 1\n  a: 2\nw: {a: 1, a: 2}\n", {"v": UNREAD, "w": UNREAD}),
            "a key that is no scalar": ("v: {[a]: b}\n", {"v": UNREAD}),
            "a blank line inside a scalar": ("a: one\n\n  two\nb: \"one\n\n  two\"\nc: [one\n\n  two]\n",
                                             {"a": UNREAD, "b": UNREAD, "c": UNREAD}),
            "a comment inside a plain scalar": ("v: one\n  # note\n  two\n", {"v": UNREAD}),
            "a plain scalar that goes on after a comment": ("a: one # note\n  two\nb: one\n  two # note\n  three\nc:\n  one # note\n  two\n",
                                                            {"a": UNREAD, "b": UNREAD, "c": UNREAD}),
            "a block scalar that ends the file without a line break": ("v: |\n  one", {"v": UNREAD}),
            "a kept or folded one that does": ("a: x\nv: >+\n  one\n  ", {"a": "x", "v": UNREAD}),
            "a line break a double-quoted scalar escapes": ("v: \"one\\\n  two\"\n", {"v": UNREAD}),
            "an escape JSON lacks": ("v: \"\\x41\"\n", {"v": UNREAD}),
            "a plain scalar that starts with an indicator": ("a: @x\nb: [?x]\nc: [- x]\n", {"a": UNREAD, "b": UNREAD, "c": UNREAD}),
            "block scalar text left of its indentation": ("v: |\n    one\n  two\n", {"v": UNREAD}),
            "a block scalar's header below its key": ("v:\n  |\n  one\n", {"v": UNREAD}),
            "a file of two documents": ("v: a\n---\nv: b\n", UNREAD),
            "a file whose key is not decoded": ("\"\\x41\": a\n", UNREAD),
        })

    def test_dispatch_inputs(self):
        cases = {
            "on: workflow_dispatch\n": False,
            "on: \"workflow_dispatch\"\n": False,
            "on: [push, workflow_dispatch]\n": False,
            "on:\n  - push\n  - workflow_dispatch\n": False,
            "on:\n  push:\n  workflow_dispatch:\n": False,
            "on:\n  workflow_dispatch: ~\n": False,
            "on:\n  workflow_dispatch: {}\n": False,
            "on: {push: {}, workflow_dispatch: {inputs: {}}}\n": False,
            "on:\n  workflow_dispatch:\n    inputs: {}\n": False,
            "on:\n  workflow_dispatch:\n    inputs:\n": False,
            "on:\n  workflow_dispatch:\n    inputs:\n      full:\n        type: boolean\n": True,
            "on:\n  workflow_dispatch: {inputs: {full: {type: boolean}}}\n": True,
            # Under the trigger and under inputs: a flow mapping, and an alias.
            "on:\n  workflow_dispatch:\n    {inputs: {full: {type: boolean}}}\n": True,
            "on:\n  workflow_dispatch:\n    inputs:\n      {full: {type: boolean}}\n": True,
            "shared: &inputs\n  inputs:\n    full: {type: boolean}\non:\n  push:\n  workflow_dispatch:\n    *inputs\n": True,
            "shared: &full\n  full: {type: boolean}\non:\n  workflow_dispatch:\n    inputs:\n      *full\n": True,
            "shared: &none {}\non:\n  workflow_dispatch:\n    inputs: *none\n": False,
            # Not read, so it may declare inputs.
            "on:\n  workflow_dispatch:\n    inputs: *nothing\n": True,
            "on:\n  workflow_dispatch:\n    ? inputs\n    : {full: {type: boolean}}\n": True,
            "on:\n  workflow_dispatch: !inputs\n": True,
            "on:\n  ? workflow_dispatch\n": True,
            "on: push\n": True,
            "on:\n  push:\n": True,
            "jobs:\n": True,
            # A file not read whole may hold a trigger the outline does not show.
            "on:\n  workflow_dispatch:\njobs:\n  build:\n    env: [a,\nb]\n": True,
            "on: workflow_dispatch\n---\non:\n  workflow_dispatch:\n    inputs:\n      full: {type: boolean}\n": True,
        }
        for text, expected in cases.items():
            with self.subTest(text=text):
                self.assertEqual(workflow_values.dispatch_takes_inputs(text), expected)


if __name__ == "__main__":
    unittest.main()
