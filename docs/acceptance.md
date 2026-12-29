# Push acceptance

`ashtonian/go-ci-actions/acceptance@FULL_COMMIT_SHA` lets the push that merges
a pull request skip the checks the pull request already passed on the same
tree. A pull request run tests GitHub's merge commit of the head into the base;
when the merge button then pushes a merge commit with that tree, running the
same workflow file over it again repeats work whose result is known. The same
holds for a merge staged on a branch of its own and validated there before it
lands, as `release-merge.mjs` stages a release ([Release
Please](release-please/README.md)): the push to the default branch lands the very commit
the staging push's run checked.

## What record and verify do

- **record** runs in the pull request, in a job that needs every validation
  job. It refuses unless the event is a pull request from this repository and
  the checkout is the event's merge commit (`GITHUB_SHA`, second parent the
  head), the event is a `workflow_dispatch` on a branch and the checkout is
  that branch's head, or the event is a push to a branch other than the
  default branch and the checkout is the pushed commit, and no job in
  `results` failed or was cancelled. A
  dispatched run is how a pull request whose own run cannot start (a bot's,
  under an owner-only actor policy) gets validated; its receipt serves the
  merge when the merge has the head's tree, as it does when the branch
  contains the default branch. A staged push's receipt serves the push of
  that same commit to the default branch. It stores a receipt, `acceptance.json`, as the
  run's `acceptance` artifact in SeaweedFS (seven-day retention): the
  repository, workflow file, run ID and attempt, the event, the commit the run
  checked out, and a SHA-256 of the repository variables. Nothing else: which
  jobs passed and what each checked are read from GitHub and the push's own
  scope.
- **verify** runs first in the push. It reuses a required job only when all
  of these hold:
  1. the push is the first attempt of a push to the default branch, and the
     pushed commit is a merge whose first parent is the previous head
     (`before`);
  2. `base` (the scope's base) has a successful push or schedule run on the
     default branch of the same workflow file, or of `history-workflow` when
     set (`green_base`); with `history-jobs`, a completed one whose named
     jobs passed, as scope judges it;
  3. the latest validation run of that workflow completed successfully and was
     last updated within `max-age-hours` (168, the receipts' retention): of
     the staged runs, a push of the pushed commit itself to another branch of
     this repository, when there are any; otherwise of the pull_request and
     workflow_dispatch runs, from this repository, for the merge's second
     parent;
  4. that run's final attempt stored a receipt for the same repository,
     workflow file, event, run ID, attempt and variables digest;
  5. GitHub's copy of the commit the receipt names is this merge as the run
     checked it: for a pull request run, a commit whose parents are exactly
     `before` and the head, with the push's tree, committed no later than the
     run was created, or, when another merge landed first, the merge the
     scope rebuilt for this run (`tested`: parents its `base` and the head,
     its `tree`, committed no later than the run was created); for a
     dispatched run, the head itself, with the push's
     tree, in a workflow whose `workflow_dispatch` declares no inputs; for a
     staged run, the pushed commit itself;
  6. the run's jobs, as GitHub's jobs API shows their latest attempt, include
     the job, every one shown for it succeeded or was skipped and at least one
     succeeded;
  7. the pull request checked at least what the push needs: its
     `parent-selections` entry covers its `selections` entry. Without
     `parent-selections`, only when `base` is the merge's parent, so both
     were measured from the same commit. When the run checked the merge into
     an older commit, what the push needs of the job must also read nothing
     that differs between the tree the run checked and the push's: the job is
     absent from `tested-selections`, or its entry there names packages, none
     of them in its `selections` entry. Its `tested-parent-selections` entry,
     measured from the commit the run merged into, takes the place of
     `parent-selections`. A dispatched run selected every job
     in full and covers anything. So does a staged run: its scope measured
     from the newest green run on its own branch, or ran in full without one,
     so by the induction the default branch's own pushes rest on, a job it
     passed left nothing of the commit unchecked.

  `required` and `selections` are the push's own scope (the scope action's
  `jobs` and `selections` outputs, which `scope` supplies). Reuse is per job: `remaining` lists the
  required jobs the push still runs (a job the pull request skipped, such as a
  heavy suite it runs only with `full-ci`, failed, or checked less), so the
  rest are skipped even when some must run; `reused` is true when none
  remain. When conditions 1 to 5 fail, `remaining` is every required job.
  With `required` empty, every job the run shows must have succeeded, none
  only skipped, and `remaining` is empty. Anything else, an API or storage
  error included, gives `reused=false` with the reason in `reason`, the log
  and the job summary, and the push's jobs run. Only invalid inputs fail the
  step.

## Why the receipt is only a pointer

The gateway scopes an artifact write to
the run (repository, run ID, attempt), not to a job: any job of the pull
request's run with `id-token: write` can write the run's receipt, and a pull
request's tests run the pull request's code. Up to v1.12.0 verify trusted the
receipt's lists of passed jobs and selections, so code under review could
have the merge push skip a job that failed. Now the receipt names one commit
and everything else comes from GitHub: the commit's parents, tree and date
(`GET git/commits/<sha>`), the jobs' conclusions (`GET
actions/runs/<id>/jobs`), and the pull request's selections, recomputed by
the push's scope over the same tree. A forged receipt can name only a commit
that passes condition 5, and the jobs it gets credit for are the ones GitHub
shows passed.

One binding stays indirect: GitHub does not report which merge commit a pull
request run checked out, so condition 5 ties it by parents, tree and time.
If the base moved, the run checked the head merged into the older base; a
forged receipt could name a merge into the newer base only if GitHub created
that commit before the run was created, a window of seconds between the
event and the run.

## Why the selections are compared

The push runs only `required` because
every other job's inputs are unchanged since `base`, the last green run of the
workflow, so `base` must be green. A required job the pull request passed on
this tree is reused only if the pull request checked at least what the push
needs: a job narrowed to the affected packages (or apps, or checks) checks a
set measured from the pull request's base, the merge's first parent, while
the push's set is measured from `base`, and when a red commit sits between
them the push's set is larger. Push X breaks package `state` and its run
fails, so `base` stays before X; a pull request on X touches only `media` and
its `go` job tests `media`; the push needs `state` and `media`, the parent's
scope selects only `media`, and `go` runs. A selection covers another when it
is `"all"` or a superset; a job the parent's scope did not select (one a pull
request runs in a reduced mode, lint only, say) covers only an empty
selection. With `base` the parent, both sets are the same diff and every
passed job is reused; with an older `base`, a job is reused only when the
extra commits touched nothing the pull request did not check.

## When another merge landed first

With several merges in flight, the pull
request's run often checked the head merged into an older trunk commit than
the one the push lands on: the tree differs, so condition 5 alone reruns
every job. The scope rebuilds what the run checked: the head's latest
`pull_request` run of `jobs-workflow`, the newest commit on the default
branch's first-parent line committed no later than that run was created (a
merge button's commit carries the time it landed), and that commit merged
with the head by `git merge-tree` from the merge base GitHub reports. It
measures the change from that tree to the push's (`tested-selections`) and
from that commit over the push's tree (`tested-parent-selections`). verify
reuses a job only when the receipt names a merge GitHub shows with the same
parents and tree, what the push needs of the job reads nothing that differs
between the two trees, and what the run checked of it covers what the push
needs. The run's result transfers because those inputs are identical in both
trees: over them, the change since the commit the run merged into is the
change it measured. A Go job is judged by package: a merge that landed first
in `state` leaves a push that needs `media` and `app` reusable, while one in
`media` reruns it. An entry of `"all"`, or an empty list (a job selected
through its binaries), reruns the job.
A rebuilt tree that differs from GitHub's (a merge with several bases, which
GitHub merges recursively) reuses nothing; so does a run whose merge GitHub
made before the trunk moved again and the run was created later. The rebuild
costs the run lookup, one `git/commits` read per trunk commit back to the
run's (at most 100, within 60 seconds), one compare and three single-commit
fetches, on pushes of merges only.

## Pass the scope action's `outputs-file` as `scope`

That one input gives
verify `required` (the scope's `jobs`), `base`, `selections`,
`parent-selections` and the three `tested` values. It is a file because an
input travels in one environment string, which Linux caps at 128 KiB, and the
selections of a workspace with hundreds of packages outgrow that; the file is
written to the runner's temporary directory, so verify runs in the scope
step's job. On a push of a merge, the scope action measures
the change twice over the same checkout: from `base` (`selections`, `files`)
and from the merge's first parent, as the pull request's run did
(`parent-selections`, `parent-files`), and, when another merge landed first,
from the tree the run checked and the commit it merged into (`tested-*`),
loading the Go package graph once. A
job that narrows its work some other way (a step that runs only some checks,
a render of only the affected apps) derives `selections` from `files`,
`parent-selections` from `parent-files`, `tested-selections` from
`tested-files` and `tested-parent-selections` from `tested-parent-files` with
the same code. Such a workflow leaves `scope` unset and passes `base`,
`tested` and its four selections as the inputs of those names: they are one
measurement, and verify fails the step when one of them is set beside
`scope`, because its own selection compared with the scope's wider one would
reuse a job that checked less. `required` alone may be set beside `scope`,
and then takes the place of the scope's `jobs`. Without
`selections`, verify ignores `base` and requires the merge's parent to have a
green run. With `base` empty, as when the scope had no commit to measure from
(no green run on the branch, or a full run was requested), each selection is
`"all"` and needs an `"all"` from the parent, and verify looks for no green
run: `required` then leaves no job out for a base to vouch for.
A workflow that derives `required` names every job whenever the scope's
`full` is `true`. A failure with no
input change (a flaky test, a new vulnerability advisory) is in no scope; the
nightly full run catches it.

## Dispatched validation runs every job in full

The scope action selects
every job on `workflow_dispatch`; a workflow whose `workflow_dispatch`
declares inputs is never reused from a dispatch, because an input can narrow
a dispatched run's jobs (an `if:` on it, a reduced matrix) in ways nothing
outside the run shows. A caller with its own selector must select every job
on a dispatch as well.

## Job names

verify maps the run's jobs to job IDs by the names GitHub
shows, read from the workflow file in the push's checkout (the same tree):
a job's `name`, or its ID when unset, with matrix values appended,
`name (a, b)`, and the jobs a reusable-workflow call runs, `name / job`. A
`name` holding an expression matches by its literal prefix. A shown name two
job IDs could both have is evidence for neither, so give each job a distinct
literal prefix. A job key may be quoted, and an anchor or a tag on the key's
line leaves the job readable.

A job whose name is not read could show as any name, so a name the run shows
for another job of the workflow is evidence for neither of the two. Write the
jobs verify reuses as block mappings with a one-line `name`. A name is not
read when:

- the `name` is empty or only an expression;
- the `name`, or the ID of a job without one, is written without quotes and
  YAML may read it as something other than text: a null (`~`, `null`), a
  boolean (`true`, `yes`, `on`, `off`), a number (`1.10`, `0x1F`) or a date.
  Quoted (`name: "1.10"`, `"yes":`), it is the text it quotes;
- the `name` runs past its line, sits on the line below its key, sits behind
  an anchor or a tag, or is written twice in the job;
- the job is written on its key's line (`build: {runs-on: x}`,
  `deploy: *build`), or an anchor or a tag stands alone on a line directly
  under it;
- the job has no `name` and holds a merge key (`<<:`), which may give it one;
- a key of the job holds an escape the reader does not decode (`"\x41"`).

The file must read whole, as one document whose `jobs` is a block mapping. A
value takes the lines indented under its key, and a closing bracket alone at
the key's indent. A file is not read whole when:

- `jobs` or a job's ID is written twice, a merge key (`<<:`) sits among the
  jobs' keys, or a key at the top level or among them holds an escape the
  reader does not decode;
- a line anywhere is one the reader cannot place: an explicit entry
  (`? key`, `: value`), a key that is an alias or a flow collection
  (`*a : x`, `[a, b]: x`), or text after an anchor or a tag that stands alone
  on its line;
- a scalar or a flow collection starts on a line below its key or dash after
  a comment in the first column, which one parser reads as taking the lines
  after it;
- a value starts with a `-`, `?` or `:` indicator or holds an entry
  (`needs: - build`, `env: A: 1`), which YAML refuses or reads as a
  collection;
- a quote or a bracket is still open over a line indented no deeper than its
  key, which YAML parsers read as the rest of the value or refuse;
- it holds what some parsers read as a line break and others as text: a
  carriage return that no line feed follows, or U+0085, U+2028 or U+2029;
- it is more than one plain document: a second `---` or `...`, a directive,
  or anything but a comment after the `---`.

It may then hold jobs the reader does not list, so no shown name is evidence
for any of its jobs and verify reuses nothing. `scope` reads `history-jobs`
names by the same rules, takes no run of such a file as green, and warns that
the file `is not read whole`. Neither refuses a job ID such a file does not
list as one it does not define. A `jobs` written as a flow mapping
(`jobs: {build: {…}}`) or as an alias lists no job, so none of its jobs is
reused.

## What reuse does not cover

Tree equality covers the workflow file and everything else in the repository.
Repository variables are compared through their digest; secrets, the runner
image and time-dependent inputs (a vulnerability database, a `1.27.x` toolchain
resolving to a newer patch) are not, which is what the age limit bounds and
the nightly full run catches. A squash or rebase merge, a direct push, a push
of several commits and an explicit rerun all run their scoped checks.

## The record job and the verify step

The record job needs every validation job and runs when none failed or was
cancelled:

```yaml
  accepted:
    needs: [scope, test, image, docs]
    # Explicit: with the default success(), a job the scope skipped would
    # skip this one too.
    if: ${{ (github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch') && !cancelled() && needs.scope.result == 'success' && !contains(needs.*.result, 'failure') && !contains(needs.*.result, 'cancelled') }}
    runs-on: <runner>
    permissions: {contents: read, id-token: write}
    env:
      CI_ARTIFACT_ENDPOINT: ${{ secrets.CI_ARTIFACT_ENDPOINT }}
    steps:
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - uses: ashtonian/go-ci-actions/acceptance@FULL_COMMIT_SHA
        with: {mode: record, results: "${{ toJSON(needs) }}", variables: "${{ toJSON(vars) }}"}
```

The verify step sits in the scope job ([Change scope](scope.md)), whose token
needs `contents: read` and `actions: read`. A workflow without a scope job runs verify in a
first job of its own, without `required`, and gates every other job on
`needs.<job>.outputs.reused != 'true'` with `!cancelled()` so they still run
when that job is skipped on pull requests.

## A validation workflow that runs only on pull requests

Its runs hold the
receipts, but it has no trunk runs, so on its own no `base` is ever green and
verify never reuses anything. When another workflow runs on every push to
the default branch and calls it (`push.yml` calling `ci.yml`), the push
workflow's runs are the trunk history: the scope in `ci.yml` takes
`workflow: push.yml` and `jobs-workflow: ci.yml`, and verify takes
`workflow: ci.yml` and `history-workflow: push.yml`, so `base` is green when
a `push.yml` run, and the `ci.yml` it called, passed on it. When `push.yml`
also tags or publishes, a failure there (a registry outage, a replaced job
in a concurrency group) makes its run red although every check passed: both
steps then set `history-jobs: ci`, the ID of the job that calls `ci.yml`, so
only its jobs decide.

## Inputs and outputs

Inputs: `mode` (`record` or `verify`, required), `results` (record:
`toJSON(needs)`), `path` (`.`, the checkout's directory, as for scope),
`scope` (verify: the scope's `outputs-file` output, which supplies the next
seven; only `required` may be set beside it), `required` (verify: a JSON array or one job ID per line), `base` (verify: the
scope's `base` output), `selections`, `parent-selections`, `tested`,
`tested-selections` and `tested-parent-selections` (verify: the scope's
outputs of those names; `tested` needs the other two), `variables` (`toJSON(vars)`, default `{}`;
pass the same in both modes), `workflow` (the workflow file holding the
receipts, default the running workflow; a workflow called with
`workflow_call` sees its caller's file, so it names its own, for example
`ci.yml`), `history-workflow` (verify: the workflow file whose successful
push or schedule runs on the default branch show `base` green; default
`workflow`), `history-jobs` (verify: job IDs of the history workflow, one per
line, whose jobs decide whether its run is green, as for scope; an ID it
does not define fails the step), `name` (`acceptance`), `max-age-hours` (`168`, at most the
receipts' retention), `token` (`github.token`; verify needs `actions: read`
and `contents: read`) and `endpoint` (default `CI_ARTIFACT_ENDPOINT`). Both
modes need the commit checked out (a shallow clone is enough), `id-token:
write` for the artifact gateway and `CI_ARTIFACT_ENDPOINT` (a repository
secret). Outputs (verify): `reused`, `remaining` (JSON array of the required
jobs to run; the scope job's `jobs` output is `remaining || scope.jobs`,
since verify does not run on pull requests), `reason` and `green_base`
(`true`, `false`, or empty when unscoped, when the scope gave no base, or when
verify stopped before asking).

## Upgrading from v1.12.0

Receipts are version 2: a v1.13.0 verify does not
reuse a pull request run recorded by an older record, so the first merge of
each open pull request after the upgrade runs its scoped checks. Drop
record's `selections` input, pass verify `parent-selections`, and give the
verify job `contents: read`. A caller that derives its own selections
computes `parent-selections` from the scope's `parent-files`.

## Limits

GitHub API lookups share a 100-second deadline, with 10-second timeouts, a
4 MiB document limit and at most 1,000 jobs per run. The receipt, at most
128 KiB, is read from the artifact store under that client's own
[retries and timeout](artifacts.md).
`history-jobs` changes the green-base lookup from successful runs to
completed ones and adds one jobs listing per run on `base` (`GET
actions/runs/<id>/jobs?filter=latest`, 100 a page), newest first until one
is green; a jobs listing that fails reuses nothing.

## When reuse stops

When reuse unexpectedly stops, read `reason` in the push run's acceptance step:

- `no push of <sha> to another branch, and no pull request or dispatched run of <head>, validated it`:
  the merge was neither staged and validated on a branch of its own nor a
  merge commit of a tested head. For a release, the CI workflow did not run
  on the push to `release-merge/**`.
- `the staged run checked <sha>, not the pushed commit <sha>`: a staged run's
  receipt names another commit than the one this push lands.
- `checked the merge of <head> into <sha>, not into this push's parent`: the
  base moved after the pull request's last run (another pull request merged
  first), so its run did not check this tree's base, and verify had no
  `tested` for it: the caller passes neither `scope` nor the scope's `tested` outputs, or
  the scope's log says why it rebuilt nothing (`Tested merge: <reason>`, or
  the notice `No tested merge`). With
  `, and the scope rebuilt the merge into <sha> for run <id>` the scope
  picked another run or base than the receipt names, as when GitHub made the
  run's merge before the trunk moved again and created the run later.
- `is not the merge of <head> into <sha> the scope rebuilt`: GitHub's merge
  has another tree than `git merge-tree` made, as for a merge with several
  merge bases.
- `which checked the merge into <sha>; the push runs <jobs>`: another merge
  landed first and touched what those jobs read (`tested-selections`), or
  the run checked less of them than the push needs.
- `created after its run started`: the receipt names a merge GitHub made
  after the run began, not the one the run checked out.
- `has another tree than this push`: on a dispatched receipt, the branch was
  behind the default branch, so the merge's tree differs.
- `older than max-age-hours`: the pull request sat longer than
  `max-age-hours`.
- `has no receipt, or one that has expired`: the run's acceptance job did not
  record (it did not run, or record refused a failed job), or the receipt is
  past its seven days.
- `the push runs <jobs>`: GitHub shows those jobs did not pass in the run
  (skipped, failed, absent) or the parent's scope selected less for them
  than the push needs; `job names the run cannot tell apart` adds that two
  jobs' shown names collide.
- `workflow_dispatch takes inputs`: a dispatched run is not reused in this
  workflow.
- `is not read whole`: the workflow file, or with `history-jobs` the history
  workflow's, is one the job-name reader does not read whole, for a reason
  listed under Job names above, so no job a run shows is known to be one of
  its jobs. verify says so before it asks GitHub anything. Write that part as
  plain block entries.
- `has no green run of <file>`: the scope's base did not pass that workflow
  (re-run its trunk run, or wait for the next push). If `<file>` runs only on
  pull requests, it never has one: set `history-workflow` to the workflow
  that runs it on every push. `that passed <ids>` adds that `history-jobs`
  judged the runs: one of those IDs' jobs failed, was cancelled or skipped,
  or the run had not completed.
- `the receipt does not match this push (<fields>)`: a receipt from another
  workflow, variables digest or attempt, or an older receipt version.
- `acceptance evidence unavailable`: names the API or gateway error.
