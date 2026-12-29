"""The tree of a GitHub Actions expression: what stands between `${{` and `}}`.

parse reads an expression as GitHub's own lexer and parser do
(actions/languageservices, expressions), so a caller can ask what one is made
of without evaluating it. It names no context and no function: any name is
taken for one, since which of them exist is GitHub's to say. Only the standard
library.
"""

from dataclasses import dataclass
import re


@dataclass(frozen=True)
class Literal:
    """A string, a number (a float), true, false or null (None)."""
    value: object


@dataclass(frozen=True)
class Context:
    """A context by its name: `matrix`."""
    name: str


@dataclass(frozen=True)
class Index:
    """A property or an item of a value: `of.key` and `of['key']` are one tree, and key is STAR in `of.*`."""
    of: object
    key: object


@dataclass(frozen=True)
class Call:
    name: str
    arguments: tuple


@dataclass(frozen=True)
class Group:
    inner: object


@dataclass(frozen=True)
class Not:
    operand: object


@dataclass(frozen=True)
class Logical:
    """Operands joined by one operator, `||` or `&&`: `a || b || c` is one of three."""
    operator: str
    operands: tuple


@dataclass(frozen=True)
class Compare:
    operator: str
    left: object
    right: object


@dataclass(frozen=True)
class Star:
    """Every property or item, as a key."""


STAR = Star()

NAME = "name"
NUMBER = "number"
STRING = "string"
KEYWORD = "keyword"
END = "end"
SKIPPED = " \t\r\n"
PUNCTUATION = "()[],*"
OPERATORS = ("!=", "==", "<=", ">=", "&&", "||", "!", "<", ">")
EQUALITY = ("!=", "==")
ORDER = ("<", "<=", ">", ">=")
# What ends a name or a number, with the white space JavaScript's \s matches.
BOUNDARY = re.compile(r"[(\[)\],.!><=&|\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]")
QUOTED = re.compile(r"'((?:[^']|'')*)'")
LEGAL_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_-]*")
# The texts JavaScript's Number() converts.
DECIMAL = re.compile(r"[+-]?(?:Infinity|[0-9]+(?:\.[0-9]*)?(?:[eE][+-]?[0-9]+)?|\.[0-9]+(?:[eE][+-]?[0-9]+)?)")
RADIX = re.compile(r"0(?:[xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)")
KEYWORDS = {"true": True, "false": False, "null": None}
NUMBER_KEYWORDS = ("NaN", "Infinity")
# What a property or an index may follow, and then another.
INDEXED = (Group, Call, Context)


def tokens(text):
    """[(kind, value)] the tokens of an expression, END last; ValueError for text that is no token."""
    found = []
    at = 0
    while at < len(text):
        character = text[at]
        previous = found[-1][0] if found else None
        if character in SKIPPED:
            at += 1
            continue
        if character == "'":
            quoted = QUOTED.match(text, at)
            if quoted is None:
                raise ValueError(f"a string that does not end: {text[at:]}")
            found.append((STRING, quoted.group(1).replace("''", "'")))
            at = quoted.end()
            continue
        # A dot is a property's only after what can have one; elsewhere it starts a number.
        if character in PUNCTUATION or (character == "." and previous in (NAME, "]", ")", "*")):
            found.append((character, None))
            at += 1
            continue
        operator = next((operator for operator in OPERATORS if text.startswith(operator, at)), None)
        if operator is not None:
            found.append((operator, None))
            at += len(operator)
            continue
        numeric = character in "0123456789+-."
        end = at + 1
        while end < len(text) and (BOUNDARY.match(text, end) is None or (numeric and text[end] == ".")):
            end += 1
        word = text[at:end]
        at = end
        if numeric:
            found.append((NUMBER, number(word)))
        elif LEGAL_NAME.fullmatch(word) is None:
            raise ValueError(f"no name, number or operator: {word}")
        elif previous != "." and word in KEYWORDS:
            found.append((KEYWORD, KEYWORDS[word]))
        elif previous != "." and word in NUMBER_KEYWORDS:
            found.append((NUMBER, float(word)))
        else:
            found.append((NAME, word))
    found.append((END, None))
    return found


def number(word):
    if DECIMAL.fullmatch(word) is not None:
        return float(word)
    if RADIX.fullmatch(word) is not None:
        try:
            return float(int(word, 0))
        except OverflowError:
            return float("inf")
    raise ValueError(f"no number: {word}")


class Parser:
    """One pass over an expression's tokens, a method for each level of precedence, loosest first."""

    def __init__(self, found):
        self.tokens = found
        self.at = 0

    def kind(self):
        return self.tokens[self.at][0]

    def take(self, *kinds):
        """The next token where it is one of kinds, passing it; None otherwise."""
        if self.kind() not in kinds:
            return None
        token = self.tokens[self.at]
        self.at += 1
        return token

    def expect(self, kind):
        if self.take(kind) is None:
            raise ValueError(f"{self.kind()} where {kind} belongs")

    def logical(self, operator, operand):
        first = operand()
        if self.kind() != operator:
            return first
        operands = [first]
        while self.take(operator) is not None:
            operands.append(operand())
        return Logical(operator, tuple(operands))

    def expression(self):
        return self.logical("||", self.conjunction)

    def conjunction(self):
        return self.logical("&&", self.equality)

    def compare(self, operators, operand):
        left = operand()
        while True:
            operator = self.take(*operators)
            if operator is None:
                return left
            left = Compare(operator[0], left, operand())

    def equality(self):
        return self.compare(EQUALITY, self.order)

    def order(self):
        return self.compare(ORDER, self.negation)

    def negation(self):
        if self.take("!") is not None:
            return Not(self.negation())
        return self.indexed()

    def indexed(self):
        node = self.primary()
        if not isinstance(node, INDEXED):
            return node
        while True:
            if self.take("[") is not None:
                key = STAR if self.take("*") is not None else self.expression()
                self.expect("]")
            elif self.take(".") is not None:
                key = STAR if self.take("*") is not None else Literal(self.name("a property's name"))
            else:
                return node
            node = Index(node, key)

    def name(self, what):
        token = self.take(NAME)
        if token is None:
            raise ValueError(f"{self.kind()} where {what} belongs")
        return token[1]

    def primary(self):
        token = self.take(KEYWORD, NUMBER, STRING)
        if token is not None:
            return Literal(token[1])
        if self.take("(") is not None:
            inner = self.expression()
            self.expect(")")
            return Group(inner)
        called = self.name("a value")
        if self.take("(") is None:
            return Context(called)
        arguments = []
        while self.take(")") is None:
            arguments.append(self.expression())
            if self.kind() != ")":
                self.expect(",")
        return Call(called, tuple(arguments))


def parse(text):
    """The tree of an expression, None for an empty one; ValueError for text GitHub reads as none."""
    parser = Parser(tokens(text))
    if parser.kind() == END:
        return None
    try:
        tree = parser.expression()
    except RecursionError:
        raise ValueError("nested too deep") from None
    parser.expect(END)
    return tree
