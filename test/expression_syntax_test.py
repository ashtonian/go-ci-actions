from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "lib"))
from expression_syntax import STAR, Call, Compare, Context, Group, Index, Literal, Logical, Not, parse  # noqa: E402


def name(text):
    return Context(text)


def string(text):
    return Literal(text)


# Each text with the tree GitHub's parser builds of it.
TREES = [
    ("a string, each doubled quote one quote", "'it''s a ''label'''", string("it's a 'label'")),
    ("a string that holds what ends an expression", "'}} ) ] ||'", string("}} ) ] ||")),
    ("an empty string", "''", string("")),
    ("the keywords", "true || false || null", Logical("||", (Literal(True), Literal(False), Literal(None)))),
    ("numbers", "1 || -1.5e3 || .5 || 5. || 0x1F || 0o17 || 0b101 || +2",
     Logical("||", tuple(Literal(value) for value in (1.0, -1500.0, 0.5, 5.0, 31.0, 15.0, 5.0, 2.0)))),
    ("infinity, signed or not", "Infinity == -Infinity", Compare("==", Literal(float("inf")), Literal(float("-inf")))),
    ("a number past the largest, which is infinity", "1e999 == 0x" + "f" * 256,
     Compare("==", Literal(float("inf")), Literal(float("inf")))),
    ("a context", "matrix", name("matrix")),
    ("a property", "matrix.os", Index(name("matrix"), string("os"))),
    ("an index, which is the property of that name", "matrix['os']", Index(name("matrix"), string("os"))),
    ("a path of properties and indexes", "needs.plan.outputs['runner'][0].labels",
     Index(Index(Index(Index(Index(name("needs"), string("plan")), string("outputs")), string("runner")), Literal(0.0)), string("labels"))),
    ("a name with a dash, which is no minus", "matrix.gpu-runner", Index(name("matrix"), string("gpu-runner"))),
    ("a keyword after a dot, which is a property", "matrix.true.null", Index(Index(name("matrix"), string("true")), string("null"))),
    ("every property and every item", "matrix.* || matrix[*]", Logical("||", (Index(name("matrix"), STAR), Index(name("matrix"), STAR)))),
    ("a property of every item", "matrix.*.os", Index(Index(name("matrix"), STAR), string("os"))),
    ("an index that is an expression", "matrix[vars.KEY || 'os']",
     Index(name("matrix"), Logical("||", (Index(name("vars"), string("KEY")), string("os"))))),
    ("a call without arguments", "always()", Call("always", ())),
    ("a call, its name as written", "FromJSON(vars.R)", Call("FromJSON", (Index(name("vars"), string("R")),))),
    ("a call whose last argument a comma follows", "format('{0}', 'a',)", Call("format", (string("{0}"), string("a")))),
    ("a property and an index of what a call gives", "fromJSON(vars.R).labels[0]",
     Index(Index(Call("fromJSON", (Index(name("vars"), string("R")),)), string("labels")), Literal(0.0))),
    ("a group, and a property of one", "(matrix).os", Index(Group(name("matrix")), string("os"))),
    ("and before or", "a || b && c || d", Logical("||", (name("a"), Logical("&&", (name("b"), name("c"))), name("d")))),
    ("a group before and", "(a || b) && c", Logical("&&", (Group(Logical("||", (name("a"), name("b")))), name("c")))),
    ("equality before and", "a == 'x' && 'y' || 'z'",
     Logical("||", (Logical("&&", (Compare("==", name("a"), string("x")), string("y"))), string("z")))),
    ("order before equality, each from the left", "a < b != c >= d == e",
     Compare("==", Compare("!=", Compare("<", name("a"), name("b")), Compare(">=", name("c"), name("d"))), name("e"))),
    ("negation before order, and twice", "!a <= !!b", Compare("<=", Not(name("a")), Not(Not(name("b"))))),
    ("negation of a path", "!matrix.os.x", Not(Index(Index(name("matrix"), string("os")), string("x")))),
    ("white space, which separates and no more", "\tcontains ( a\n, 'b' )\r\n|| c . d", Logical("||", (
        Call("contains", (name("a"), string("b"))), Index(name("c"), string("d"))))),
    ("no white space", "a&&b||!c==d", Logical("||", (Logical("&&", (name("a"), name("b"))), Compare("==", Not(name("c")), name("d"))))),
    ("an empty expression", " \t\n", None),
]

# Text GitHub reads as no expression.
REFUSED = [
    ("a conditional", "a ? b : c"),
    ("one equals sign", "a = b"),
    ("one bar", "a | b"),
    ("one ampersand", "a & b"),
    ("an operator without its second operand", "a ||"),
    ("an operator without its first", "== a"),
    ("two values in a row", "a b"),
    ("a string that does not end", "'arc"),
    ("a string in double quotes", '"arc"'),
    ("a quote inside a name", "it's"),
    ("a number with two points", "1.2.3"),
    ("a number with a separator", "1_000"),
    ("a sign alone", "a || -"),
    ("a radix prefix alone", "0x"),
    ("a property of a string", "'a'.b"),
    ("a property of a keyword", "true.x"),
    ("an index of a number", "1[0]"),
    ("a dot without a property", "matrix."),
    ("a quoted property", "matrix.'os'"),
    ("an index that does not close", "matrix[0"),
    ("an empty index", "matrix[]"),
    ("a star that is no property", "matrix * 2"),
    ("a group that does not close", "(a || b"),
    ("a bracket that closes nothing", "a)"),
    ("an empty group", "()"),
    ("arguments without a comma", "format('a' 'b')"),
    ("a comma before the first argument", "format(, 'a')"),
    ("a call that does not close", "format('a'"),
    ("white space GitHub does not skip", "a\u00a0|| b"),
    ("groups nested too deep to read", "(" * 5000 + "a" + ")" * 5000),
]


class ParseTests(unittest.TestCase):
    def test_reads_an_expression_as_the_tree_github_builds(self):
        for case, text, expected in TREES:
            with self.subTest(case):
                self.assertEqual(parse(text), expected)

    def test_refuses_what_github_reads_as_no_expression(self):
        for case, text in REFUSED:
            with self.subTest(case):
                with self.assertRaises(ValueError):
                    parse(text)

    def test_not_a_number_is_a_number(self):
        value = parse("NaN").value
        self.assertNotEqual(value, value)


if __name__ == "__main__":
    unittest.main()
