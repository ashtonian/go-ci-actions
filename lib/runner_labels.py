#!/usr/bin/env python3
"""Fail a workflow that names a self-hosted runner label no runner carries.

GitHub never assigns a job whose runs-on names a label no registered runner
carries. The job waits until it is cancelled, and its run holds its
concurrency group meanwhile. This reads every workflow's runs-on, the
`runner`/`*-runner` inputs of reusable workflow calls and the defaults of such
inputs, and checks each label against the labels the repository's runners
carry. Those come from labels-file, or from the runner label service: the
endpoint input, else the runner's CI_RUNNER_LABELS_URL, else runnerLabelsURL
in the runner bundle ($RUNNER_TOOL_CACHE/go-ci-cache/v1/config.json, which
job containers see too).

Only a definitive answer fails: when the service cannot be reached, or no list
is configured, the step warns and passes. A place whose YAML is not read
(workflow_values' UNREAD), or whose expression is none GitHub reads
(expression_syntax), is a warning too: the labels named there are not checked,
and the rest are.
"""

import fnmatch
import http.client
import json
import os
from pathlib import Path
import re
import sys
import urllib.parse

import expression_syntax
from workflow_outline import read_file
from workflow_values import UNREAD, Value, values

# GitHub-hosted images: valid wherever the account may use hosted runners.
HOSTED = ("ubuntu-*", "windows-*", "macos-*")
CONNECT_TIMEOUT = 3
READ_TIMEOUT = 10
MAX_RESPONSE = 1024 * 1024
MAX_BUNDLE = 64 * 1024
REPOSITORY = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}")

EXPRESSION = "${{"
EXPRESSION_END = "}}"
# What a JSON list, object or string starts with.
JSON_START = ("[", "{", "\"")


class Unavailable(Exception):
    """No list of labels to check against."""


def json_value(text, line):
    """The Value a JSON text holds, shaped as a workflow's own values are; None for text that is no JSON."""
    def shaped(data):
        if isinstance(data, list):
            return Value(line, [shaped(item) for item in data])
        if isinstance(data, dict):
            return Value(line, {key: shaped(item) for key, item in data.items()})
        if data is None or isinstance(data, str):
            return Value(line, data)
        # A number or a boolean, as the workflow's own are: by its text.
        return Value(line, json.dumps(data))

    try:
        return shaped(json.loads(text))
    except (ValueError, RecursionError):
        return None


def matrix_key(node):
    """The key an index or a property is written with: a string, or a whole number, which is an item of a list; None for any other."""
    if not isinstance(node, expression_syntax.Literal):
        return None
    if isinstance(node.value, str):
        return node.value
    if isinstance(node.value, float) and node.value >= 0 and node.value.is_integer():
        return int(node.value)
    return None


def matrix_path(node):
    """The keys that reach a property of the matrix context (`matrix.os.runner`, `matrix['os']`, `matrix.pool[0]`); None for any other tree."""
    keys = []
    while isinstance(node, (expression_syntax.Index, expression_syntax.Group)):
        if isinstance(node, expression_syntax.Group):
            node = node.inner
            continue
        key = matrix_key(node.key)
        if key is None:
            return None
        keys.append(key)
        node = node.of
    if not keys or not isinstance(node, expression_syntax.Context) or node.name.lower() != "matrix":
        return None
    keys.reverse()
    return keys


def results(node, parsed=False):
    """[(held, parsed)] what an expression's tree says it may evaluate to: each string, and each matrix property as its keys.

    `a || b` evaluates to either. `a && b` evaluates to a only where a is
    false, which no label is, so it gives what b does. case gives one of its
    values or its default, and fromJSON what its argument does, parsed: the
    JSON a string holds. A comparison, a negation and any other function give
    a value of their own, and what an index takes from anything but the
    matrix is not followed.
    """
    if isinstance(node, expression_syntax.Group):
        return results(node.inner, parsed)
    if isinstance(node, expression_syntax.Logical):
        if node.operator == "&&":
            return results(node.operands[-1], parsed)
        return [found for operand in node.operands for found in results(operand, parsed)]
    if isinstance(node, expression_syntax.Literal):
        return [(node.value, parsed)] if isinstance(node.value, str) else []
    if isinstance(node, expression_syntax.Call):
        name = node.name.lower()
        # JSON that is parsed twice is not followed.
        if name == "fromjson" and len(node.arguments) == 1 and not parsed:
            return results(node.arguments[0], True)
        if name == "case" and len(node.arguments) >= 3:
            # case(condition, value, ..., default): each value follows its condition, and the default is last.
            given = node.arguments[1:-1:2] + node.arguments[-1:]
            return [found for argument in given for found in results(argument, parsed)]
        return []
    path = matrix_path(node)
    return [(path, parsed)] if path is not None else []


def expression_end(text, start):
    """Where the expression that starts at start ends, past its `}}`: the first outside a quoted string. ValueError without one."""
    quoted = False
    for at in range(start + len(EXPRESSION), len(text)):
        if text[at] == "'":
            quoted = not quoted
        elif not quoted and text[at] == "}" and text[at - 1] == "}":
            return at + 1
    raise ValueError("an expression that does not end")


def expressions(data):
    """(trees, sole) of a scalar that holds expressions: the tree of each, and whether it is one expression and nothing around it.

    Each is found as GitHub's template reader finds it (actions/languageservices,
    workflow-parser). ValueError where GitHub reads one as none: it does not
    end, it is empty, or its text is no expression.
    """
    text = data.strip()
    trees = []
    sole = False
    start = text.find(EXPRESSION)
    while start >= 0:
        end = expression_end(text, start)
        tree = expression_syntax.parse(text[start + len(EXPRESSION):end - len(EXPRESSION_END)])
        if tree is None:
            raise ValueError("an empty expression")
        trees.append(tree)
        sole = start == 0 and end == len(text)
        start = text.find(EXPRESSION, end)
    return trees, sole


def string_value(text, parsed, line):
    """The Value of a string an expression may evaluate to: itself, or parsed the JSON it holds, not read where it holds none."""
    if not parsed:
        return Value(line, text)
    held = json_value(text, line)
    return held if held is not None else Value(line, UNREAD)


def member(value, key):
    """What an expression's index or property takes from a value: a mapping's entry of that key, whatever the key's case, or a list's item of that number.

    A number is a mapping's key by its digits. None without one. Not read
    where two keys differ by case alone: which of them an expression takes is
    not known.
    """
    if isinstance(value.data, list):
        return value.data[key] if isinstance(key, int) and key < len(value.data) else None
    if not isinstance(value.data, dict):
        return None
    wanted = str(key).lower()
    named = [held for name, held in value.data.items() if name.lower() == wanted]
    if len(named) > 1:
        return Value(value.line, UNREAD)
    return named[0] if named else None


def labels(value, matrix=None, read=None):
    """[(line, label)] a runs-on-like value names: a label, a list of them, `labels:`, or an expression.

    The label is UNREAD where the value is not read. A label built around an
    expression (`arc-${{ matrix.size }}`) is not known from its text, and
    names none, as an empty string does. read is what reads each value an
    expression may evaluate to: this function, unless the caller reads a
    string another way.
    """
    read = read or labels
    data = value.data
    if data is UNREAD:
        return [(value.line, UNREAD)]
    if data is None:
        return []
    if isinstance(data, list):
        return [found for item in data for found in labels(item, matrix, read)]
    if isinstance(data, dict):
        # A runner group alone (`group:`) names no label to check.
        named = data.get("labels")
        return labels(named, matrix, read) if named is not None else []
    if EXPRESSION not in data:
        label = data.strip()
        return [(value.line, label)] if label else []
    try:
        trees, sole = expressions(data)
    except ValueError:
        return [(value.line, UNREAD)]
    if not sole:
        return []
    found = []
    for held, parsed in results(trees[0]):
        if isinstance(held, str):
            found += read(string_value(held, parsed, value.line))
        else:
            found += matrix_labels(matrix, held, json_labels if parsed else read)
    return found


def json_labels(value):
    """[(line, label)] a string that is read as JSON names: the labels of the JSON it holds, and not read where it holds none."""
    held = None
    if isinstance(value.data, str) and EXPRESSION not in value.data:
        held = json_value(value.data, value.line)
    return labels(held) if held is not None else [(value.line, UNREAD)]


def input_labels(value, matrix=None):
    """[(line, label)] a runner input names: what labels reads of it, and of the JSON a string holds.

    An input is a string, so a caller passes a list of labels as JSON
    (`runner: '["self-hosted","arc-a"]'`) for the called workflow to read
    with fromJSON: written out, as a literal of an expression or as a matrix
    value. A string that starts as JSON and is none is not read.
    """
    data = value.data
    if isinstance(data, str) and EXPRESSION not in data and data.strip().startswith(JSON_START):
        return json_labels(value)
    return labels(value, matrix, input_labels)


def alternatives(value):
    """[Value] what a matrix, an axis or `include` may be: itself, or each collection the JSON in its expression's text holds."""
    if not isinstance(value.data, str) or EXPRESSION not in value.data:
        return [value]
    try:
        trees, sole = expressions(value.data)
    except ValueError:
        return [Value(value.line, UNREAD)]
    if not sole:
        return [value]
    held = [string_value(text, parsed, value.line) for text, parsed in results(trees[0]) if isinstance(text, str)]
    return [given for given in held if given.data is not None and not isinstance(given.data, str)]


def matrix_labels(matrix, path, read):
    """[(line, label)] the strategy matrix gives the property at path: under its values and its include entries, each read by read.

    A matrix, an axis or an include that is an expression is made when the
    workflow runs: it names the labels of the JSON its text holds
    (`fromJSON('["arc-a"]')`), and none where it holds none.
    """
    if matrix is None:
        return []
    found = []
    held = []
    for given in alternatives(matrix):
        if given.data is UNREAD:
            found.append((given.line, UNREAD))
            continue
        axis = member(given, path[0])
        for listed in alternatives(axis) if axis is not None else []:
            held += listed.data if isinstance(listed.data, list) else [listed]
        include = given.get("include")
        for included in alternatives(include) if include is not None else []:
            if included.data is UNREAD:
                found.append((included.line, UNREAD))
            for combination in included.data if isinstance(included.data, list) else []:
                if combination.data is UNREAD:
                    found.append((combination.line, UNREAD))
                elif member(combination, path[0]) is not None:
                    held.append(member(combination, path[0]))
    for value in held:
        for key in path[1:]:
            if value is not None and value.data is not UNREAD:
                value = member(value, key)
        if value is not None:
            found += read(value)
    return found


def runner_input(name):
    return name == "runner" or name.endswith("-runner")


def workflow_labels(text):
    """[(line, label, where)] every runner label the workflow names.

    The label is UNREAD for a place this does not read, whose labels are
    therefore not known.
    """
    found = []

    def entries(value, where):
        """The mapping's entries, noting one that is not read."""
        if value is None:
            return {}
        if value.data is UNREAD:
            found.append((value.line, UNREAD, where))
        return value.data if isinstance(value.data, dict) else {}

    def note(named, where):
        found.extend((line, label, where) for line, label in named)

    top = entries(values(text), "the workflow")
    call = entries(entries(top.get("on"), "`on`").get("workflow_call"), "`on.workflow_call`")
    for name, declared in entries(call.get("inputs"), "`on.workflow_call.inputs`").items():
        default = entries(declared, f"input `{name}`").get("default")
        if runner_input(name) and default is not None:
            note(input_labels(default), f"input `{name}`'s default")
    for name, job in entries(top.get("jobs"), "`jobs`").items():
        body = entries(job, f"job `{name}`")
        matrix = entries(body.get("strategy"), f"job `{name}`'s strategy").get("matrix")
        if "uses" in body:
            for key, given in entries(body.get("with"), f"job `{name}`'s inputs").items():
                if runner_input(key):
                    note(input_labels(given, matrix), f"job `{name}` input `{key}`")
            continue
        if "runs-on" in body:
            note(labels(body["runs-on"], matrix), f"job `{name}`")
    return found


def scoped(data, repository):
    """The label list in a labels file: a list, {"labels": [...]}, or {scope: [...]} per scope."""
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get("labels"), list):
        return data["labels"]
    if isinstance(data, dict):
        owner = repository.split("/", 1)[0]
        return [*data.get(owner, []), *data.get(repository, [])]
    raise ValueError("labels-file must hold a list, {\"labels\": [...]}, or {scope: [...]}")


def service_url(name, value):
    """value as an HTTP(S) origin without credentials or a fragment, as the setup action takes runner URLs."""
    if not isinstance(value, str) or re.search(r"[\s,|]", value):
        raise ValueError(f"{name} must be a single HTTP(S) URL")
    url = urllib.parse.urlsplit(value)
    if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password or url.fragment:
        raise ValueError(f"{name} must be HTTP(S) without credentials or a fragment")
    return value


def bundle_url(env):
    """runnerLabelsURL from the runner-owned bundle under the tool cache, or empty."""
    cache = env.get("RUNNER_TOOL_CACHE", "")
    if not cache:
        return ""
    path = Path(cache) / "go-ci-cache" / "v1" / "config.json"
    if not path.is_file() or path.stat().st_size > MAX_BUNDLE:
        return ""
    config = json.loads(path.read_text(encoding="utf-8"))
    return config.get("runnerLabelsURL", "") if isinstance(config, dict) and config.get("version") == 1 else ""


def fetch(endpoint, repository):
    # http.client follows no redirect: a 3xx is an answer other than 200.
    url = urllib.parse.urlsplit(endpoint.rstrip("/"))
    target = url.path + "/v1/labels?" + urllib.parse.urlencode({"repository": repository})
    connection_type = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    connection = connection_type(url.hostname, url.port, timeout=CONNECT_TIMEOUT)
    try:
        connection.connect()
        connection.sock.settimeout(READ_TIMEOUT)
        connection.request("GET", target, headers={"Accept": "application/json"})
        response = connection.getresponse()
        body = response.read(MAX_RESPONSE + 1)
    except (OSError, http.client.HTTPException) as error:
        raise Unavailable(f"the runner label service did not answer ({error})") from error
    finally:
        connection.close()
    if response.status != 200:
        raise Unavailable(f"the runner label service answered HTTP {response.status}")
    if len(body) > MAX_RESPONSE:
        raise Unavailable("the runner label service's answer is oversized")
    try:
        carried = json.loads(body)["labels"]
    except (ValueError, KeyError, TypeError) as error:
        raise Unavailable(f"the runner label service's answer is malformed ({error})") from error
    if not isinstance(carried, list) or not all(isinstance(label, str) for label in carried):
        raise Unavailable("the runner label service's answer is malformed")
    return carried


def runner_labels(env, repository):
    path = env.get("INPUT_LABELS_FILE", "").strip()
    if path:
        return scoped(json.loads(Path(path).read_text(encoding="utf-8")), repository)
    endpoint = env.get("INPUT_ENDPOINT", "").strip()
    if endpoint:
        return fetch(service_url("endpoint", endpoint), repository)
    # A runner's own setting that is broken is the runner's problem, not this
    # change's: it skips the check like a missing one.
    try:
        endpoint = env.get("CI_RUNNER_LABELS_URL", "").strip() or bundle_url(env)
        if endpoint:
            return fetch(service_url("the runner's label service URL", endpoint), repository)
    except (ValueError, OSError) as error:
        raise Unavailable(f"the runner's label service setting is unusable ({error})") from error
    raise Unavailable("no runner label list: the runner names no label service (CI_RUNNER_LABELS_URL or "
                      "runnerLabelsURL in its bundle), and neither endpoint nor labels-file is given")


def problems(workflows, carried, allow):
    """([(path, line, message)], [(path, line, message)]): each label neither carried nor allowed, and each
    place whose labels are not read."""
    valid = set(carried)
    patterns = (*HOSTED, *allow)
    found = []
    unread = []
    for path in workflows:
        for line, label, where in workflow_labels(read_file(path)):
            # What a file holds as a whole, in flow style or unread, has no line of its own.
            at = max(line, 1)
            if label is UNREAD:
                unread.append((path, at, f"{where} holds YAML or an expression this does not read, so the runner labels "
                                         "named there are not checked (see Runner labels in the README)"))
            elif label not in valid and not any(fnmatch.fnmatchcase(label, pattern) for pattern in patterns):
                found.append((path, at, f"{where} names runner label `{label}`, which no runner of this "
                                        "repository carries: the job would wait until cancelled"))
    return found, unread


def lines(value):
    return [line.strip() for line in value.splitlines() if line.strip() and not line.strip().startswith("#")]


def output(name, value):
    if target := os.environ.get("GITHUB_OUTPUT"):
        with open(target, "a", encoding="utf-8") as stream:
            stream.write(f"{name}={value}\n")


def summary(text):
    if target := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(target, "a", encoding="utf-8") as stream:
            stream.write(text + "\n")


def main(env=os.environ):
    repository = env.get("INPUT_REPOSITORY", "").strip() or env.get("GITHUB_REPOSITORY", "")
    if not REPOSITORY.fullmatch(repository):
        raise ValueError(f"repository {repository!r} is not <owner>/<name>")
    directory = Path(env.get("INPUT_WORKFLOWS", "").strip() or ".github/workflows")
    workflows = sorted(p for p in directory.glob("*") if p.suffix in (".yml", ".yaml") and p.is_file())
    if not workflows:
        # Passing here would report a check that read nothing.
        raise ValueError(f"{directory} holds no workflow file (*.yml or *.yaml)")
    try:
        carried = runner_labels(env, repository)
    except Unavailable as error:
        print(f"::warning::runner label check skipped: {error}")
        summary(f"Runner labels: check skipped, {error}.")
        output("checked", "false")
        return 0
    found, unread = problems(workflows, carried, lines(env.get("INPUT_ALLOW", "")))
    for path, line, message in found:
        print(f"::error file={path},line={line}::{message}")
    for path, line, message in unread:
        print(f"::warning file={path},line={line}::{message}")
    output("checked", "true")
    summary(f"Runner labels: {len(workflows)} workflow(s) checked against {len(carried)} label(s) for "
            f"{repository}; {len(found)} problem(s), {len(unread)} place(s) not read.")
    print(f"runner labels: {len(workflows)} workflow(s), {len(carried)} label(s), {len(found)} problem(s), "
          f"{len(unread)} place(s) not read")
    return 1 if found else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError) as error:
        print(f"runner-labels failed: {error}", file=sys.stderr)
        sys.exit(1)
