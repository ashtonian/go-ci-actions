"""What a workflow file's entries hold, in whichever style they are written.

The outline (workflow_outline) lists a file's entries and items, a line each.
This reads what they hold: a scalar on its key's line, below it or over
several lines, a block scalar, a flow collection, a block mapping or
sequence, and an alias as what its anchor holds. What it does not read is
UNREAD, never a guess: a caller says so instead of taking a part for the
whole. Only the standard library, as the outline.
"""

import re

from workflow_outline import BLANK, BLOCK_SCALAR, FLOW_INDICATOR, MERGE, PLAIN, PROPERTIES, comment, entry, parse, scalar, scan
from workflow_outline import value as written

# An anchor's or an alias's name as every YAML version reads it. YAML 1.2 takes
# more into a name (`&a:b`) where YAML 1.1 ends it.
NAME = re.compile(r"[A-Za-z0-9_-]+")
# Where an anchor may be written, with the start of its name.
ANCHOR = re.compile(r"&([A-Za-z0-9_-]*)")
QUOTED = re.compile(r""""(?:[^"\\]|\\.)*"|'(?:[^']|'')*'""")
NULL = ("~", "null", "Null", "NULL")
# What no plain scalar starts with.
INDICATOR = "#\"'{}[],*&!|>@%`"


class Unread:
    """The data of a value this does not read."""

    def __repr__(self):
        return "UNREAD"


UNREAD = Unread()


class Value:
    """What one entry or item holds, and the line it starts on.

    data is None for nothing or a null, a str for a scalar, a list of Values
    for a sequence, a dict of Values by key for a mapping, or UNREAD. A scalar
    is its text: a quoted one decoded, a plain one as written, whatever type
    YAML would give it.
    """

    def __init__(self, line, data):
        self.line = line
        self.data = data

    def get(self, key):
        """The mapping's entry of that key; None without one, or for anything but a mapping."""
        return self.data.get(key) if isinstance(self.data, dict) else None


class Malformed(Exception):
    """Text this does not read as one value."""


def properties(node):
    """(anchors, readable) of what is written before the node's value: not readable is a tag, which may change
    what the value is, or an anchor whose name YAML versions read differently."""
    tokens = node.raw[:len(node.raw) - len(node.content)].split()
    names = [token[1:] for token in tokens if token.startswith("&")]
    return names, len(names) == len(tokens) and all(NAME.fullmatch(name) for name in names)


def fold(lines):
    """A folded scalar's lines as one text: a line break between two lines
    becomes a space, each blank line a line break, and a line indented past
    the others keeps the breaks around it."""
    text = ""
    previous = None
    blank = 0
    for line in lines:
        if not line:
            blank += 1
            continue
        if previous is None:
            text += "\n" * blank
        elif previous[0] in BLANK or line[0] in BLANK:
            text += "\n" * (blank + 1)
        elif blank:
            text += "\n" * blank
        else:
            text += " "
        text += line
        previous, blank = line, 0
    return text


def block_scalar(node):
    """The text of the block scalar the node holds, as YAML reads it. None for
    one YAML refuses (a line of text that starts left of the scalar's
    indentation, or a leading line of more spaces than it) and for one
    parsers read differently.

    `|` keeps the line breaks and `>` folds them. Of the breaks after the
    last line that holds text, `-` keeps none, `+` every one, and neither the
    first. The first line that holds more than spaces sets the indentation,
    unless the header states it. A comment left of the indentation ends the
    scalar.
    """
    header = BLOCK_SCALAR.match(node.content)
    indicators = header.group("indicators")
    spaces = [len(line) - len(line.lstrip(" ")) for line in node.rest]
    first = next((n for n, line in enumerate(node.rest) if line.strip(" ")), None)
    explicit = [int(ch) for ch in indicators if ch.isdigit()]
    if explicit:
        width = node.indent + explicit[0]
    elif first is None:
        width = max(spaces, default=0)
    else:
        # Text is indented past its key: a first line that is not is no part of the scalar.
        width = max(spaces[first], node.indent + 1)
        if any(indent > width for indent in spaces[:first]):
            return None
    lines = []
    ended = False
    for line, indent in zip(node.rest, spaces):
        outside = indent < width and line.strip(" ")
        if outside and not line.strip(BLANK).startswith("#"):
            return None
        ended = ended or bool(outside)
        if ended and not outside and line.strip(BLANK):
            return None
        if not ended:
            lines.append(line[width:])
    # Where the scalar runs to a file's end that has no line break, parsers
    # differ on whether its last line has one. `-` drops it either way.
    if node.open_end and not ended and "-" not in indicators:
        return None
    breaks = 0
    while lines and not lines[-1]:
        lines.pop()
        breaks += 1
    if lines:
        breaks += 1
    body = "\n".join(lines) if header.group("style") == "|" else fold(lines)
    if "+" in indicators:
        return body + "\n" * breaks
    if "-" in indicators or not lines or not breaks:
        return body
    return body + "\n"


def one_line(node):
    """The node's value as one line, without its comments: the text on its
    key's line and the lines that continue it, a space between two.

    None where YAML joins the lines another way or not at all: a blank line
    inside a scalar, a plain scalar that goes on after a comment, or a
    mapping entry inside a plain scalar. A line break a double-quoted scalar
    escapes leaves an escape its reader refuses.
    """
    parts = []
    # gap: a blank line inside a scalar, which is a line break if the scalar goes on.
    state, started, ended, gap = None, False, False, False
    for index, text in enumerate([node.raw] + [line.strip(BLANK) for line in node.rest]):
        if not text:
            gap = gap or started and (state is None or state[0] is not None or state[2] == PLAIN)
            continue
        if not started:
            part, state = written(text)
            content = part[PROPERTIES.match(part).end():]
            started = bool(content)
            # The outline keeps the key's line without its comment.
            commented = node.commented if index == 0 else len(part) < len(text)
            ended = started and state is None and commented
        elif state is not None:
            quote, depth, mode, end = scan(text, *state)
            state = (quote, depth, mode)
            part = text[:end].rstrip(BLANK)
        else:
            part = text[:comment(text)].rstrip(BLANK)
            if part and (ended or entry(part)):
                return None
            # A plain scalar ends at a comment.
            ended = ended or len(part) < len(text)
        if part and gap:
            return None
        if part:
            parts.append(part)
    return " ".join(parts)


def written_under(node):
    """What the outline keeps of the lines the node and the nodes under it are written on."""
    yield from (node.prefix, node.raw, *node.rest, *node.unread)
    for child in node.children:
        yield from written_under(child)


def plain(text):
    """A plain scalar's data: None for a null, else its text."""
    if text in NULL:
        return None
    if not text or text[0] in INDICATOR or text[0] in "-?:" and text[1:2] in ("", *BLANK):
        raise Malformed(text)
    return text


class Line:
    """One value written on one line of text, read from its start."""

    def __init__(self, text, line, reader):
        self.text = text
        self.at = 0
        self.line = line
        self.reader = reader

    def peek(self):
        return self.text[self.at:self.at + 1]

    def blank(self):
        while self.peek() and self.peek() in BLANK:
            self.at += 1

    def name(self):
        """An anchor's or an alias's name: the text up to a blank or a flow indicator."""
        start = self.at
        while self.peek() and self.peek() not in BLANK and self.peek() not in FLOW_INDICATOR:
            self.at += 1
        if not NAME.fullmatch(self.text, start, self.at):
            raise Malformed(self.text)
        return self.text[start:self.at]

    def anchors(self):
        """The names of the anchors the value carries. A tag may change what the value is, so none is read."""
        names = []
        while self.peek() == "&":
            self.at += 1
            names.append(self.name())
            self.blank()
        if self.peek() == "!":
            raise Malformed(self.text)
        return names

    def whole(self):
        """The line's one value: a block mapping's or a sequence's, where a plain scalar runs to the line's end."""
        value = self.value(self.block_plain)
        self.blank()
        if self.at != len(self.text):
            raise Malformed(self.text)
        return value

    def value(self, read_plain):
        self.blank()
        names = self.anchors()
        if self.peek() == "*":
            if names:
                raise Malformed(self.text)
            self.at += 1
            return self.reader.aliased(self.name(), self.line)
        reading = self.reader.start(names, self.line)
        if self.peek() == "[":
            data = self.sequence()
        elif self.peek() == "{":
            data = self.mapping()
        elif self.peek() and self.peek() in "\"'":
            data = self.quoted()
        else:
            data = read_plain()
        return self.reader.finish(names, reading, Value(self.line, data))

    def sequence(self):
        self.at += 1
        items = []
        while True:
            self.blank()
            if self.peek() == "]":
                self.at += 1
                return items
            items.append(self.value(self.flow_plain))
            self.blank()
            if self.peek() == ",":
                self.at += 1
            elif self.peek() != "]":
                # Also an entry written among the items (`[a: b]`).
                raise Malformed(self.text)

    def mapping(self):
        self.at += 1
        entries = {}
        while True:
            self.blank()
            if self.peek() == "}":
                self.at += 1
                return entries
            key = self.value(self.flow_plain)
            # A merge key holds another mapping's entries in YAML 1.1, and one entry in YAML 1.2.
            if not isinstance(key.data, str) or key.data in entries or key.data == MERGE:
                raise Malformed(self.text)
            held = Value(self.line, None)
            self.blank()
            if self.peek() == ":":
                self.at += 1
                self.blank()
                if self.peek() not in (",", "}"):
                    held = self.value(self.flow_plain)
            entries[key.data] = held
            self.blank()
            if self.peek() == ",":
                self.at += 1
            elif self.peek() != "}":
                raise Malformed(self.text)

    def quoted(self):
        match = QUOTED.match(self.text, self.at)
        text = scalar(match.group()) if match else None
        if text is None:
            raise Malformed(self.text)
        self.at = match.end()
        return text

    def flow_plain(self):
        """A plain scalar inside a flow collection: up to a flow indicator, or a colon that ends a key."""
        start = self.at
        while self.peek() and self.peek() not in FLOW_INDICATOR:
            following = self.text[self.at + 1:self.at + 2]
            if self.peek() == ":" and (not following or following in BLANK or following in FLOW_INDICATOR):
                break
            self.at += 1
        text = self.text[start:self.at].rstrip(BLANK)
        if text[:1] in ("?", ":"):
            # YAML 1.1 reads either as an indicator here, whatever follows it.
            raise Malformed(text)
        return plain(text)

    def block_plain(self):
        text = self.text[self.at:].rstrip(BLANK)
        self.at = len(self.text)
        if not text:
            return None
        if re.search(r":(?:[ \t]|$)", text):
            # YAML refuses a mapping entry inside a plain scalar.
            raise Malformed(text)
        return plain(text)


class Reader:
    """Reads an outline's nodes in the file's order, so that an alias names the nearest anchor above it."""

    def __init__(self):
        self.anchored = {}
        # Anchors that text this did not read may define: an alias of one could name that definition.
        self.hidden = set()

    def start(self, names, line):
        """Anchor the names to a value that is being read: an alias inside it names nothing read.

        From here on each name is this anchor's, whatever unread text above it may define.
        """
        reading = Value(line, UNREAD)
        for name in names:
            self.anchored[name] = reading
            self.hidden.discard(name)
        return reading

    def finish(self, names, reading, value):
        """Anchor to value the names start gave reading, but for one a value inside it has taken since."""
        for name in names:
            if self.anchored[name] is reading:
                self.anchored[name] = value
        return value

    def aliased(self, name, line):
        if name in self.hidden or name not in self.anchored:
            return Value(line, UNREAD)
        return self.anchored[name]

    def hide(self, lines):
        for line in lines:
            self.hidden.update(name for name in ANCHOR.findall(line) if name)

    def read(self, node):
        """The Value the node holds."""
        for token in node.prefix.split():
            if NAME.fullmatch(token[1:]) and token.startswith("&"):
                null = not node.quoted and node.key in NULL
                self.anchored[token[1:]] = Value(node.line, None if null else node.key)
                self.hidden.discard(token[1:])
            else:
                self.hide([token])
        if node.children:
            return self.collection(node)
        if node.unread:
            self.hide([node.raw, *node.rest, *node.unread])
            return Value(node.line, UNREAD)
        if BLOCK_SCALAR.match(node.content):
            names, readable = properties(node)
            text = block_scalar(node) if readable else None
            value = Value(node.line, UNREAD if text is None else text)
            return self.finish(names, self.start(names, node.line), value)
        text = one_line(node)
        if text is None:
            self.hide([node.raw, *node.rest])
            return Value(node.line, UNREAD)
        try:
            return Line(text, node.line, self).whole()
        except Malformed:
            self.hide([text])
            return Value(node.line, UNREAD)

    def collection(self, node):
        """A block mapping or sequence: every entry or item a line of its own under the node."""
        names, readable = properties(node)
        reading = self.start(names, node.line)
        held = [(child.key, self.read(child)) for child in node.children]
        keys = [key for key, _ in held if key is not None]
        data = UNREAD
        if node.unread or node.content or node.rest or not readable:
            pass
        elif not keys:
            data = [item for _, item in held]
        elif len(keys) == len(held) and len(set(keys)) == len(keys) and MERGE not in keys:
            data = dict(held)
        if data is UNREAD:
            # What is under a collection this does not read may not be what it was read as.
            self.hide(written_under(node))
        return self.finish(names, reading, Value(node.line, data))


def values(text):
    """The Value of the workflow file's one document: its top-level mapping, or UNREAD."""
    return Reader().read(parse(text))


def dispatch_takes_inputs(text):
    """Whether the workflow's workflow_dispatch trigger declares inputs.

    True also when the workflow has no such trigger or its `on` is not read:
    a caller treats an unknown as inputs that may narrow the run.
    """
    trigger = values(text).get("on")
    if trigger is None:
        return True
    if isinstance(trigger.data, str):
        return trigger.data != "workflow_dispatch"
    if isinstance(trigger.data, list):
        return not any(event.data == "workflow_dispatch" for event in trigger.data)
    dispatch = trigger.get("workflow_dispatch")
    if dispatch is None or dispatch.data is UNREAD or isinstance(dispatch.data, (str, list)):
        return True
    inputs = dispatch.get("inputs")
    return inputs is not None and inputs.data is not None and inputs.data != {}
