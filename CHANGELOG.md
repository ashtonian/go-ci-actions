# Changelog

Releases are signed tags on merge commits of `main`. Pin the full commit SHA
with the tag as a comment (`@<sha> # vX.Y.Z`).

## v1.24.0

- **private-modules:** a new action gives the rest of a job read access to
  private Go module repositories. It mints a GitHub App installation token
  limited to reading the listed repositories' contents
  (`actions/create-github-app-token` v3.5.0) and has git send it to those
  repositories' URLs alone, through configuration in the job's environment:
  nothing is written to the runner's git configuration, and the token is
  revoked when the job ends. It also turns off the maintenance git starts
  after a fetch, which fails the go command's next fetch of the same module
  (`shallow file has changed since we read it`). The step fails when the job's
  `GOPRIVATE` does not cover a listed repository, since the go command would
  then ask the public proxy and checksum database for it. A `token` input
  serves a run Dependabot starts, which sees no repository secret.
  **Consumers** that configure git for private modules in a workflow or a
  local action can call this instead, with `GOPRIVATE` in the workflow's
  top-level `env` ([docs/private-modules.md](docs/private-modules.md)).
- **install.cjs:** a new installer places this repository at one commit, with
  the dependencies of the tools that have a lockfile, for a Makefile, a hook
  or a test that runs them outside a workflow. Each commit has its own
  directory under `~/.cache/go-ci-actions`, appears there whole or not at
  all, is fetched once, and is pruned after the five most recently used
  unless it was used in the last day. **Consumers** that keep a shared
  checkout of this repository and run `npm ci` in it on every call can
  replace that with
  `curl -fsSL https://raw.githubusercontent.com/ashtonian/go-ci-actions/<commit>/install.cjs | node - <commit>`,
  which prints the directory ([docs/local-tools.md](docs/local-tools.md)).
- **lib/pins.py:** a new report prints each go-ci-actions pin in the
  checkouts it is given, the release tagged at it and how many releases
  behind that is, and calls out a pin whose comment names another release.
  It reads no checkout it was not given.
- **lib/expressions.py, expressions/:** GitHub's own expression evaluator
  (`@actions/expressions` 0.3.62) for a test of a workflow: what an
  expression evaluates to, and whether a job runs given its `if` and the
  results of the jobs it needs, with `success()` put in front of an `if` that
  calls no status function, as Actions does. The library's lexer unescapes
  only the first doubled quote of a string literal; the evaluator here
  unescapes each, as the runner does. **Consumers** that carry their own
  evaluator for workflow tests can import this one from an install.
- **lib/workflow_jobs.py:** a workflow's jobs for such a test: the IDs in
  file order, a job's `if`, `needs`, upstream jobs and text, and every `if`
  of a workflow or a composite action. It reads through the readers the
  checks use, in whichever YAML style the file is written, and raises on what
  they do not read instead of guessing.
- **release-please:** everything the action takes from release-please is in
  one module, `upstream.mjs`: the public API, the internals under
  `build/src`, and the replacing of `PullRequestBody`'s reading and
  rendering. A test fails when another module names the package or when the
  installed release lacks something the action takes, and a method to replace
  that release-please does not have is refused by name. A weekly workflow
  runs the action's suite against the newest published release-please and
  keeps one issue open while it fails; it blocks nothing, and the action
  installs the pinned release as before. **Consumers** need no change.
- **release-please:** a tool run from an install made by `install.cjs` links
  the documentation at that install's commit. It linked `main`, whose pages
  may differ from the rules the tool applies.
- **docs:** the README is the front door: what the repository is, one
  example, and a line with a link for each action. Each action's reference
  moved to a page of its own under `docs/`, `docs/release-please.md` became
  the pages of `docs/release-please/`, `docs/README.md` lists every page, and
  `CONTRIBUTING.md` covers tests, changes and releases. Messages that sent a
  reader to a README section name the page instead
  (`see docs/runner-labels.md`, `see Job names in docs/acceptance.md`), and
  `check-commits` links `docs/release-please/release-notes.md#commit-messages`.
  A test in CI fails on a link that reaches no file or heading, a page the
  index does not list, an action the README does not name beside a link to a
  page that names it, and a page that code names and that is not there. **Consumers** with links to `README.md#<section>` or
  `docs/release-please.md` point them at the new pages.
- **ci:** Dependabot also watches the lockfile of `expressions/`, and a test
  fails when a directory with a lockfile is missing from its list.

## v1.23.0

- **acceptance, scope:** verify takes the scope's outputs as one input. `scope`
  writes every output to a JSON file and returns its path as `outputs-file`;
  verify's `scope` input reads `required` (the `jobs` output), `base`,
  `selections`, `parent-selections` and the three `tested` values from it. It
  is a file because an input reaches a step as one environment string, which
  Linux caps at 128 KiB, and the selections of a workspace of a few hundred
  packages outgrow that. **Consumers** can replace verify's `required`, `base`,
  `selections`, `parent-selections` and `tested*` inputs with
  `scope: ${{ steps.scope.outputs.outputs-file }}`, in the scope step's job, and
  with it gain the reuse a `tested*` input they never passed allows, most of
  all after another merge landed first. `required` set beside `scope` takes
  the place of the file's `jobs`, for a workflow that narrows the jobs itself;
  any of the other six set beside it fails the step, because the seven are one
  measurement. A workflow that derives any of the six itself keeps passing
  them all and leaves `scope` unset.
- **scope:** a changed file selects every package that embeds it. A file
  embedded from another package's directory selected only that package, a
  file two packages embed selected one of them, and a deleted file was matched
  against no embed pattern. Embed patterns are now read, tests' included, and
  matched for removed files too, as Go's `path.Match` matches them
  (`lib/pathmatch.cjs` is a port of it and carries Go's licence notice). A
  `go-binaries` job is also selected by a source file beside its build's
  sources that the build does not read now (one that was removed, or that a
  build constraint the change added excludes), by a removed file it embedded,
  and by the `default.pgo` beside a main package it builds. **Consumers** need
  no change.
- **scope:** job names are read as acceptance reads them. With CRLF line ends
  the `history-jobs` reader took every job to show as its ID; a comment in the
  first column ended the jobs mapping; quoted keys were not read. One fixture
  now holds both readers to the same rules, with LF and CRLF line ends:
  white space is a space or a tab, a byte order mark starts the file, a `---`
  may start it and a `...` end it, and a quoted key, or one behind an anchor
  or a tag, is decoded. A value takes the lines indented under its key, the
  rest of a quoted, plain or block scalar or of a flow collection, so a
  `name:` among them is no job's name; a quote or a bracket opens one only
  where YAML starts a scalar there, behind an anchor too, and is text inside
  a plain scalar (`{at: 5 o'clock}`). **Consumers** need no change.
- **scope, acceptance:** a job whose mapping is not written as block entries
  (`build: {runs-on: x}`, `deploy: *build`, or the same on the line below the
  key), or whose `name` runs past its line, sits behind an anchor or a tag or
  is written twice, is a job whose name is not read. So is one with an anchor
  or a tag alone on a line directly under it. It could be any job's, so a
  workflow that has another job reuses none. It was taken to show as its ID,
  which a `name` inside the mapping makes wrong. **Consumers** whose
  validation workflow has such a job write it as a block mapping with a
  one-line `name` to keep reuse.
- **scope, acceptance:** a `name`, or the ID of a job without one, that is
  written without quotes and that YAML may read as a null, a boolean, a number
  or a date (`name: ~`, `name: 1.10`, a job called `yes`) is a name that is
  not read. So is an empty `name`, and the name of a job that has none and
  holds a merge key (`<<:`). Each was read as the text written, which is not
  what GitHub shows: a job with `name: ~` shows as its ID, so a job that
  showed under that name could count for another. **Consumers** quote such a
  name or ID (`name: "1.10"`, `"yes":`) to keep reuse.
- **scope, acceptance:** a workflow that is not read whole is evidence for none
  of its jobs. That is one that writes `jobs` or a job's ID twice or has a
  merge key among its jobs' keys; one with a line the readers cannot place (an
  explicit `? key`, a key that is an alias or a flow collection), or with a key
  at its top level or among its jobs' keys that they do not decode; one whose
  value starts with an indicator or holds an entry (`needs: - build`), or
  whose scalar or flow collection starts below its key or dash after a comment
  in the first column; one where a quote or a bracket is still open over a
  line indented no deeper than its key,
  which YAML parsers read as the rest of the value or refuse; one that holds
  what only some parsers read as a line break (a carriage return that no line
  feed follows, U+0085, U+2028, U+2029); or one that holds a second document.
  Such a file may hold jobs the readers do not list, so verify reuses nothing
  and says the file `is not read whole` before it asks GitHub anything, for the
  `history-workflow` too when `history-jobs` is set, and `scope` takes no run
  of it as green by `history-jobs` and warns the same. Neither refuses an ID
  such a file does not list as one it does not define. Its jobs were read as if
  the file were whole. **Consumers** need no change unless a validation
  workflow is written that way: a closing bracket alone at its key's indent is
  fine.
- **acceptance:** whether `workflow_dispatch` takes inputs is read in
  whichever YAML style the trigger is written. A flow mapping or an alias on
  the line below the trigger was read as taking none. A trigger that is not
  read (behind a tag, or in a file that is not read whole)
  counts as taking inputs, so a dispatched run of that workflow is not reused.
  **Consumers** need no change.
- **acceptance:** the receipt is read with one request for its key instead of
  listing and fetching every manifest of the run, and `download-artifact` with
  a `name` fetches only that name's manifests. A run has no receipt when the
  store answers that the key does not exist, or when the receipt it holds has
  expired; any other answer is evidence unavailable: a missing bucket, or an
  answer cut short mid-body on every attempt. **Consumers** need no change.
- **scope, already-passed:** a GitHub API request that fails in transit, times
  out or is answered 429, 500, 502, 503 or 504 is made up to three times before
  the run falls back to checking everything. **Consumers** need no change.
- **runner-labels:** a `workflows` directory that is missing or holds no
  workflow file fails the step; it passed with `checked=true`. **Consumers**
  with a wrong `workflows` path now see the failure.
- **runner-labels:** a label is found in whichever YAML style it is written.
  `lib/workflow_values.py` reads what a workflow's entries hold, in place of
  patterns over single lines, which missed a flow-style matrix or `include`, a
  list over several lines after its first, and a value on the line below its
  key. They also took for a label the header of a block scalar (`>-`), the
  first line of a quoted expression that runs on, a matrix value that is a
  mapping, an anchor with its value (`&pool arc-x`), an alias (`*pool`), and
  an expression item of a list (`[self-hosted, "${{ matrix.arch }}"]`), each
  of which failed the check. A matrix property is followed along its path
  (`matrix.os.runner`) and matches its key whatever the case, as GitHub's
  expressions do. A label built around an expression
  (`arc-${{ matrix.size }}`) names no label and is not checked; it failed
  unless `allow` matched its text. **Consumers** can drop an `allow` pattern
  that was there for one of these.
- **runner-labels:** an expression is parsed as GitHub parses it
  (`lib/expression_syntax.py`), and names each string literal and matrix
  property it may evaluate to: either side of `||`, the last operand of `&&`,
  each value and the default of `case`, inside grouping brackets or not. The
  text either side of a literal decided whether it counted, and every
  `matrix.KEY` in an expression did, so
  `matrix.os == 'linux' && 'arc-x' || 'macos-latest'` failed the check on
  every value of `os`, `matrix.arm && 'arc-arm64' || 'arc-amd64'` on `true`
  and `false`, `format('arc-{0}', matrix.size)` on every size and
  `hashFiles('go.mod')` on `go.mod`. `matrix['KEY']` is read as `matrix.KEY`,
  `matrix.KEY[0]` as that item of a list, where every item counted, and a
  property called `matrix` of another context
  (`needs.plan.outputs.matrix.runner`) is none of the matrix's. An empty
  literal (`vars.RUNNER || ''`) names no label; it failed the check. A value
  with an expression GitHub reads as none is a place not read. **Consumers**
  can drop an `allow` pattern that was there for such values.
- **runner-labels:** JSON is read where a workflow passes labels as JSON.
  `fromJSON` gives what its argument may evaluate to, read as the JSON it
  holds: a literal (`fromJSON(vars.RUNNER || '"arc-a"')`), which failed the
  check as the label `"arc-a"`, or a matrix value (`fromJSON(matrix.runner)`),
  also where it makes a matrix, an axis or an `include`. A `runner` input given
  a literal or a matrix value is read as the string it is, so one that holds
  JSON names the JSON's labels. Outside `fromJSON` a string given to `runs-on`
  is one label, as GitHub takes it: `vars.RUNNER || '["arc-a"]'` named `arc-a`
  and now names `["arc-a"]`, which no runner carries. What an index takes from
  a `fromJSON` result (`fromJSON('["arc-a","arc-b"]')[0]`) is not followed;
  every item of the literal counted. **Consumers** with a JSON literal outside
  `fromJSON` in a `runs-on` wrap it in `fromJSON`, as the job needs.
- **runner-labels:** a place that holds YAML or an expression the check does
  not read (a tag, a merge key, a key written twice, an alias with no anchor
  above it, the jobs of a file not read whole, an expression GitHub reads as
  none) gets a warning annotation that names the job or input, or `jobs` or the
  workflow where none of it is read, and the labels named there are not
  checked. The step's summary counts such places, and the step still fails on a
  label it does read. An alias with no anchor failed the check as the label
  `*name`. **Consumers** need no change; the README's Runner labels section
  lists what is not read.
- **upload-artifact, download-artifact, artifact-setup:** `CI_ARTIFACT_BUCKET`
  set in the job is used when the `bucket` input is not, as the configuration
  table says; the input's default hid it. An `endpoint` or `bucket` input of
  an upload or download step, or the `endpoint` input of an acceptance step,
  now applies to that step alone, and only `artifact-setup` configures the
  job's later steps and exports `CI_ARTIFACT_TOOL`, as its page says. A
  response cut short mid-body, chunked or shorter than the `Content-Length`
  it declares, is retried like a failed connection, the error document of a
  404 included. **Consumers** that set
  either input on one step and relied on later steps inheriting it, or read
  `CI_ARTIFACT_TOOL` after an upload or download alone, set the input on
  `artifact-setup` or in the job's `env`, and run `artifact-setup` first.

## v1.22.0

- **release-please:** the `first-parent` plugin takes `entries`. With
  `{"type": "first-parent", "entries": "commits"}` in `plugins`, a merged pull
  request is listed as its branch commits, each in the modules it changes,
  instead of once as its merge. It is for a repository that batches unrelated
  changes in one pull request, whose title would otherwise stand for all of them
  in every module. A branch commit older than a module's last release counts, as
  it does by default. **Consumers** need no change: `"first-parent"` alone
  keeps one entry per merge.

## v1.21.0

- **release-please:** release-please 17.13.1, from 17.12.0. It fails the run
  that versions a release from a `Release-As` footer that is not a SemVer
  version alone (`invalid Release-As version`), where 17.12.0 took the first
  version in the value, `1.2.3` of `1.2.3.4`. `check-commits` fails a pull
  request whose commit or commit override carries such a footer, so it is
  caught before main. `check-config` refuses `ignore-pull-request-overrides`,
  which 17.13.0 adds: with it, release-please would read the commits of a pull
  request where `check-commits` read its override. **Consumers** need no change,
  unless a commit not yet released carries a `Release-As` footer that holds more
  than a version: give the pull request that brought it a commit override.

## v1.20.0

- **next-go:** a new action names the newest beta or release candidate of Go's
  next release as `version`, written as go.dev names it (`go1.28rc1`), so a
  scheduled workflow can run a repository's Go jobs on it before `stable` moves
  there. `version` is empty from the day that release is out until the next
  one's first pre-release. A release list that cannot be read in three requests,
  is no release list or names no stable release fails the step, so an empty
  `version` never stands for an outage. It needs no checkout, token or
  permission. **Consumers** call it from a workflow of their own and pass
  `version` to the CI workflow's Go version input.

## v1.19.0

- **scope:** on a push of a merge whose pull request run checked the head
  merged into an older trunk commit, because another merge landed first, the
  new `tested` output names that run, the commit and the merge tree, rebuilt by
  `git merge-tree` from GitHub's merge base. The commit is the newest one on the
  default branch's first-parent line committed by the time the run was created.
  `tested-selections` and `tested-files` give what differs between that tree
  and the push's; `tested-parent-selections` and `tested-parent-files` give the
  change from that commit over the push's tree. A lookup that fails writes them
  empty with a notice.
- **acceptance:** `verify` takes `tested`, `tested-selections` and
  `tested-parent-selections`. A pull request receipt whose commit merged the
  head into an older trunk commit is accepted when GitHub's copy has the
  rebuilt parents and tree, for the run the scope picked. A job is then reused
  only when what the push needs of it reads nothing in `tested-selections` (a
  Go job is judged by package) and its `tested-parent-selections` entry covers
  the push's. **Consumers** pass the scope's three outputs, or derive
  `tested-selections` from `tested-files` and `tested-parent-selections` from
  `tested-parent-files` as they derive their other selections. Without them
  `verify` behaves as before.

## v1.18.0

- **release-please:** `release-merge.mjs` stages the release PR's signed merge
  on `release-merge/<N>` and lands it only once CI has passed on that very
  commit: the newest run of `--ci-workflow` on it, and every status check the
  default branch's rulesets and branch protection require. One atomic push then
  moves main to it under the same leases and deletes the staging branch. A
  default branch that requires status checks takes that push with no bypass
  actor; the unstaged merge it pushed before carried no checks, so only a pusher
  who could bypass them could land a release. It waits up to `--ci-wait`
  (3600 s), reading every `--ci-poll` (15 s); run again, it lands the merge it
  staged. A merge that main or the release branch moved past has its branch
  deleted, as does each release PR's that is no longer open. The merge that
  lands a release GitHub left unmerged is staged the same way. **Consumers** run
  their CI workflow on `push: branches: ['release-merge/**']`, with its
  acceptance job recording there; without that trigger every merge waits out
  `--ci-wait` and is refused. CI on the release PR's head or base no longer
  counts, `--ci-job` is gone, and `--skip-ci-check` pushes the merge unstaged.
- **release-please:** the release PR check (`check-release-sums --pull-request`)
  no longer reports CI, and takes no `--ci-workflow`, `--ci-job` or
  `--release-workflow`.
- **acceptance:** `record` accepts a push to a branch other than the default
  branch, its checkout the pushed commit. `verify` reuses the jobs of such a
  staged run when it pushed the very commit the push to the default branch
  lands, ahead of any pull request or dispatched run, and counts each job it
  passed as covering the push, as for a dispatch: its scope measured from the
  newest green run on its own branch, or ran in full.

## v1.17.0

- **scope, acceptance:** `history-jobs` names the history workflow's job IDs
  whose jobs decide whether its run is green. A completed run is then green
  when, in its latest attempt, every job each ID shows (`name`,
  `name (variant)`, `name / job`) succeeded or was skipped and at least one
  succeeded, whatever its other jobs did. A release pipeline that calls CI
  beside tagging and publishing jobs stays a base when publishing fails behind
  a green CI. Each run judged adds one jobs listing; an ID the workflow does
  not define fails the step. Empty keeps the run's conclusion.
- **release-please:** a module split out of another lists the changes below it
  since its parent last released, the merge that split it included. It listed
  only the merge and what followed, so a change made after the parent's last
  release appeared in no release. `first-parent` now reads the manifest's
  history (`--manifest-file`) as well as the config's, and the parent is the
  package release-please gives the files to: the longest one holding them.
- **build-record, artifact-consumer:** run the `upload-artifact` and
  `download-artifact` actions of their own commit (`$/`), so the commit a
  caller pins is the one tested. They ran v1.3.0's.
- **already-passed:** pages a run's jobs listing past 100 jobs.
- **setup:** actions/setup-go 7.1.0.

## v1.16.0

- **release-please:** a release path whose files no other release path held
  lists its changes from before the config named it, as far back as
  release-please reads. A repository whose history is older than its
  release-please configuration lost those entries from its first release. A
  module split out of another still lists nothing from before the split. Only a
  path with no release yet can gain entries: set `bootstrap-sha` or
  `last-release-sha` where its first release should stop.
- **release-please:** `check-release-sums` and `select-publication` take a push
  that creates the branch. Its all-zero `before` failed both (exit 2), so the
  release workflow skipped CI on a new repository's first push. They now cover
  the releases that stand at the push's head: each version the manifest names
  has its go.mod checksums checked at the commit that released it, the release
  tagged at the head is selected, and one tagged before it is refused unless a
  run of the release workflow published it. A `before` the history lacks, as
  after a force push, still fails.
- **release-please:** `release-merge.mjs` refuses, dry run included, unless CI
  passed for what it releases: a run of the CI workflow on the release PR's
  head, else CI on the commit it is built on, where the release workflow's run
  counts by its CI job alone. Merging tags Go modules before the push's own CI
  runs, and a published version can't be taken back. A repository whose CI is
  not a workflow `ci.yml` and a release workflow job `ci` must pass
  `--ci-workflow` and `--ci-job`, or every merge is refused. `--skip-ci-check`
  merges without CI. The release PR check reports CI's result and fails nothing
  on it.

## v1.15.0

- **release-please:** a new action that runs release-please with first-parent
  release notes, linked Go module versions and go.work.sum in the release PR,
  and the checks around a release (`command`: `release`, `release-pr`,
  `check-commits`, `check-config`, `check-release-sums`,
  `select-publication`, `check-published`). It installs release-please 17.12.0
  from its own lockfile with `npm ci --ignore-scripts`, and passes each tool
  the token its command needs and only the variables of the job's environment
  it names exactly, no `GITHUB_*`, `RUNNER_*` or `GIT_*` wildcard among them,
  so no other secret in the job reaches release-please's dependencies. The
  commands that install it refuse a checkout that keeps the credentials
  `actions/checkout` persists; set `persist-credentials: false`. It runs on
  Linux and macOS runners and refuses Windows. A root
  module tagged `v<version>` releases in a linked group by the `component` its
  config sets, which release-please's own `linked-versions` plugin cannot do
  ([googleapis/release-please#1749](https://github.com/googleapis/release-please/pull/1749),
  unmerged). `check-config` checks a repository's
  release-please configuration and the files a release moves before a release
  depends on them. See [docs/release-please.md](docs/release-please/README.md).
- **private-references:** a new action that fails when a tracked file names
  private code, by patterns kept in a secret, reporting `path:line` or a
  path's position and never the pattern or the text it matched.

## v1.14.1

- **artifacts:** mask the endpoint's host name as well as the secret's value.
  GitHub masks only a secret's exact value, and a failed request names the
  host on its own, which a public repository's log would show in clear.

## v1.14.0

- **acceptance:** verify takes `history-workflow`, the workflow file whose
  successful push or schedule runs on the default branch show `base` green
  (`green_base`). It defaults to `workflow`, the file whose pull request runs
  hold the receipts, so a caller that leaves it unset reads the same runs as
  before. A validation workflow that runs only on pull requests has no trunk
  runs of its own, so verify could never reuse its validation; naming the
  workflow that runs it on every push makes that workflow's runs the history.
  An invalid value fails the step, as an invalid `base` or `required` does.

## v1.13.1

- **artifact-consumer:** skips a pull request from a fork. The job runs on
  the runner the caller names, usually self-hosted, and the caller's event
  applies inside the called workflow, so the guard covers every caller. A
  required status check counts the skipped job as passed.
- **CI:** this repository's Action contract jobs also skip the owner's pull
  request when its head is on a fork.

## v1.13.0

- **acceptance (breaking):** verify no longer trusts the receipt's contents.
  Any job of a pull request run with `id-token: write` can write the run's
  receipt, so through v1.12.0 code under review could forge the passed jobs
  and selections and have the merge push skip a job that failed. Receipts are
  version 2 and name only the commit the run checked out. verify reads that
  commit from GitHub (`git/commits`) and accepts it only as GitHub's merge of
  the head into this push's parent, with the push's tree, committed no later
  than the run was created (a dispatched run: the head itself, with the
  push's tree, in a workflow whose `workflow_dispatch` declares no inputs).
  Which jobs passed comes from the run's jobs (`actions/runs/<id>/jobs`,
  latest attempt), mapped to job IDs through the workflow's job names,
  matrix suffixes and reusable-workflow calls; a name two jobs could show is
  evidence for neither. What the pull request checked comes from the new
  `parent-selections` input, which the push's scope computes. Without it, a
  job is reused only when `base` is the merge's parent. record's
  `selections` input is gone; receipts from older record steps are not
  reused. The verify token needs `contents: read`.
- **acceptance:** `max-age-hours` defaults to 168, the receipts' seven-day
  retention, and refuses more; validation does not go stale while its tree
  is unchanged, and the green-base rule still bounds what changed around it.
- **scope:** on a push of a merge commit, the new `parent-selections` and
  `parent-files` outputs measure the change from the merge's first parent, as
  the pull request's run measured it, over the same checkout and Go package
  graph (loaded once for both measurements).
- **already-passed:** decides each named job on its own. A run that ran some
  of the names no longer vouches for the rest; the new `passed-jobs` output
  lists the names that passed, so one call can gate several jobs.
- **CI:** this repository's workflows cancel superseded pull request runs
  only; every main push run finishes.

## v1.12.0

- **runner-labels (new):** fails a workflow that names a self-hosted runner
  label no runner of the repository carries, a job GitHub would leave queued
  until cancelled. It reads `runs-on` in every form, matrix values, and the
  `runner`/`*-runner` inputs of reusable workflow calls, and checks them
  against the labels the site's runner label service serves for the
  repository (`endpoint`, else `CI_RUNNER_LABELS_URL`, else `runnerLabelsURL`
  in the runner bundle, each HTTP(S) without credentials or a fragment, with
  no redirect followed) or against `labels-file`. Only a definitive list
  fails it, and a malformed `endpoint` input; an unreachable, failing or
  unconfigured service skips the check with a warning.

## v1.11.1

- **acceptance:** a `workflow_dispatch` run on a branch records a receipt for
  the branch head, and a push reuses it when the merge has the head's tree,
  under the same selection and green-base rules. A bot's pull request, whose
  own run cannot start under an owner-only actor policy, is validated that
  way. verify considers the latest pull_request or workflow_dispatch run for
  the merge's second parent; a pull request receipt must still be the merge.
  record stores the selections it is given, never "all" for the event, so a
  dispatch narrowed by its inputs records what it ran; a dispatched receipt
  is reused only against `selections`, and one with none covers nothing.

## v1.11.0

- **acceptance:** a push reuses a job only when the pull request checked at
  least what the push's scope selects for it. record stores each job's
  `selections` (the scope's output) in the receipt, and verify compares the
  push's `selections` with them: `"all"` covers anything, otherwise the
  push's set must be a subset. Without `selections`, verify ignores `base`
  and requires the merge's parent to be green, as in v1.8.0. This closes the
  gap in v1.10.0 below.
- **acceptance:** the deprecated `green_parent` output is gone; read
  `green_base`.
- **scope:** a `selections` output: each selected job's affected Go packages
  as import paths, or `"all"`.
- **scope:** per-job `go-binaries`: a job that tests built binaries runs only
  when a file in their non-test build closure (sources, embeds, manifests)
  changed, not for test-only changes.
- **scope:** a `!` glob excludes in a job's `paths`, in `shared` and in
  `go-ignore` (some-with-excludes); a list of only excludes fails.
- **scope:** `jobs-workflow` names the file defining the job IDs, for a
  reusable workflow whose caller's runs are the history.
- **scope, acceptance:** `path`, the checkout's directory under the
  workspace, for a repository checked out beside the siblings its go.mod
  replaces.
- **scope, acceptance:** only `push` and `schedule` runs make a base green;
  a green `workflow_dispatch` can be a narrowed run.
- **acceptance:** a job with no recorded selection (one that ran in a reduced
  mode the scope did not select) covers only an empty selection.

## v1.10.0 (do not pass `base`)

- **acceptance:** verify takes `base` and requires it, not the merge's
  parent, to have a green run; `green_base` output, `green_parent` kept as a
  deprecated copy.
- **Known unsound:** with `base` passed, a job narrowed to affected packages
  was reused against a base older than the parent without comparing what the
  pull request checked, so a red commit between them could go unchecked
  until the nightly. On v1.10.0, leave `base` out (verify then checks the
  parent as v1.8.0 did), or upgrade to v1.11.0.

## v1.9.0

- **setup:** content-derived file mtimes, so `go test` reuses results across
  checkouts; linters share the remote cache and the nightly fills it.
- **buildx-cache:** registry BuildKit caches scoped like GitHub's.

## v1.8.0

- **setup:** manifests are hashed only when an archive needs a key, scoped to
  go-version-file's module; the post step walks only archived directories.
- **scope** (new): which jobs and Go packages a change needs, measured from
  the pull request's base or the last green trunk run; `go-builds` ×
  `go-tags` graphs; `go-owners`; `go-args`.
- **acceptance** (new): the merge push reuses the pull request's receipt job
  by job (`remaining`) when the merge's parent has a green run
  (`green_parent`).
- **already-passed** (new): a scheduled run skips jobs that passed on its
  commit.

## v1.7.0

- **buildx-native** (new): a native multi-arch builder from the runner's arm64
  BuildKit, at the endpoint and client-certificate directory the runner exports
  (`BUILDKIT_ARM64_ENDPOINT`, `BUILDKIT_ARM64_TLS_DIR`). It fails before
  creating a builder when either is missing or a certificate is unreadable.

## v1.6.4

- **artifacts:** the artifact gateway's endpoint is the repository secret
  `CI_ARTIFACT_ENDPOINT`, which run logs mask, instead of a variable, which
  every step's env header prints. `artifact-consumer.yml` declares it a
  required `workflow_call` secret; a caller passes it explicitly.

## v1.6.3

- **build-record:** passes only the Buildx reference to the build-record
  export.

## v1.6.2

- **artifacts:** waits out longer OIDC token outages and names the failing
  request.

## v1.6.1

- **artifacts:** retries the OIDC token request on transient errors.

## v1.6.0

- **npm-registry** (new): points pnpm, npm and Corepack at the runner's npm
  registry cache (`NPM_REGISTRY_CACHE_URL`, or the runner bundle's
  `npmRegistryURL`) when it answers `/-/ping` and the job sets no registry of
  its own.

## v1.5.0

- **setup:** serves modules from the runner's Go module proxy. With
  `module-proxy: auto`, a runner that sets `GO_MODULE_PROXY_URL`, or
  `moduleProxyURL` in the tool-cache bundle for job containers, is probed at
  `/readyz`; when it answers, `GOPROXY` is `<proxy>|<the job's GOPROXY>`, so a
  proxy error falls through to the job's own list, and modules stay out of the
  GitHub cache.

## v1.4.0

- **build-record** (new): exports Docker build records to the artifact
  gateway.

## v1.3.1

- **artifact-consumer.yml** (new): a reusable workflow that validates a
  consumer's artifact setup.

## v1.3.0

- **upload-artifact, download-artifact, artifact-setup** (new): workflow
  artifacts stored in SeaweedFS through an OIDC-authenticated gateway, keeping
  the artifact retention policy, with receipt downloads bounded.

## v1.2.0

- **setup:** job containers find the remote Go build cache through the
  versioned runner tool-cache bundle. Explicit `github` or `off` selection and
  read-only authorization still apply; a malformed bundle fails clearly.
- **CI:** Linux contracts run on the ARC runner pool; hosted macOS contracts
  run only with `MACOS_CI=on`.

## v1.1.0

- **setup:** uses the runner's shared remote build cache when it provides one.
  A runner that sets `GOCACHEPROG_REMOTE_URL` and puts a `gocacheprog` plugin on
  PATH gets `GOCACHEPROG` exported (`build-cache-backend: auto`, the default);
  `cache-mode: read-only` sets `GOCACHEPROG_READ_ONLY=true`, and uploads need
  `id-token: write`. The GitHub cache then keeps only the module cache, keyed by
  workload, manifests, OS and arch. Without both runner signals, or with
  `build-cache-backend: github`, behaviour and keys are unchanged.

## v1.0.1

- **setup:** a read-write restore reports its matched key and the restored
  metric; v1.0.0 restored the cache but reported a miss. Cached contents and
  keys are unchanged.

## v1.0.0

- **setup** (new): the shared Go toolchain and cache policy for Linux and macOS
  consumers: pinned official setup-go and cache actions, keys from the resolved
  compiler and workload, a fresh save per run attempt, post-job pruning of the
  working set, `read-only` and `off` modes, and cache measurements. Runner
  2.338.0 or later.
