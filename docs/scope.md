# Change scope

`ashtonian/go-ci-actions/scope@FULL_COMMIT_SHA` decides which of a workflow's
jobs a change needs and, for Go jobs, which packages they check. It runs first,
in a job the others need, and is how a repository follows "CI runs only on what
changed".

## What it measures and selects

- **Base.** A pull request is measured from the base its merge commit merges
  into (the first parent of the checked-out merge; the event's base SHA when
  the checkout is not that merge, which can only widen the diff). A merge
  group is measured from its `base_sha`. A push to a branch is measured from
  the head of the newest successful run of the same workflow file on that
  branch (this repository, not the running run; the newest `lookback` (20)
  are consulted), so a push whose predecessor failed or was cancelled still
  checks that predecessor's changes. Only `push` and `schedule` runs count:
  a push ran the scope measured from an earlier base and a schedule ran
  everything, while a `workflow_dispatch` can narrow its work through inputs
  the scope never sees (a fast-runner dispatch), so a green one is no base.
  acceptance's green-base check counts the same runs. A history workflow
  that runs more than the checks, such as a release pipeline that calls the
  CI workflow and then tags or publishes, names its checking jobs in
  `history-jobs`: a run is then green when, in its latest attempt, every job
  each of those IDs shows (`name`, `name (variant)`, `name / job`) succeeded
  or was skipped and at least one succeeded, whatever its other jobs did or
  however the run concluded. A push run must not
  narrow its jobs by anything but the scope's outputs, or this induction
  breaks. A shallow checkout is enough: the base commit is
  fetched with the job token when it is missing.
- **Full runs.** `workflow_dispatch`, a pull request labelled `full-label`
  (`full-ci`), `full: true`, a tag push and any other event run every job and
  every package. A `schedule` run does too, unless the newest green scheduled
  run on the branch of the workflow the schedule triggers (the caller, when
  this is a reusable workflow) was on this same commit: then the branch has
  not moved since the last green nightly and nothing runs. So does
  anything the scope cannot decide: no green run to compare with, a
  run-history API error, a base that cannot be fetched or diffed. Those log a
  warning and set `reason`.
- **Jobs.** `jobs` maps each job ID to its inputs: path globs, Go package
  patterns, or both. A job runs when one of its paths changed or one of its Go
  packages is affected. A Go job's paths are its own configuration and
  scripts (a linter config, a test script), so when one of them selects it
  the job checks every package; `wide-jobs` lists those jobs. A change to any `shared` path (workflow files, CI
  scripts, the files that pin the toolchain) runs every job. Globs are
  repository-relative: `**` as a whole segment spans directories, `*` and `?`
  stay within a segment, dot files match, everything else is literal. In a
  job's `paths`, `shared` and `go-ignore`, a glob starting with `!` excludes:
  a file matches the list when it matches one of its globs and none of its
  `!` globs, wherever they appear (dorny/paths-filter's `some-with-excludes`),
  for example `["app/**", "!app/web/**", "!**/*.md"]`. A list of only
  `!` globs fails the step.
- **Go packages.** When a job names Go package patterns (`./...`, `./dir/...`,
  `./dir`, `.`, relative to `go-directory`), the scope loads the package graph
  of every module in the workspace with `go list -e -test` (with `go-tags`),
  once per `go-builds` configuration, unioned, and computes the affected
  packages: each package that holds a changed file,
  plus every package whose build or tests depend on one, across modules. A
  file belongs to the package of its directory, or else of the nearest
  ancestor whose `testdata` tree holds it, and to every package whose
  `//go:embed` patterns cover it, its tests' patterns included, wherever
  that package lives: a file two packages embed selects both, and so does a
  file one package embeds from another's directory. A file that is there
  belongs to the packages `go list` reports as embedding it. A removed file is
  matched against the patterns themselves, as `go build` read them before:
  each segment as Go's `path.Match` matches it, a directory's tree without
  names that start with `.` or `_` (kept by `all:`), never a `.git`, `.hg`,
  `.bzr` or `.svn` directory, and never below a directory that holds a
  go.mod. Deleting an embedded file so selects its embedders. A package that
  fails to load is
  always affected; one whose files the tags exclude is not broken. A test
  that reads a file outside its package at run time (`../../docs/*.md`)
  declares it in `go-owners`, which maps a glob to the package directories
  that read it; a change to such a file affects them too. Every package is
  affected when a module's go.mod or go.sum, go.work or go.work.sum changes,
  when a removed Go file leaves no package behind, when `go list` fails, or
  when a changed file outside `go-ignore` belongs to no package and no
  `go-owners` entry: list documentation and other files no Go code reads in
  `go-ignore`, never code inputs. Grep the tests for `ReadFile`, `Open` and
  `Glob` of relative paths before narrowing either list.
- **Binaries.** A job that tests built binaries (a compliance suite, a soak,
  a release snapshot) names them in `go-binaries` (`["./cmd/appd"]`,
  relative to `go-directory`) instead of `go`. It runs when a file the
  binaries' build reads changed: the Go, cgo, C, C++, Objective-C, Fortran,
  assembly, SWIG and `.syso` sources and the embedded files of every package
  in their `go list -deps` closure that lives in the checkout, the
  `default.pgo` beside each main package (the profile `-pgo=auto` builds
  with, added, changed or removed), their modules'
  go.mod and go.sum, and go.work. A source file beside such a package's
  sources counts whether or not the build reads it now, so one that was
  removed, or that a build constraint the change added excludes, still
  selects the job. A removed file counts too when one of the package's embed
  patterns covered it. A change to a test file or testdata does not select it;
  its own harness goes in its `paths`. So does a file a C, cgo or assembly
  source includes that `go list` names in no field: one of another extension
  (`#include "table.inc"`) or outside the package's directory. `go build`
  does not rebuild for a change to such a file either. Every changed file
  counts, `go-ignore`d ones
  too, since a binary can embed a document. A full Go scope (a manifest, an
  unowned file, `go list` failing) or a closure that does not load selects it.
  Its selection is `"all"`: it checks the binaries whole. A job names `go` or
  `go-binaries`, not both.
- **Build configurations.** A repository that builds for several platforms or
  tag sets lists them, and the scope loads one graph per `go-builds` line and
  `go-tags` line, every pair, and unions them. `go-builds` lines are
  `KEY=VALUE` pairs from GOOS, GOARCH, GOARM, GOAMD64, GOARM64, CGO_ENABLED,
  GOEXPERIMENT and `tags=a,b` (added to every tag set), for example
  `GOOS=linux GOARCH=amd64` and `GOOS=darwin GOARCH=arm64`; none is the
  runner's own platform. `go-tags` lines are tag sets (`unit,integration`;
  `-` is the empty set); one line is one set, and none is no tags. List each
  set a constraint can tell apart: a superset does not cover a file behind
  `!integration`. In the union a package that builds only for one platform or
  tag set is owned and its dependents found, and an error only some
  configurations hit (build constraints excluding every file) does not make
  it broken. Each configuration is one `go list` over the workspace, about a
  second on a dozen-module workspace once modules are in the cache.

## Wiring the workflow

The job IDs in `jobs` are the workflow's job IDs, and the jobs gate on the
scope job's output with `contains(needs.scope.outputs.jobs, '"<id>"')` (a
string test, so a skipped scope job selects nothing rather than failing the
expression). A job that runs only on its paths or packages of a larger group,
such as a matrix or a chain, gates on the ID of the job that aggregates it, so
[push acceptance](acceptance.md) can match it against the pull request's
results.

```yaml
jobs:
  scope:
    runs-on: <runner>
    permissions: {contents: read, actions: read, id-token: write}
    env:
      CI_ARTIFACT_ENDPOINT: ${{ secrets.CI_ARTIFACT_ENDPOINT }}
    outputs:
      jobs: ${{ steps.accepted.outputs.remaining || steps.scope.outputs.jobs }}
      selections: ${{ steps.scope.outputs.selections }}
      wide-jobs: ${{ steps.scope.outputs.wide-jobs }}
      go-packages: ${{ steps.scope.outputs.go-packages }}
    steps:
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - uses: ashtonian/go-ci-actions@FULL_COMMIT_SHA # Go for the package graph
      - id: scope
        uses: ashtonian/go-ci-actions/scope@FULL_COMMIT_SHA
        with:
          jobs: |
            {
              "test": {"go": ["./..."]},
              "image": {"paths": ["Dockerfile", ".dockerignore"], "go": ["./cmd/app"]},
              "docs": ["docs/**", "**/*.md"]
            }
          shared: |
            .github/workflows/ci.yml
            scripts/ci/**
          go-ignore: |
            docs/**
            CHANGELOG.md
      - id: accepted
        if: github.event_name == 'push'
        uses: ashtonian/go-ci-actions/acceptance@FULL_COMMIT_SHA
        with:
          mode: verify
          scope: ${{ steps.scope.outputs.outputs-file }}
          variables: ${{ toJSON(vars) }}
  test:
    needs: scope
    if: contains(needs.scope.outputs.jobs, '"test"')
    steps:
      - env:
          # {"<module dir>": ["./pkg", "."]}: go test each module's list, or
          # every package when the job is in wide-jobs.
          PACKAGES: ${{ contains(needs.scope.outputs.wide-jobs, '"test"') && 'all' || needs.scope.outputs.go-packages }}
        run: ...
```

## Inputs and outputs

Inputs: `jobs` (required), `shared`, `full` (`false`), `full-label`
(`full-ci`), `workflow` (the workflow file whose green runs are a push's base;
default the running workflow, which in a reusable workflow is its caller),
`jobs-workflow` (the workflow file that defines the job IDs in `jobs`;
default `workflow`. A reusable workflow that scopes its own jobs while its
caller's runs are the trunk history leaves `workflow` empty and names itself
here; one whose own runs are the history, called by a release, sets
`workflow` to itself instead),
`history-jobs` (job IDs of `workflow`, one per line, whose jobs decide
whether its run is green; default empty, the run's conclusion; an ID
`workflow` does not define fails the step. It lists the newest `lookback`
completed runs instead of successful ones and adds one jobs listing per run
that qualifies, `GET actions/runs/<id>/jobs?filter=latest`, newest first
until one is green; a listing that fails runs everything with a warning, as
a run-history error does), `lookback` (20, 1-100), `path`
(`.`: the checkout's directory under the
workspace, as actions/checkout's `path`; git runs there and the workflow
files, every glob, `files` and `go-directory` are relative to it, so a
repository whose go.mod replaces siblings such as `../lib` can be checked out
at `app/` beside them), `go-directory` (`.`), `go-tags` (tag sets, one
per line), `go-builds`,
`go-ignore`, `go-owners` (JSON, glob to package directories) and `token`
(`github.token`; needs `actions: read` for a push and `contents: read`).
Outputs: `full` (`true` when every job and package is in scope), `jobs` (JSON
array of the selected job IDs, in `jobs` order), `wide-jobs` (the selected
jobs that check every package), `selections` (JSON object of each selected
job to what it checks: the affected Go packages its patterns match, as import
paths, or `"all"` for a job that checks everything or has no Go patterns), `parent-selections` and `parent-files` (on a
push of a merge commit, the same measured from the merge's first parent, as
the pull request's run measured them; empty otherwise or when that
measurement fails), `tested`, `tested-selections`, `tested-parent-selections`,
`tested-files` and `tested-parent-files` (on a push of a merge whose pull
request run checked the head merged into an older trunk commit, because
another merge landed first: that run, commit and merge tree as JSON
`{"run", "base", "tree"}`, the selections and changed paths from that tree to
this one, and the same from that commit over this tree; see [Push
acceptance](acceptance.md)), `base`, `files` (a file listing the changed paths, one
per line; empty for a full run), `reason`,
`go-packages` (JSON object of module directory, relative to `go-directory`, to
the package directories to check relative to the module, `"./..."` for all;
modules with nothing affected are absent), `go-args` (the affected packages'
import paths, space-separated, or each module's `path/...` when every package
is in scope), `go-reason` and `outputs-file` (the path of a JSON file holding
every other output by name, for acceptance verify's `scope` input in the same
job). `go-args` runs from `go-directory` as one `go
test` across a workspace's modules. Both forms name packages, which puts `go
test` in package list mode: it caches test results, so with the remote cache
an affected package whose test inputs did not change replays from cache
rather than running (flags such as `-count=1` turn that off). The lists hold
every affected package of the graph loaded with `go-tags`, including packages
that exist only under a tag or hold only test files. `go test` and `go vet
-tags ...` take them all; a command that names packages without the tags, or
`go build`, refuses those two kinds by name, so leave them out first (`go list
-e` reports a tag-only package's error, and a test-only one has no `GoFiles`).
golangci-lint reads its arguments as directories, not import paths: give it
`go-packages`' directories, or map `go-args` through `go list -f '{{.Dir}}'`. The log lists the
changed files, each job's decision and why, and the Go packages; the job
summary repeats the decision. Invalid `jobs`, globs or patterns fail the step,
and so does a job ID `jobs-workflow` does not define (a typo would otherwise
leave that job never selected).

## When a job ran that should not have

When a job ran that should not have, or the other way round, read the scope
step's log: each job line names the file or package that selected it, and
`reason` and `go-reason` say what the change was measured from and why the Go
scope widened. A push that runs everything with `no green run of this workflow`
has no successful run within `lookback`, or with `history-jobs` none whose
named jobs all passed; one with `diff against <sha> is
unavailable` could not fetch that commit (force-pushed away, or a token without
`contents: read`).
