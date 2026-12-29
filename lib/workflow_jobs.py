"""A workflow's jobs as a workflow test reads them: each job's text, its if
and its needs, and every if in a workflow or a composite action.

Read through the value reader (workflow_values), in whichever YAML style the
file is written. What that reader does not read is an error here, never a
guess: a file that is not read whole, and a job, a step, an if or a needs
that is unread or is not what GitHub takes in its place.
"""

import workflow_outline
import workflow_values


class WorkflowError(ValueError):
    """A workflow this reader does not read; the message names the line or the job."""


def document(text):
    """The file's outline and the mapping it holds, for a file that is read whole."""
    root = workflow_outline.parse(text)
    if not workflow_outline.read_whole(root):
        raise WorkflowError("the file is not read whole, for a reason listed under Job names in docs/acceptance.md")
    held = workflow_values.Reader().read(root)
    if not isinstance(held.data, dict):
        raise WorkflowError("the file is not read as one mapping whose keys are each written once")
    return root, held


def mapping(held, what):
    """The value, once it is known to be a mapping this reads."""
    if not isinstance(held.data, dict):
        raise WorkflowError(f"line {held.line}: {what} is not read as a mapping")
    return held


def condition(holder, what):
    """The if of a job or a step as YAML reads it; None without one."""
    held = holder.get("if")
    if held is None:
        return None
    if not isinstance(held.data, str):
        raise WorkflowError(f"line {held.line}: the if of {what} is not read as one scalar")
    return held.data


def steps(holder, what):
    """Each step of a job or a composite action, as (step, what an error calls it)."""
    held = holder.get("steps")
    if held is None:
        return []
    if not isinstance(held.data, list):
        raise WorkflowError(f"line {held.line}: the steps of {what} are not read as a list")
    return [(mapping(step, "a step"), f"the step at line {step.line}") for step in held.data]


class Workflow:
    """One workflow file's jobs."""

    def __init__(self, text):
        self._text = text
        root, held = document(text)
        jobs = held.get("jobs")
        if jobs is None:
            raise WorkflowError("the workflow has no jobs")
        self._jobs = mapping(jobs, "jobs").data
        # How each job is written, which its value does not say. The jobs of a
        # flow mapping or an alias have no lines of their own.
        written = root.get("jobs")
        self._written = {node.key: node for node in written.children}
        # Where each job's text ends: at the next job's key, or the entry after jobs.
        ordered = sorted(node.line for node in written.children)
        after = [node.line for node in root.children if node.line > written.line]
        self._ends = dict(zip(ordered, ordered[1:] + [min(after, default=None)]))
        # Line n starts at _starts[n - 1]; the last entry is the text's end.
        self._starts = [0] + [match.end() for match in workflow_outline.LINE_BREAK.finditer(text)] + [len(text)]

    def jobs(self):
        """Every job's ID, in file order."""
        return list(self._jobs)

    def text(self, name):
        """The job's lines as written, from the one under its key to the one above the next job's key."""
        self._job(name)
        node = self._written.get(name)
        if node is None or node.content:
            raise WorkflowError(f"job {name} is not written on lines of its own under its key")
        end = self._ends[node.line]
        stop = self._starts[-1] if end is None else self._starts[end - 1]
        return self._text[self._starts[node.line]:stop]

    def gate(self, name):
        """The job's if, or None when it has none."""
        return condition(self._job(name), f"job {name}")

    def needs(self, name):
        """The IDs the job's needs lists: [] without one."""
        held = self._job(name).get("needs")
        if held is None:
            return []
        listed = held.data if isinstance(held.data, list) else [held]
        ids = [item.data for item in listed]
        if not all(isinstance(item, str) for item in ids):
            raise WorkflowError(f"line {held.line}: the needs of job {name} is not read as one ID or a list of IDs")
        return ids

    def upstream(self, name):
        """Every job the job needs, directly or through the jobs it needs, nearest first."""
        seen = []
        pending = self.needs(name)
        while pending:
            other = pending.pop(0)
            if other in seen:
                continue
            seen.append(other)
            pending.extend(self.needs(other))
        return seen

    def _job(self, name):
        held = self._jobs.get(name)
        if held is None:
            raise WorkflowError(f"the workflow has no job {name}")
        return mapping(held, f"job {name}")


def conditions(text):
    """Every if of a job or a step in a workflow or a composite action, in the order its job or step is written.

    A job or a step that is an alias is its anchor, whose if is listed once.
    """
    _, held = document(text)
    holders = []
    jobs = held.get("jobs")
    if jobs is not None:
        for name, job in mapping(jobs, "jobs").data.items():
            what = f"job {name}"
            holders.append((mapping(job, what), what))
            holders.extend(steps(job, what))
    runs = held.get("runs")
    if runs is not None:
        holders.extend(steps(mapping(runs, "runs"), "the action"))
    holders.sort(key=lambda named: named[0].line)
    found = []
    listed = set()
    for holder, what in holders:
        if id(holder) in listed:
            continue
        listed.add(id(holder))
        gate = condition(holder, what)
        if gate is not None:
            found.append(gate)
    return found
