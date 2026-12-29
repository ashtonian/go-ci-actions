"""A workflow file's outline: enough YAML for the keys the actions read.

Each mapping entry and sequence item is a Node with the line it sits on, so
callers can point at it. Only the standard library: the actions run on any
runner's python3.
"""

import json
import re

# YAML's white space: a space or a tab, and nothing else Unicode calls one.
BLANK = " \t"
# A mapping entry's key, quoted or plain, and the text after its colon. A plain
# key starts with no YAML indicator, so a flow collection or an alias on a
# line of its own is not an entry. It ends at the first colon before a blank
# or the line's end, and holds a `#` only where none starts a comment (`c#`).
KEY = re.compile(
    r"""^(?P<key>"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^ \t#"'{}\[\],*&!|>@%`](?:[^: \t]|:(?![ \t]|$)|[ \t]+(?![ \t#]|:(?:[ \t]|$)))*)"""
    r"""[ \t]*:(?:[ \t]+(?P<rest>.*))?$""", re.S)
# A plain scalar that YAML 1.1 or 1.2 may read as something other than a
# string: a null, a boolean, a number, a timestamp or a merge key. It takes
# more than those forms (`1.2.3`): what it leaves is a string to both.
NOT_STRING = re.compile(
    r"^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF|<<|="
    r"|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)|[-+]?(?:[0-9]|\.[0-9])[0-9a-fA-FxXoO_.:eE+\-TtZz \t]*)$")
# The key YAML 1.1 reads as the entries of another mapping, and YAML 1.2 as a
# key like any other.
MERGE = "<<"
# A block scalar's header: its style, then its indentation and chomping
# indicators in either order.
BLOCK_SCALAR = re.compile(r"^(?P<style>[|>])(?P<indicators>[-+0-9]*)$")
# A node's anchor and tag, which come before its value or its key.
PROPERTIES = re.compile(r"(?:[&!][^ \t]*(?:[ \t]+|$))*")
# A document marker alone or before a blank, or a directive.
DOCUMENT = re.compile(r"(?:---|\.\.\.)(?:[ \t]|$)|%")
# The line breaks of every YAML version. str.splitlines splits at more.
LINE_BREAK = re.compile(r"\r\n|\r|\n")
# What some parsers read as a line break and others as text, so that they lay
# a file that holds one out differently: a carriage return no line feed
# follows, and the line breaks of YAML 1.1 alone.
BREAK_OR_TEXT = re.compile("\r(?!\n)|[\u0085\u2028\u2029]")
BYTE_ORDER_MARK = "\ufeff"
# What a quoted scalar or a flow collection starts with.
QUOTING = ("\"", "'", "[", "{")
FLOW_INDICATOR = ",[]{}"
# Where a flow collection's reading stands: a scalar may start, a plain one is
# being read, or one has ended.
START, PLAIN, AFTER = "start", "plain", "after"
EXPRESSION = "${{"


class Node:
    """One mapping entry (`key` set) or sequence item (`key` None) and what it holds.

    raw is the value as written on the node's line, without its comment, and
    content is raw without its anchor and tag; prefix is the anchor and tag
    its key carries, and quoted whether the key is written in quotes.
    commented is whether a comment follows the value on its line. opaque is
    whether the outline shows less than the node holds: a value that runs past
    its line or starts below it, or a line under it that is no entry or item
    of its own. On the root it says the file is not one block mapping this
    reads whole. The lines the outline passes over are kept as written: rest
    holds those under the value, which continue it or are comments, and unread
    those it does not vouch for, which are no entry or item of their own or
    which a parser may read another way. open_end is whether the last line of
    rest is the file's last and ends without a line break.
    """

    def __init__(self, line, indent, key, raw, prefix="", quoted=False, commented=False):
        self.line = line
        self.indent = indent
        self.key = key
        self.raw = raw
        self.prefix = prefix
        self.quoted = quoted
        self.commented = commented
        self.content = raw[PROPERTIES.match(raw).end():]
        self.children = []
        self.rest = []
        self.unread = []
        self.opaque = False
        self.open_end = False

    def get(self, key):
        return next((c for c in self.children if c.key == key), None)


def read_file(path):
    """The text of the workflow file at path, its line ends as written.

    Python's text mode gives a carriage return alone as a line feed, the line
    break only some parsers read there (BREAK_OR_TEXT).
    """
    with open(path, encoding="utf-8", newline="") as stream:
        return stream.read()


def scan(text, quote=None, depth=0, mode=START):
    """Read one line of a quoted scalar or flow collection: (quote, depth, mode, end).

    quote is the quote the line starts inside, None for none; depth how many
    flow collections are open around it; mode where the reading stands. The
    result holds the three as the line leaves them, and where its comment
    starts: a `#` at its start or after a blank, outside quotes. A quote opens
    a scalar only where one may start: in a plain scalar it is text
    (`[don't, stop]`, `{at: 5 o'clock}`).
    """
    i = 0
    while i < len(text):
        ch = text[i]
        following = text[i + 1:i + 2]
        if quote == "'":
            if ch == "'" and following == "'":
                i += 1
            elif ch == "'":
                quote, mode = None, AFTER
        elif quote == "\"":
            if ch == "\\":
                i += 1
            elif ch == "\"":
                quote, mode = None, AFTER
        elif ch in BLANK:
            pass
        elif ch == "#" and (i == 0 or text[i - 1] in BLANK):
            return quote, depth, mode, i
        elif ch in "[{":
            depth, mode = depth + 1, START
        elif ch in "]}":
            depth, mode = max(depth - 1, 0), AFTER
        elif ch == ",":
            mode = START
        elif ch == ":" and (mode != PLAIN or following == "" or following in BLANK or following in FLOW_INDICATOR):
            mode = START
        elif mode == START and ch in "\"'":
            quote = ch
        elif mode == START and ch in "&!*":
            # An anchor or a tag comes before its value; an alias is one.
            while i + 1 < len(text) and text[i + 1] not in BLANK and text[i + 1] not in FLOW_INDICATOR:
                i += 1
            mode = AFTER if ch == "*" else START
        elif mode == START and ch == "?" and (following == "" or following in BLANK):
            pass
        else:
            mode = PLAIN
        i += 1
    return quote, depth, mode, len(text)


def comment(text):
    """Where a plain value's comment starts: a `#` at its start or after a blank."""
    for i, ch in enumerate(text):
        if ch == "#" and (i == 0 or text[i - 1] in BLANK):
            return i
    return len(text)


def value(text):
    """(raw, state) of a value as written after its key or dash.

    raw is it without its comment. state is how the line leaves a quoted
    scalar or flow collection, scan's (quote, depth, mode), and None for any
    other value: only those two hold a `#` or run on by their own syntax.
    """
    properties = PROPERTIES.match(text).end()
    content = text[properties:]
    if content[:1] in QUOTING:
        quote, depth, mode, end = scan(content)
        return text[:properties + end].rstrip(BLANK), (quote, depth, mode)
    return text[:properties + comment(content)].rstrip(BLANK), None


def indicator(text, indicators):
    """Whether text starts with one of the indicators, before a blank or alone."""
    return text[:1] != "" and text[:1] in indicators and text[1:2] in ("", *BLANK)


def entry(text):
    """KEY's match of a mapping entry's line. The key may carry an anchor or a tag.

    None where a sequence's dash or an explicit entry's `?` or `:` stands for
    the key: what follows is no plain key.
    """
    key = text[PROPERTIES.match(text).end():] if text[:1] in ("&", "!") else text
    if indicator(key, "-?:"):
        return None
    return KEY.match(key)


def unquote(text):
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        return text[1:-1]
    return text


def scalar(raw):
    """A one-line scalar's value as YAML reads it, or None for anything else.

    Plain scalars are taken as written; a double-quoted one is decoded with its
    escapes and a single-quoted one with its doubled quotes. A block scalar, a
    flow collection, an alias or a tag is None: the outline does not read it.
    """
    if not raw or BLOCK_SCALAR.match(raw) or raw[0] in "[{*&!|>":
        return None
    if raw[0] == '"':
        try:
            decoded = json.loads(raw)
        except ValueError:
            return None
        return decoded if isinstance(decoded, str) else None
    if raw[0] == "'":
        if len(raw) < 2 or raw[-1] != "'":
            return None
        return raw[1:-1].replace("''", "'")
    return raw


def shown(raw):
    """A one-line scalar when YAML reads it as a string that is not empty, or None.

    What GitHub shows for a name that is empty, or that YAML may read as a
    null, a boolean, a number or a timestamp, is not known.
    """
    text = scalar(raw)
    if not text or raw[0] not in "\"'" and NOT_STRING.match(text):
        return None
    return text


def parse(text):
    """Parse the YAML outline into a root Node.

    A node with a value has no block children, so the lines indented under it
    are the rest of that value, whatever they look like, and none is read as
    an entry. The file is left opaque at its root where a parser may lay it
    out another way than this does: a quoted scalar or flow collection still
    open where a line is indented no deeper, which some read as the rest of
    the value and some refuse; an explicit entry (`? key`); a value that
    starts with an indicator or holds an entry (`a: - b`, `a: b: c`); a line
    that is no entry, item or value this places; a value that starts below
    its key or dash after a comment in the first column, which the npm yaml
    parser reads as taking the lines after it, whatever their indent; a line
    break not every parser reads as one. Its lines are still read as entries,
    so that none of its keys is lost.
    """
    root = Node(0, -1, None, "")
    stack = [root]
    # The node whose value the lines under it continue, and how its quoted
    # scalar or flow collection stands (None for any other value).
    holder, state = None, None
    started, ended = False, False
    # Whether a comment started a line in the first column since the last entry or item.
    flush = False
    if text.startswith(BYTE_ORDER_MARK):
        text = text[1:]

    def attach(node):
        nonlocal flush
        flush = False
        while True:
            top = stack[-1]
            if top.indent < node.indent:
                break
            # A sequence may sit at its key's own indent (`steps:` then `- run: x`).
            if top.indent == node.indent and node.key is None and top.key is not None and not top.content:
                break
            stack.pop()
        stack[-1].children.append(node)
        stack.append(node)
        return node

    def doubtful(written):
        """Leave the file opaque at its root for text a parser may read another way."""
        root.opaque = True
        root.unread.append(written)

    def held(written, line):
        """(raw, commented) of a value as written after its key or dash, or on the line below its key."""
        nonlocal state
        raw, state = value(written)
        content = raw[PROPERTIES.match(raw).end():]
        # No value starts with an indicator or holds an entry: a parser that
        # takes one reads a collection here.
        if indicator(content, "-?:") or entry(content):
            doubtful(line)
        return raw, len(raw) < len(written.rstrip(BLANK))

    def continues(line, body, indent):
        """Whether the line is the rest of the held value, not an entry."""
        nonlocal state
        # A document marker ends a scalar that is the whole document.
        if holder is root and indent == 0 and body.startswith(("---", "...")) and DOCUMENT.match(body):
            return False
        if not body:
            holder.rest.append(line)
            return True
        quote, depth, _ = state or (None, 0, START)
        if quote is None and body.startswith("#"):
            holder.rest.append(line)
            return True
        opened = quote is not None or depth > 0
        # Every parser takes a collection's closing bracket at its key's indent.
        closing = quote is None and depth == 1 and indent == holder.indent and body[0] in "]}"
        if indent > holder.indent or closing:
            holder.opaque = True
            holder.rest.append(line)
            if opened:
                state = scan(body, *state)[:3]
            return True
        if opened:
            doubtful(line)
        return False

    if BREAK_OR_TEXT.search(text):
        doubtful(text)
    lines = LINE_BREAK.split(text)
    # What follows the last line break is a line only when it holds something.
    open_end = bool(lines[-1])
    if not open_end:
        lines.pop()
    for n, line in enumerate(lines, 1):
        body = line.strip(BLANK)
        indent = len(line) - len(line.lstrip(" "))
        if holder is not None:
            if continues(line, body, indent):
                continue
            holder = None
        if not body or body.startswith("#"):
            flush = flush or line.startswith("#")
            continue
        if indent == 0 and DOCUMENT.match(body):
            # One document is read. A `---` may start it and a `...` end it;
            # any other marker or directive means the file holds more.
            alone = not value(body[3:])[0]
            if body.startswith("---") and alone and not started and not root.children:
                started = True
            elif body.startswith("...") and alone and not ended:
                ended = True
            else:
                doubtful(line)
            continue
        if ended:
            doubtful(line)
        # A line may start several items (`- - a`): each but the last holds the next.
        while indicator(body, "-"):
            content = body[1:].lstrip(BLANK)
            if content and not indicator(content, "-?:") and not entry(content):
                break
            attach(Node(n, indent, None, ""))
            indent += len(body) - len(content)
            body = content
        if not body:
            continue
        if indicator(body, "-"):
            raw, commented = held(body[1:].lstrip(BLANK), line)
            node = attach(Node(n, indent, None, raw, commented=commented))
            holder = node if node.content else None
            continue
        explicit = indicator(body, "?:")
        match = None if explicit else entry(body)
        if not match:
            owner = next(node for node in reversed(stack) if node.indent < indent)
            # A value on a line below its key: the first line under a key that holds nothing yet.
            first = not owner.children and not owner.content and not owner.opaque
            owner.opaque = True
            content = body[PROPERTIES.match(body).end():]
            if first and not explicit and content:
                held(body, line)
                if flush:
                    doubtful(line)
                holder = owner
                owner.rest.append(line)
                continue
            owner.unread.append(line)
            # An anchor or a tag alone is its node's, whatever follows it. Any
            # other line this does not place may start what takes the lines
            # after it.
            if content:
                doubtful(line)
            continue
        written = match.group("key")
        key = scalar(written)
        raw, commented = held(match.group("rest") or "", line)
        prefix = body[:PROPERTIES.match(body).end()] if body[0] in "&!" else ""
        node = attach(Node(n, indent, unquote(written) if key is None else key, raw, prefix, written[0] in "\"'", commented))
        if key is None:
            # A key this does not read (a YAML escape JSON lacks) could be any key of its parent.
            stack[-2].opaque = True
            stack[-2].unread.append(line)
        holder = node if node.content else None
    if open_end and holder is not None and holder.rest:
        holder.open_end = True
    return root


def read_whole(root):
    """Whether the outline holds every job the file defines.

    It may not where it is opaque at its root, or a line among the jobs' keys
    is not read or is a merge key, which YAML 1.1 reads as the entries of
    another mapping: such a file may hold jobs the outline does not list. Nor
    does it where `jobs` or a job's ID is written twice: a parser takes the
    first, takes the last or refuses the file.
    """
    written = [node for node in root.children if node.key == "jobs"]
    if root.opaque or not written:
        return not root.opaque
    jobs = written[0]
    ids = [job.key for job in jobs.children if job.key is not None]
    return len(written) == 1 and not jobs.opaque and jobs.get(MERGE) is None and len(set(ids)) == len(ids)


class NamePattern:
    """The names GitHub shows for one job's runs in a workflow run's job list.

    A literal name (the job ID when `name` is unset) shows as itself, with its
    matrix values appended, `name (a, b)`, and a job that calls a reusable
    workflow shows each called job as `name / job`. A name holding an
    expression is evaluated, so only its literal prefix is known: every name
    starting with it may be the job's. A name the outline cannot read could be
    anything. An unknown pattern is a job of a workflow the outline does not
    read whole: the file may hold jobs the outline does not list, so no shown
    name is evidence for this one.
    """

    def __init__(self, literal=None, prefix=None, unknown=False):
        self.literal = literal
        self.prefix = prefix
        self.unknown = unknown

    def matches(self, name):
        if self.unknown:
            return False
        if self.literal is not None:
            return name == self.literal or name.startswith(self.literal + " (") or name.startswith(self.literal + " / ")
        return name.startswith(self.prefix)


def job_name_patterns(text):
    """{job ID: NamePattern} for every job the workflow's top-level jobs mapping defines.

    A job that is not a block mapping of its own lines (a flow mapping or an
    alias, on its key's line or under it) is one whose name is not read, and
    so is a name that runs past its line or is written twice; an anchor on
    the job's line leaves it a block. Where the outline does not hold every
    job (read_whole), the file may hold jobs this does not list, and every
    job it does list is unknown. lib/scope.cjs's workflowJobNames reads the
    same, and test/fixtures/job-names.json holds both to it.
    """
    root = parse(text)
    jobs = root.get("jobs")
    whole = read_whole(root)
    patterns = {}
    for job in jobs.children if jobs is not None else []:
        if job.key is None:
            continue
        if not whole:
            patterns[job.key] = NamePattern(unknown=True)
            continue
        names = [node for node in job.children if node.key == "name"]
        if job.opaque or job.content or len(names) > 1:
            patterns[job.key] = NamePattern(prefix="")
            continue
        if not names:
            # An ID is shown as written unless YAML may read it as something
            # else, or a merge key may give the job a name.
            unread = not job.key or not job.quoted and NOT_STRING.match(job.key) or job.get(MERGE) is not None
            patterns[job.key] = NamePattern(prefix="") if unread else NamePattern(literal=job.key)
            continue
        name = None if names[0].opaque else shown(names[0].raw)
        if name is None:
            patterns[job.key] = NamePattern(prefix="")
        elif EXPRESSION in name:
            patterns[job.key] = NamePattern(prefix=name[:name.index(EXPRESSION)])
        else:
            patterns[job.key] = NamePattern(literal=name)
    return patterns
