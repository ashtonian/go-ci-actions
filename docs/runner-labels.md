# Runner labels

`ashtonian/go-ci-actions/runner-labels@FULL_COMMIT_SHA` fails a workflow that
names a self-hosted runner label no runner of the repository carries. GitHub
never assigns such a job: it waits until it is cancelled, and its run holds
its concurrency group the whole time, so one stale label can stop a branch's
CI for a day. Runner metrics cannot show it, because no runner ever takes the
job. A static allowlist in each repository drifts as runner sets come and go;
this asks the site's runner label service, which serves the labels of the
runner sets that exist now for one repository: its own and its
organization's.

## What it reads

It reads every workflow in `workflows` (`.github/workflows`), and fails when
that directory is missing or holds no `*.yml` or `*.yaml` file, so a wrong
path cannot pass as a check:

- `runs-on` as a label, a list of labels, or `labels:` beside a `group:` (a
  runner group alone names no label to check);
- in an expression, each string literal and matrix property the expression
  may evaluate to. The expression is parsed as GitHub parses it: `a || b`
  gives either, `a && b` gives `b`, `case(c, x, d, y, z)` gives `x`, `y` or
  `z`, and a comparison, a negation or any other function gives a value of
  its own, so its operands and arguments name nothing.
  `matrix.arm && 'arc-arm64' || vars.RUNNER || 'arc-amd64'` names `arc-arm64`
  and `arc-amd64`; `matrix.os == 'linux' && 'arc-x' || matrix.runner` names
  `arc-x` and the matrix's runners. `fromJSON` gives what its argument does,
  read as the JSON it holds (`fromJSON('["arc-a","macos-latest"]')`,
  `fromJSON(vars.RUNNER || '"arc-a"')`, `fromJSON(matrix.runner)`). Outside
  `fromJSON` a string is one label, as GitHub takes it:
  `vars.RUNNER || '["arc-a"]'` names the label `["arc-a"]`;
- through `matrix.KEY` or `matrix['KEY']`, the matrix's values for `KEY` and
  its `include` entries', each a label, a list or a `labels:` mapping;
  through `matrix.KEY.PROPERTY` that property of each, and through
  `matrix.KEY[0]` that item of each list. A property matches its key
  whatever the case, as GitHub's expressions do. A matrix, an axis or an
  `include` made by an expression is read by the JSON list or object
  `fromJSON` is given in its text
  (`runner: ${{ fromJSON('["arc-a","arc-b"]') }}`);
- the inputs named `runner` or `*-runner` of a reusable workflow call, and the
  defaults of such inputs in `workflow_call`. An input is a string, so a list
  of labels is passed as JSON (`runner: '["self-hosted","arc-a"]'`) and read
  as that, also where the string is a literal of an expression or a matrix
  value; `runs-on` itself is not.

Each is read in whichever YAML style it is written: block or flow, on its
key's line, below it or over several lines, quoted, or as a block scalar
(`>-`). A value behind an anchor (`runs-on: &pool arc-x`) is read without it,
and an alias (`runs-on: *pool`) as what the nearest anchor of that name above
it holds.

## What passes, and what names no label

A label passes when the list holds it, when it is a GitHub-hosted image
(`ubuntu-*`, `windows-*`, `macos-*`), or when it matches an `allow` pattern.
Anything else is an error annotated at its line. These name no label in the
workflow's text, and nothing is checked for them:

- an empty string (`default: ''`);
- a context other than the matrix (`${{ inputs.runner }}`,
  `${{ vars.RUNNER }}`). An input is checked where a workflow in `workflows`
  passes it or declares its default; a variable is in no workflow file;
- a label built around an expression (`arc-${{ matrix.size }}`) or by a
  function (`format('arc-{0}', matrix.size)`);
- what an index or a property takes from a `fromJSON` result
  (`fromJSON(vars.RUNNERS)[0]`), and a matrix property whose key is itself an
  expression (`matrix[inputs.key]`) or every property (`matrix.*`);
- a matrix made when the workflow runs: a `strategy` or an `include` entry
  that is an expression, and a matrix, an axis or an `include` whose
  expression gives `fromJSON` no literal
  (`matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}`).

An expression is read by its syntax alone, and nothing is evaluated:
`'arc-a' || 'arc-b'` names both labels, a value that `exclude` removes still
counts, and a context or function GitHub does not know (`matrx.runner`)
names nothing.

## What is not read

A place the check does not read gets a warning annotated at its line, naming
the job or input, or `jobs` or the workflow where none of it is read, and the
labels named there are not checked; the step still fails on any label it does
read. Not read are:

- a value behind a tag (`!!str arc-x`);
- a mapping that holds a merge key (`<<: *defaults`), a key written twice, or
  an anchor or a tag alone on a line;
- an alias with no anchor of its name above it, or whose nearest one may be in
  text that is itself not read;
- an anchor or alias name with a character other than a letter, a digit, `-`
  or `_`, where YAML versions end the name differently;
- a flow collection holding an expression without quotes
  (`[self-hosted, ${{ matrix.arch }}]`): quote it;
- a plain or quoted scalar with a blank line inside it, a plain scalar with
  text after a comment, a block scalar that keeps its last line break (`|`,
  `>`, `|+`) and ends the file without one, which parsers read differently,
  and a double-quoted escape that JSON lacks (`"\x41"`);
- a value with an expression GitHub reads as none, alone or inside a label:
  one that is no expression (`matrix.os = 'linux'`), is empty (`${{ }}`) or
  does not end. GitHub refuses the workflow for it;
- a matrix property an expression reads that two keys spell, differing by
  case alone; what `fromJSON` is given, a literal or a matrix value, when it
  is no JSON; and a `runner` input that starts as JSON (`[`, `{`, `"`) and is
  none;
- the jobs of a file that is not read whole, by the rules under Job names in
  [Push acceptance](acceptance.md#job-names), and all of the file unless the doubt
  is among the jobs' keys alone. A file or a `jobs` written as a flow mapping
  is read here.

## Where the label list comes from

The list comes from `labels-file` when given, else from the runner label
service: `endpoint`, else the runner's `CI_RUNNER_LABELS_URL`, else
`runnerLabelsURL` in the runner bundle (`$RUNNER_TOOL_CACHE/go-ci-cache/v1/config.json`,
which a job container sees as well). It sends
`GET <endpoint>/v1/labels?repository=<owner>/<name>` and expects `200` with
`{"labels": [...]}`, with a 3-second connect and a 10-second read timeout and
a 1 MiB answer limit, and follows no redirect. Each URL must be HTTP(S)
without credentials or a fragment, as for the other runner services.

## Failure modes

Failure modes, and what each does:

| Case | Result |
|---|---|
| A workflow names a label the list lacks | an error annotation at its line; the step fails |
| A workflow holds YAML or an expression the check does not read where a label may be named | `::warning file=…,line=…::<place> holds YAML or an expression this does not read, so the runner labels named there are not checked`; the step's result is that of the labels it read |
| The service refuses, times out, redirects, answers non-`200`, oversized or malformed | `::warning::runner label check skipped: <why>`, `checked=false`, the step passes |
| No source: no input, variable or bundle entry (a GitHub-hosted runner, a host outside the cluster) | the same warning, naming what is missing |
| The runner's own URL is malformed | the same warning: it is the runner's to fix, not the change's |
| The `endpoint` input is malformed | the step fails |

Skipping rather than failing keeps the service from becoming a hard
dependency of every repository's CI; the site's alerting on queued jobs is
the backstop, and the warning says the check did not run.

```yaml
jobs:
  lint:
    runs-on: <runner>
    steps:
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - uses: ashtonian/go-ci-actions/runner-labels@FULL_COMMIT_SHA
```

## Inputs and outputs

Inputs: `endpoint`, `labels-file` (a list, `{"labels": [...]}`, or
`{scope: [...]}` keyed by owner and `owner/name`, as the site's
`runner-labels.py labels` prints for a dev host), `repository`
(`github.repository`), `workflows` and `allow` (fnmatch patterns, one per
line). Output: `checked`. Permissions: none beyond the checkout's `contents:
read`; it sends no token, and the service needs none. Python 3.9+.
