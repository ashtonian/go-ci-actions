# Local tools

The tools behind the actions also run outside a workflow: from a Makefile, a
git hook or a repository's own tests. `install.cjs` places this repository at
one commit, with its tools' dependencies, and prints where. Pin the commit the
repository's workflows pin, so a local run and CI run the same code.

```bash
commit=<the full commit SHA a workflow pins>
tools=$(curl -fsSL "https://raw.githubusercontent.com/ashtonian/go-ci-actions/$commit/install.cjs" | node - "$commit")
python3 "$tools/lib/pins.py" .
```

The installer needs `git`, and Node.js 24 or later with `npm`; the tools
under `lib/` need Python 3.

## Installing a commit

`node install.cjs <commit>`, or the `curl` form above, takes a full
40-character commit SHA and prints the install's directory on standard
output; everything else goes to standard error.

- **Where.** `<home>/<commit>`: one directory per commit, so repositories
  that pin different commits never move each other's tools.
- **Once.** A commit already there is not fetched again. Otherwise the
  commit is fetched alone (depth 1), checked to be the one asked for, and
  `npm ci --ignore-scripts` runs in each directory that has a
  `package-lock.json` (`expressions/`, `release-please/`). The directory
  takes its commit's name only when all of that has passed, so a caller finds
  a whole install or none. Each git and npm step has ten minutes.
- **Together.** Two installs of one commit may run at once; the first to
  finish takes the name and the other's copy is dropped.
- **Pruned.** Each call records the install's use and removes the others
  beyond the `GO_CI_ACTIONS_KEEP` most recently used. An install used within
  the last day stays whatever the count, since a tool may still be running
  from it, and an unfinished directory a day old is removed. So the home
  holds at most that many installs plus those used in the last day.
- **From a hook.** git's variables that name the caller's repository
  (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the rest) are cleared for
  the installer's own git commands.

| Variable | Default | Meaning |
|---|---|---|
| `GO_CI_ACTIONS_HOME` | `$XDG_CACHE_HOME/go-ci-actions`, or `~/.cache/go-ci-actions` | The directory that holds the installs |
| `GO_CI_ACTIONS_REPOSITORY` | `https://github.com/ashtonian/go-ci-actions` | Where commits are fetched from: a URL or a path |
| `GO_CI_ACTIONS_KEEP` | `5` | How many installs stay, a positive whole number |

It fails, with `go-ci-actions: <reason>` and exit status 1, before writing
anything when the argument is no full commit SHA or a variable is malformed,
and leaves nothing under the commit's name when the fetch or an `npm ci`
fails. With the `curl` form, a URL that does not answer gives `node` an empty
script: `curl` prints why and nothing is printed for the directory, so test
that the result is not empty before using it, as the [release
Makefile](release-please/interfaces.md#local-commands) does.

## Pin report

`lib/pins.py` prints each go-ci-actions pin in the checkouts it is given and
how many releases behind it is. It reads no checkout it was not given.

```bash
python3 "$tools/lib/pins.py" ../service ../library
```

```text
newest release: v1.23.0
../service
  0123456789ab: no release is tagged at it, 1 reference (Makefile:1)
  v1.20.0: 3 behind, 1 reference (.github/workflows/ci.yml:11)
  413a51a4bf2e v1.22.0: 1 behind, 1 reference (.github/workflows/ci.yml:10); .github/workflows/ci.yml:10 calls it v1.21.0
  d05ff8335776 v1.23.0: current, 1 reference (.github/workflows/ci.yml:8)
../library
  no pin
```

A pin is a full commit SHA, or a `@vX.Y.Z` tag, on a tracked line that holds
`go-ci-actions` or `go_ci_actions` in either case, whoever owns the
repository it names: an action reference, an installer call, a variable such
as `GO_CI_ACTIONS_SHA`. A pin is listed with the first three places it is
written and a count of the rest. Releases are the `vX.Y.Z` tags of
`GO_CI_ACTIONS_REPOSITORY`, read with `git ls-remote`. A commit pinned beside
a comment that names another release than the one tagged there is called out,
as the `v1.22.0` line above shows. The exit status is 0 when every checkout
was read, whatever it pins, 1 when one was not (`not read: <reason>`) or the
release list could not be read (`pins: <reason>` on standard error), and 2
for a call without a checkout.

## Expressions

Two modules read a `${{ }}` expression, for two different questions:

- **What it is written as:** `lib/expression_syntax.py` parses an expression
  into a syntax tree with Python's standard library alone, by the grammar of
  GitHub's own parser. It evaluates nothing and knows no context or function
  name. The [runner label check](runner-labels.md) reads labels through it.
- **What it evaluates to:** `lib/expressions.py` asks GitHub's evaluator
  (`@actions/expressions`, pinned in `expressions/package-lock.json`), which
  it runs as one `node` process. Use it in a test that holds a workflow to
  what its `if:` conditions decide. It needs `node` on `PATH` and the
  dependencies `install.cjs` installs.

A test that a job runs only when the scope selected it:

```python
import sys

sys.path.insert(0, tools + "/lib")
import expressions
import workflow_jobs
import workflow_outline

workflow = workflow_jobs.Workflow(workflow_outline.read_file(".github/workflows/ci.yml"))
needs = {"scope": {"result": "success", "outputs": {"jobs": '["smoke"]'}}}
with expressions.Evaluator() as evaluator:
    assert evaluator.job_runs(workflow.gate("smoke"), {"needs": needs}, {"scope": "success"})
    needs["scope"]["outputs"]["jobs"] = "[]"
    assert not evaluator.job_runs(workflow.gate("smoke"), {"needs": needs}, {"scope": "success"})
```

`job_runs` decides as Actions does: an `if:` that calls no status function
has `success()` put in front of it. Its third argument gives the result of
every job the job needs, directly or through the jobs it needs, from which
`success()` and `failure()` answer; `cancelled()` answers from the
`cancelled` argument, whether the run was cancelled, which is false unless
given. An expression Actions would refuse raises `ExpressionError`; an
evaluator that did not start, left before it answered or was closed raises
`EvaluatorError`. Each module's docstrings are its reference.

## Workflow files

The modules that read workflow files are importable from the install's
`lib/`. The first two are the ones the checks read workflows with, and the
third is built on them:

- **`workflow_outline.py`** reads a file's lines into an outline of keys, and
  says whether the file is read whole. Read a file with its `read_file`,
  which keeps line ends as written.
- **`workflow_values.py`** reads the values under a key, in whichever YAML
  style they are written.
- **`workflow_jobs.py`** gives a workflow's jobs as a test asks for them: the
  IDs in file order, a job's `if`, its `needs`, every job upstream of it, its
  text, and every `if` of a workflow or a composite action.

They read the YAML that workflows are written in, not all of YAML. What they
do not read is reported as not read, or raised as `WorkflowError`, and never
guessed; [Job names](acceptance.md#job-names) lists the rules.
