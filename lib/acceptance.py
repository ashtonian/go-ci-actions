#!/usr/bin/env python3
"""Reuse a passing validation of a merge for the push that lands it on the default branch.

record runs once a run's validation jobs pass, and stores a receipt naming
the commit the run checked out: in a pull request run, GitHub's merge commit
of the head into the base; in a run dispatched on a branch, its head; in a
push to another branch, the commit pushed there, such as a merge staged on a
branch of its own to be validated before it lands. verify runs first in the
push that lands the merge. It trusts the receipt for nothing but that
commit's SHA: any job of the run could have written it, so verify reads the
commit itself, which jobs passed and what each selected from GitHub and the
push's own scope. When a run checked this very merge (same parents, same
tree), or the pushed commit itself on another branch, and a job the push
requires passed there having checked at least what the push needs, that job
need not run again.
"""

import datetime
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import typing
import urllib.error
import urllib.parse
import urllib.request
import zipfile

import artifact
import workflow_outline
import workflow_values

RECEIPT_VERSION = 2
RECEIPT_FILE = "acceptance.json"
MAX_RECEIPT = 128 * 1024
MAX_API_DOCUMENT = 4 * 1024 * 1024
MAX_SCOPE_DOCUMENT = 64 * 1024 * 1024
API_TIMEOUT = 10
LOOKUP_DEADLINE = 100
RECEIPT_RETENTION_DAYS = 7
MAX_JOB_PAGES = 10
SHA = re.compile(r"[0-9a-f]{40}")
WORKFLOW_PATH = re.compile(r"\.github/workflows/[A-Za-z0-9._-]+\.ya?ml")
JOB_ID = re.compile(r"[A-Za-z_][A-Za-z0-9_-]*")
# Events whose successful runs on the default branch prove a commit green: a
# push runs the scope measured from a green base, a schedule runs everything.
# A workflow_dispatch can narrow its work through inputs the scope never sees.
TRUNK_EVENTS = {"push", "schedule"}
# Events whose runs on a pull request's head validate it for its merge.
VALIDATION_EVENTS = {"pull_request", "workflow_dispatch"}
# Events whose runs record a receipt: those, and a push to a branch other
# than the default branch, whose run validates the commit pushed.
RECORD_EVENTS = VALIDATION_EVENTS | {"push"}


def commit(ref="HEAD"):
    """The checked-out commit, read from its object so a shallow clone works."""
    sha = subprocess.check_output(["git", "rev-parse", "--verify", ref + "^{commit}"], timeout=15, text=True).strip()
    header = subprocess.check_output(["git", "cat-file", "commit", sha], timeout=15, text=True).split("\n\n", 1)[0]
    tree, parents = "", []
    for line in header.splitlines():
        key, _, value = line.partition(" ")
        if key == "tree":
            tree = value
        elif key == "parent":
            parents.append(value)
    if not tree:
        raise ValueError("commit object has no tree")
    return {"sha": sha, "parents": parents, "tree": tree}


def workflow_file(input_name, name):
    """The path of a workflow file named by an input, as a file name or a path."""
    path = name if name.startswith(".github/") else ".github/workflows/" + name
    if not WORKFLOW_PATH.fullmatch(path):
        raise ValueError(f"{input_name} must be a file under .github/workflows: " + path)
    return path


def workflow_path(env):
    """The workflow file whose runs hold receipts: the input, else the running workflow."""
    name = artifact.input_value("workflow").strip()
    if name:
        return workflow_file("workflow", name)
    ref = env.get("GITHUB_WORKFLOW_REF", "")
    prefix = env["GITHUB_REPOSITORY"] + "/"
    if not ref.startswith(prefix) or "@" not in ref:
        raise ValueError("GITHUB_WORKFLOW_REF does not name a workflow of this repository")
    return workflow_file("workflow", ref[len(prefix):].split("@", 1)[0])


def history_workflow():
    """The workflow file whose trunk runs prove the base green, when the
    input names one; None is the receipts' workflow."""
    name = artifact.input_value("history-workflow").strip()
    return workflow_file("history-workflow", name) if name else None


def history_jobs():
    """The history workflow's job IDs whose jobs decide whether its run is green, one per line, or None."""
    names = [line.strip() for line in artifact.input_value("history-jobs").splitlines()
             if line.strip() and not line.strip().startswith("#")]
    if not names:
        return None
    invalid = [name for name in names if not JOB_ID.fullmatch(name)]
    if invalid:
        raise ValueError("history-jobs must name job IDs, one per line: " + ", ".join(invalid))
    return sorted(set(names))


def check_defined(path, names):
    """Refuse a history-jobs ID the workflow at path does not define, which would leave every run red.

    A workflow that is not read whole may define an ID its outline does not
    list: verify reports that instead, and reuses nothing.
    """
    text = workflow_outline.read_file(path)
    if not workflow_outline.read_whole(workflow_outline.parse(text)):
        return
    defined = workflow_outline.job_name_patterns(text)
    unknown = [name for name in names if name not in defined]
    if unknown:
        raise ValueError(f"history-jobs names IDs {Path(path).name} does not define: " + ", ".join(unknown))


def variables_digest():
    raw = artifact.input_value("variables").strip() or "{}"
    variables = json.loads(raw)
    if not isinstance(variables, dict):
        raise ValueError("variables must be the vars context as JSON")
    return hashlib.sha256(json.dumps(variables, sort_keys=True).encode()).hexdigest()


def receipt_name():
    name = artifact.input_value("name", "acceptance") or "acceptance"
    if not re.fullmatch(r"[A-Za-z0-9_.-]+", name):
        raise ValueError("invalid receipt name")
    return name


def event(env):
    return json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))


def build_receipt(env):
    """The receipt for this validation run; raises when a validation job failed or was cancelled.

    A pull request run validates GitHub's merge commit of its head. A
    workflow_dispatch run on a branch validates the branch head itself: a
    pull request whose own run cannot start (a bot's) is validated that way,
    and its receipt serves the merge when the merge has the head's tree. A
    push to a branch other than the default branch validates the commit
    pushed, whose receipt serves a push of that same commit to the default
    branch.
    """
    event_name = env.get("GITHUB_EVENT_NAME")
    if event_name not in RECORD_EVENTS:
        raise ValueError("receipts record pull request, workflow_dispatch or staged push validation only")
    repository = env["GITHUB_REPOSITORY"]
    source = commit()
    if event_name == "pull_request":
        pull = event(env)["pull_request"]
        if pull["head"]["repo"]["full_name"] != repository or pull["base"]["repo"]["full_name"] != repository:
            raise ValueError("only a pull request from this repository records a receipt")
        if source["sha"] != env["GITHUB_SHA"] or len(source["parents"]) != 2 or source["parents"][1] != pull["head"]["sha"]:
            raise ValueError("the checkout is not this pull request's merge commit")
    elif event_name == "push":
        default = event(env)["repository"]["default_branch"]
        ref = env.get("GITHUB_REF", "")
        if not ref.startswith("refs/heads/") or ref == "refs/heads/" + default:
            raise ValueError("a push records a receipt only on a branch other than the default branch")
        if source["sha"] != env["GITHUB_SHA"]:
            raise ValueError("the checkout is not the commit the run was pushed")
    elif not env.get("GITHUB_REF", "").startswith("refs/heads/") or source["sha"] != env["GITHUB_SHA"]:
        raise ValueError("the checkout is not the head of the branch the run was dispatched on")
    results = json.loads(artifact.input_value("results") or "{}")
    if not isinstance(results, dict) or not results:
        raise ValueError("results must be the needs context of the validation jobs as JSON")
    outcome = {name: job.get("result") if isinstance(job, dict) else None for name, job in results.items()}
    failed = sorted(name for name, result in outcome.items() if result not in ("success", "skipped"))
    if failed:
        raise ValueError("validation did not pass: " + ", ".join(failed))
    # Which jobs passed and what each checked are not stored: any job of the
    # run can write this artifact, so verify reads them from GitHub and the
    # push's own scope instead.
    return {"version": RECEIPT_VERSION, "repository": repository, "workflow": workflow_path(env), "event": event_name,
            "run_id": int(env["GITHUB_RUN_ID"]), "run_attempt": int(env["GITHUB_RUN_ATTEMPT"]),
            "source": source, "variables": variables_digest()}


# The verify inputs the scope action measures, by the scope output that carries each.
SCOPE_OUTPUTS = {"required": "jobs", "base": "base", "selections": "selections", "parent-selections": "parent-selections",
                 "tested": "tested", "tested-selections": "tested-selections",
                 "tested-parent-selections": "tested-parent-selections"}
# Those that are one measurement: the commit it was taken from and what each
# job checks against it. A caller's own value for one, compared with the
# scope's for another, would reuse a job on evidence neither measured.
MEASURED = tuple(name for name in SCOPE_OUTPUTS if name != "required")


def scope_outputs():
    """The scope action's outputs, from the file its outputs-file output names (the scope input), or {} without it.

    The file supplies the whole measurement, so no MEASURED input may be set beside it.
    """
    name = artifact.input_value("scope").strip()
    if not name:
        return {}
    path = Path(name)
    try:
        if path.stat().st_size > MAX_SCOPE_DOCUMENT:
            raise ValueError("oversized")
        outputs = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ValueError(f"scope must be the outputs-file output of this job's scope step ({error})") from error
    if (not isinstance(outputs, dict) or not all(isinstance(value, str) for value in outputs.values())
            or not outputs.get("jobs", "").strip()):
        raise ValueError("scope must be the outputs-file output of this job's scope step: the file is not its outputs")
    beside = [name for name in MEASURED if artifact.input_value(name).strip()]
    if beside:
        raise ValueError(f"scope supplies {', '.join(MEASURED)}, so {', '.join(beside)} cannot be set beside it: "
                         "a workflow that derives any of them passes them all and leaves scope unset")
    return outputs


def scope_input(name):
    """A verify input the scope action measures: the scope input's value for it, or the input of that name.

    required alone may be set beside scope, and then takes the place of its jobs.
    """
    raw = artifact.input_value(name).strip()
    if raw:
        return raw
    return scope_outputs().get(SCOPE_OUTPUTS[name], "").strip()


def required_jobs():
    """The jobs a push requires, or None for every job the receipt names.

    A JSON array (a scope action's output) or one job name per line. An empty
    array is a push whose scope selected nothing.
    """
    raw = scope_input("required")
    if not raw:
        return None
    names = json.loads(raw) if raw.startswith("[") else [line.strip() for line in raw.splitlines() if line.strip()]
    if not isinstance(names, list) or not all(isinstance(name, str) and JOB_ID.fullmatch(name) for name in names):
        raise ValueError("required must name job IDs, as a JSON array or one per line")
    return sorted(set(names))


def job_selections(name):
    """What each job checks, from a selections input (the scope's output of that name), or None.

    A JSON object of job ID to "all" or a list of items (import paths, or
    whatever unit a job narrows its work to).
    """
    raw = scope_input(name)
    if not raw:
        return None
    selections = json.loads(raw)
    if not isinstance(selections, dict) or not all(
            JOB_ID.fullmatch(job) and (value == "all" or isinstance(value, list) and all(isinstance(item, str) for item in value))
            for job, value in selections.items()):
        raise ValueError(f'{name} must map job IDs to "all" or a list of strings: the scope action\'s {name} output')
    return {job: value if value == "all" else sorted(set(value)) for job, value in selections.items()}


def max_age_hours():
    raw = artifact.input_value("max-age-hours") or str(RECEIPT_RETENTION_DAYS * 24)
    try:
        hours = float(raw)
    except ValueError:
        hours = 0
    if not 0 < hours <= RECEIPT_RETENTION_DAYS * 24:
        raise ValueError(f"max-age-hours must be a number of hours above 0 and at most {RECEIPT_RETENTION_DAYS * 24}, "
                         "the receipts' retention")
    return hours


def covers(recorded, needed):
    """Whether a pull request's selection for a job checked all a push's selection needs.

    No selection is no evidence: the pull request's scope did not select the
    job, which may then have run in a reduced mode (lint only, say), so it
    covers only an empty selection.
    """
    if recorded == "all":
        return True
    if needed == "all":
        return False
    if recorded is None:
        return not needed
    return set(needed) <= set(recorded)


def untouched(differs, needed):
    """Whether what a push needs of a job reads nothing that differs between the tree its pull request run checked and the push's.

    differs is the job's tested-selections entry: None when the job reads
    nothing that differs, otherwise the packages that do, or "all". A package
    list leaves the job's other packages as the run checked them, so the job
    holds when the push needs none of those packages; an empty list names no
    package, so it says nothing about which ones differ.
    """
    if differs is None:
        return True
    if differs == "all" or needed == "all" or not differs:
        return False
    return not set(differs) & set(needed)


def record(env, store=None):
    receipt = build_receipt(env)
    name = receipt_name()
    directory = Path(tempfile.mkdtemp(prefix="acceptance-", dir=env.get("RUNNER_TEMP")))
    path = directory / RECEIPT_FILE
    path.write_text(json.dumps(receipt, sort_keys=True) + "\n", encoding="utf-8")
    if store is None:
        artifact.configure()
        store = artifact.Store()
    artifact.upload(store, name, str(path), RECEIPT_RETENTION_DAYS, missing="error")
    print(f"recorded {name}: run {receipt['run_id']} attempt {receipt['run_attempt']} checked {receipt['source']['sha']} "
          f"(tree {receipt['source']['tree']})")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class GitHub:
    """Read-only REST calls with the job token, under one lookup deadline."""

    def __init__(self, env):
        self.base = env.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")
        self.repository = env["GITHUB_REPOSITORY"]
        self.token = env["GITHUB_TOKEN"]
        self.opener = urllib.request.build_opener(NoRedirect)
        self.deadline = time.monotonic() + LOOKUP_DEADLINE

    def get(self, path, **query):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("acceptance lookup deadline")
        url = f"{self.base}/repos/{self.repository}/{path}"
        if query:
            url += "?" + urllib.parse.urlencode(query)
        headers = {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
                   "Authorization": "Bearer " + self.token}
        try:
            with self.opener.open(urllib.request.Request(url, headers=headers), timeout=min(API_TIMEOUT, remaining)) as response:
                data = response.read(MAX_API_DOCUMENT + 1)
        except urllib.error.HTTPError as error:
            # The error holds the response body open.
            error.close()
            raise
        if len(data) > MAX_API_DOCUMENT:
            raise ValueError("oversized API response")
        return json.loads(data)


def fetch_receipt(run, name, store=None):
    """The named receipt the run's final attempt stored, or None when it stored none."""
    if store is None:
        artifact.configure()
        store = artifact.Store()
    item = store.manifest(name, str(run["id"]), str(run["run_attempt"]))
    if item is None:
        return None
    with tempfile.TemporaryDirectory(prefix="acceptance-") as directory:
        archive = Path(directory) / "receipt.zip"
        artifact.fetch(store, item, archive, MAX_RECEIPT)
        with zipfile.ZipFile(io.BytesIO(archive.read_bytes())) as bundle:
            if bundle.namelist() != [RECEIPT_FILE] or bundle.getinfo(RECEIPT_FILE).file_size > MAX_RECEIPT:
                raise ValueError("unexpected receipt archive")
            return json.loads(bundle.read(RECEIPT_FILE))


def timestamp(value):
    return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


class Verdict(typing.NamedTuple):
    reused: bool
    reason: str
    # Whether the scope's base has a green trunk run of the workflow; None
    # when verify stopped before asking or was given no base.
    green_base: typing.Optional[bool] = None
    # The required jobs the push still runs; None is all of them.
    remaining: typing.Optional[list] = None


class NoReuse(Exception):
    """The evidence does not serve this push; the message says why."""


def green_run(api, workflow, sha, branch, repository, run_id, jobs=None):
    """The newest green trunk run of the workflow on the branch at sha, other than this run, or None.

    Green is a run whose conclusion is success; with jobs (history-jobs), a
    completed run whose latest attempt passed each of those job IDs
    (job_results), whatever its other jobs did.
    """
    runs = api.get(f"actions/workflows/{urllib.parse.quote(Path(workflow).name)}/runs",
                   head_sha=sha, branch=branch, status="success" if jobs is None else "completed",
                   per_page=100)["workflow_runs"]
    trunk = [run for run in runs if run.get("head_sha") == sha
             and run.get("head_branch") == branch and run.get("event") in TRUNK_EVENTS
             and (run.get("repository") or {}).get("full_name") == repository and str(run.get("id")) != run_id]
    if jobs is None:
        return next((run for run in trunk if run.get("conclusion") == "success"), None)
    patterns = workflow_outline.job_name_patterns(workflow_outline.read_file(workflow))
    for run in trunk:
        if run.get("status") != "completed":
            continue
        passed, _ = job_results(run_jobs(api, run), patterns)
        if all(passed.get(job) for job in jobs):
            return run
    return None


def scope_base():
    """The commit the push's required jobs were measured from (the scope's base), or None."""
    raw = scope_input("base")
    if raw and not SHA.fullmatch(raw):
        raise ValueError("base must be a full commit SHA: the scope action's base output")
    return raw or None


def tested_merge():
    """The merge a pull request run checked when the base had moved, as the scope rebuilt it, or None.

    The scope's tested output: the run, the trunk commit it merged the head
    into, and that merge's tree.
    """
    raw = scope_input("tested")
    if not raw:
        return None
    tested = json.loads(raw)
    valid = (isinstance(tested, dict) and set(tested) == {"run", "base", "tree"}
             and isinstance(tested["run"], int) and not isinstance(tested["run"], bool)
             and all(isinstance(tested[key], str) and SHA.fullmatch(tested[key]) for key in ("base", "tree")))
    if not valid:
        raise ValueError('tested must be {"run": id, "base": sha, "tree": sha}: the scope action\'s tested output')
    return tested


def check_receipt(receipt, run, repository, workflow):
    """Raise NoReuse when the receipt is not this run's, for this workflow and these variables."""
    expected = {"version": RECEIPT_VERSION, "repository": repository, "workflow": workflow, "event": run["event"],
                "run_id": run["id"], "run_attempt": run["run_attempt"], "variables": variables_digest()}
    differs = sorted(key for key, value in expected.items() if receipt.get(key) != value)
    if differs:
        raise NoReuse("the receipt does not match this push (" + ", ".join(differs) + ")")


def validated_commit(api, receipt, run, pushed, before, head, tree, tested=None):
    """Check, against GitHub's copy, that the commit the receipt names is the merge the run checked; True when its base moved.

    The receipt is only a pointer: the commit's parents and tree come from
    the API. A pull request run checks GitHub's merge of the head into the
    base, created before the run, so the commit must merge head into this
    push's parent and predate the run; a dispatched run checks the branch
    head itself; a staged push run checks the pushed commit itself. Each way
    its tree must be the push's. The one exception is a pull request run that
    merged the head into an older trunk commit, another merge having landed
    first: with tested, the scope's rebuild of that merge for this very run,
    the commit must merge the head into tested's base with tested's tree.
    """
    sha = (receipt.get("source") or {}).get("sha")
    if not isinstance(sha, str) or not SHA.fullmatch(sha):
        raise NoReuse("the receipt names no commit")
    if run["event"] == "workflow_dispatch" and sha != head:
        raise NoReuse(f"the dispatched run checked {sha}, not the merge's head {head}")
    if run["event"] == "push" and sha != pushed:
        raise NoReuse(f"the staged run checked {sha}, not the pushed commit {pushed}")
    data = api.get(f"git/commits/{sha}")
    if data.get("sha") != sha:
        raise NoReuse(f"GitHub has no commit {sha}")
    parents = [parent.get("sha") for parent in data.get("parents") or []]
    moved = False
    if run["event"] == "pull_request":
        if parents != [before, head]:
            into = parents[0] if len(parents) == 2 and parents[1] == head else "another commit"
            rebuilt = tested is not None and tested["run"] == run["id"] and parents == [tested["base"], head]
            if not rebuilt:
                raise NoReuse(f"the pull request run checked the merge of {head} into {into}, not into this push's parent "
                              f"{before}" + ("" if tested is None else f", and the scope rebuilt the merge into {tested['base']}"
                                             f" for run {tested['run']}"))
            moved = True
        if timestamp(data["committer"]["date"]) > timestamp(run["created_at"]):
            raise NoReuse(f"the receipt names merge commit {sha}, created after its run started")
    checked_tree = (data.get("tree") or {}).get("sha")
    if moved and checked_tree != tested["tree"]:
        raise NoReuse(f"the validated commit {sha} is not the merge of {head} into {tested['base']} the scope rebuilt "
                      f"(tree {tested['tree']})")
    if not moved and checked_tree != tree:
        raise NoReuse(f"the validated commit {sha} has another tree than this push")
    return moved


def run_jobs(api, run):
    """The run's jobs, each in its latest attempt."""
    jobs = []
    for page in range(1, MAX_JOB_PAGES + 1):
        data = api.get(f"actions/runs/{run['id']}/jobs", filter="latest", per_page=100, page=page)
        batch = data.get("jobs") or []
        jobs += batch
        if len(batch) < 100 or len(jobs) >= int(data.get("total_count") or 0):
            return jobs
    raise ValueError(f"run {run['id']} has more than {MAX_JOB_PAGES * 100} jobs")


def job_results(jobs, patterns):
    """{job ID: passed} for every job ID the run's jobs show, and the IDs whose jobs cannot be told apart.

    Each of the run's jobs is matched to the workflow job whose name shows
    it. A job ID passed when every job shown for it succeeded or was skipped
    and at least one succeeded: a job the run skipped, or that called a
    workflow whose jobs it all skipped, did not pass. A shown name that two
    job IDs could both show is evidence for neither.
    """
    shown, ambiguous = {}, set()
    for job in jobs:
        owners = [job_id for job_id, pattern in patterns.items() if pattern.matches(job.get("name", ""))]
        if len(owners) > 1:
            ambiguous.update(owners)
        elif owners:
            shown.setdefault(owners[0], []).append(job.get("conclusion"))
    results = {job_id: all(c in ("success", "skipped") for c in conclusions) and "success" in conclusions
               for job_id, conclusions in shown.items() if job_id not in ambiguous}
    return results, ambiguous


def verify(env, api=None, receipts=fetch_receipt, now=time.time):
    """A Verdict. Anything short of GitHub's evidence that the pull request checked this merge runs the push's checks."""
    # An invalid input is a workflow error, not missing evidence: it fails the step.
    scope_outputs()
    required = required_jobs()
    base = scope_base()
    selections = job_selections("selections")
    parent_selections = job_selections("parent-selections")
    tested = tested_merge()
    tested_selections = job_selections("tested-selections")
    tested_parent_selections = job_selections("tested-parent-selections")
    if tested is not None and (tested_selections is None or tested_parent_selections is None):
        raise ValueError("tested needs tested-selections and tested-parent-selections: the scope action's outputs of those names")
    max_age = max_age_hours() * 3600
    history = history_workflow()
    history_job_ids = history_jobs()
    if history_job_ids is not None:
        check_defined(history or workflow_path(env), history_job_ids)
    if env.get("GITHUB_EVENT_NAME") != "push":
        return Verdict(False, "only a push reuses pull request validation")
    green_base = None
    try:
        payload = event(env)
        branch = payload["repository"]["default_branch"]
        if env.get("GITHUB_REF") != "refs/heads/" + branch:
            return Verdict(False, "only a push to the default branch reuses pull request validation")
        if env.get("GITHUB_RUN_ATTEMPT") != "1":
            return Verdict(False, "a rerun executes every check")
        source = commit()
        if (source["sha"] != env["GITHUB_SHA"] or len(source["parents"]) != 2
                or source["parents"][0] != payload.get("before")):
            return Verdict(False, "the push is not a single merge commit on the previous head")
        before, head = source["parents"]
        repository = env["GITHUB_REPOSITORY"]
        workflow = workflow_path(env)
        # A workflow that runs only on pull requests has no trunk runs: its
        # green history is another workflow's, such as one that calls it on
        # every push.
        history = history or workflow
        # Job names are read from the workflow whose runs are the evidence,
        # and with history-jobs from the history workflow's too.
        for path in dict.fromkeys([workflow] if history_job_ids is None else [history, workflow]):
            outline = workflow_outline.parse(workflow_outline.read_file(path))
            if not workflow_outline.read_whole(outline):
                return Verdict(False, f"{Path(path).name} is not read whole (see Job names in docs/acceptance.md), so no run of "
                               "it is evidence for its jobs: nothing is reused")
        api = api or GitHub(env)
        # The push needs only the required jobs because every other job's
        # inputs are unchanged since the commit they were measured from, so
        # that commit must be green: a required list measured from a red
        # commit could leave out the job that is failing, and reusing the
        # rest would make this push the next green base with that failure
        # unchecked. The scope's base is that commit when selections can be
        # compared; without them it is the merge's parent, as in v1.8.0.
        checked = None
        if required is not None:
            checked = base if selections is not None else before
        if checked:
            green = green_run(api, history, checked, branch, repository, env.get("GITHUB_RUN_ID", ""), history_job_ids)
            green_base = green is not None
            if not green_base:
                what = f"the scope's base {checked}" if selections is not None \
                    else f"the merge's parent {checked} (no selections given)"
                passing = f" that passed {', '.join(history_job_ids)}" if history_job_ids else ""
                return Verdict(False, f"{what} has no green run of {Path(history).name}{passing}: "
                               "the push runs its scoped checks", False)
        runs_path = f"actions/workflows/{urllib.parse.quote(Path(workflow).name)}/runs"

        def ours(run):
            return ((run.get("repository") or {}).get("full_name") == repository
                    and (run.get("head_repository") or {}).get("full_name") == repository)

        # A push of this very commit to another branch, a merge staged there
        # to be validated before it lands, is the strongest evidence: the
        # same commit, not one with the same parents and tree.
        staged_runs = api.get(runs_path, head_sha=source["sha"], event="push", per_page=100)["workflow_runs"]
        runs = [run for run in staged_runs if run.get("head_sha") == source["sha"] and run.get("event") == "push"
                and run.get("head_branch") not in (None, branch) and str(run.get("id")) != env.get("GITHUB_RUN_ID", "")
                and ours(run)]
        if not runs:
            pull_runs = api.get(runs_path, head_sha=head, per_page=100)["workflow_runs"]
            runs = [run for run in pull_runs if run.get("head_sha") == head and run.get("event") in VALIDATION_EVENTS
                    and ours(run)]
        if not runs:
            return Verdict(False, f"no push of {source['sha']} to another branch, and no pull request or dispatched run "
                           f"of {head}, validated it", green_base)
        run = max(runs, key=lambda item: (item["updated_at"], item["id"]))
        where = str(run.get("html_url") or f"run {run['id']}")
        if run.get("status") != "completed" or run.get("conclusion") != "success":
            return Verdict(False, f"the latest validation run did not pass: {where}", green_base)
        if not 0 <= now() - timestamp(run["updated_at"]) <= max_age:
            return Verdict(False, f"the latest validation run is older than max-age-hours: {where}", green_base)
        receipt = receipts(run, receipt_name())
        if receipt is None:
            return Verdict(False, f"the validation run has no receipt, or one that has expired: {where}", green_base)
        check_receipt(receipt, run, repository, workflow)
        moved = validated_commit(api, receipt, run, source["sha"], before, head, source["tree"],
                                 tested if required is not None and selections is not None else None)
        text = workflow_outline.read_file(workflow)
        dispatched = run["event"] == "workflow_dispatch"
        staged = run["event"] == "push"
        # A dispatch's scope runs every job in full, unless the dispatch's
        # inputs narrow its jobs (an if: on an input, a reduced matrix),
        # which nothing outside the run can see.
        if dispatched and workflow_values.dispatch_takes_inputs(text):
            return Verdict(False, f"{Path(workflow).name}'s workflow_dispatch takes inputs, which may narrow a dispatched "
                           f"run's jobs: {where} is not reused", green_base)
        passed, ambiguous = job_results(run_jobs(api, run), workflow_outline.job_name_patterns(text))
        where += f" on green base {checked}" if checked else ""
        if moved:
            where += f", which checked the merge into {tested['base']}"
        if required is None:
            # Unscoped, every job the run shows must have run and passed.
            failed = sorted(job for job, ok in passed.items() if not ok) + sorted(ambiguous)
            if failed or not passed:
                return Verdict(False, f"the validation run did not pass {', '.join(failed) or 'any job'}: {where}: "
                               "every check runs", green_base)
            return Verdict(True, f"tree {source['tree']} passed in {where}", green_base)

        def covered(job):
            # A staged push run's scope measured from the newest green run on
            # its own branch, or ran in full without one (scope's decideBase),
            # so by the induction a trunk push's scope rests on, a job it
            # passed leaves nothing of the commit unchecked for that job.
            if dispatched or staged:
                return True
            needed = selections.get(job, "all") if selections is not None else "all"
            if moved:
                # The run checked another tree. Its result holds here only
                # where what the push needs of the job reads nothing that
                # differs between the two, and only where the run checked as
                # much, measured from the commit it merged into: over inputs
                # that did not change, that is what the run measured.
                return untouched(tested_selections.get(job), needed) and covers(tested_parent_selections.get(job), needed)
            if parent_selections is not None:
                return covers(parent_selections.get(job), needed)
            # Measured from the merge's parent, the push's scope is the pull
            # request's: the same base, tree and configuration.
            return checked == before

        remaining = [job for job in required if not passed.get(job) or not covered(job)]
        if remaining:
            reusable = [job for job in required if job not in remaining]
            unclear = f" ({', '.join(sorted(ambiguous & set(remaining)))}: job names the run cannot tell apart)" \
                if ambiguous & set(remaining) else ""
            return Verdict(False, f"tree {source['tree']} passed {', '.join(reusable) or 'none of the required jobs'} in "
                           f"{where}; the push runs {', '.join(remaining)}{unclear}", green_base, remaining)
        return Verdict(True, f"tree {source['tree']} passed in {where}", green_base, [])
    except NoReuse as error:
        return Verdict(False, f"{error}: every check runs", green_base)
    except (KeyError, TypeError, ValueError, AttributeError, OSError, subprocess.SubprocessError,
            zipfile.BadZipFile, urllib.error.URLError, http.client.HTTPException) as error:
        return Verdict(False, f"acceptance evidence unavailable ({type(error).__name__}: {error}): every check runs", green_base)


def main():
    mode = artifact.input_value("mode")
    if mode == "record":
        record(os.environ)
        return
    if mode != "verify":
        raise ValueError("mode must be record or verify")
    verdict = verify(os.environ)
    print(verdict.reason)
    artifact.output("reused", str(verdict.reused).lower())
    artifact.output("reason", verdict.reason.replace("\n", " "))
    artifact.output("green_base", "" if verdict.green_base is None else str(verdict.green_base).lower())
    required = required_jobs()
    remaining = verdict.remaining if verdict.remaining is not None else required
    artifact.output("remaining", "" if remaining is None else json.dumps(remaining))
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a", encoding="utf-8") as stream:
            stream.write(f"Acceptance: {'reused' if verdict.reused else 'not reused'}, {verdict.reason}\n")


def cli():
    """Run main, ending the step with one line for a failure it expects."""
    try:
        main()
    except urllib.error.HTTPError as error:
        print(f"acceptance failed: HTTP {error.code} ({error.reason})", file=sys.stderr)
        sys.exit(1)
    except (ValueError, KeyError, OSError, subprocess.SubprocessError, zipfile.BadZipFile,
            http.client.HTTPException) as error:
        print(f"acceptance failed: {error}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    cli()
