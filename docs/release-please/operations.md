# Operations

The commands below write `<owner>/<repo>` for the repository,
`release-please.yml` for the release workflow and `release-pr.yml` for the
release PR workflow; substitute the consumer's.

## Release workflow runs

Every push to main runs the release workflow. Its `release-please` job
(`command: release`) creates the releases every merged release PR describes, one
run's job at a time and none cancelled (`concurrency: release-please-tags`,
`queue: max`), so once it ends every release PR merged before the push is tagged
and the push's `ci` can start. Its log shows
`release PR #<N>: GitHub shows it merged as <sha>` when the push merged one,
then release-please's own lines.

Once the push's run has finished, whatever it concluded, the release PR workflow
(`on: workflow_run`) opens the release PR or rebuilds it on main's head
(`always-update`, [go.work.sum](releasing.md#goworksum)), one run at a time
(`concurrency: release-please-pr`): a newer push's pending run replaces an older
one's, so the last push writes the release PR last. Until it has, the release PR
check refuses the release PR as built from an earlier head. Its log starts with
`Running release-please version:` and
`first-parent: history at <sha> (origin/main), N branch commits mapped to their merges`;
then release-please logs each path it considers and the plugins it runs
(`running plugin: FirstParentPlugin`, `FirstParentLinkedVersions`,
`GoWorkSumPlugin`, `Merge`). The history is read at main as GitHub has it when
the run starts; a merge that lands while the run is building keeps its branch
commits listed until the next run, which that merge's own push starts. When it
opened or updated the release PR, the step then checks the build:
`release PR: release-please--branches--main at <head> is release-please's build on <base>`.

On every push, `release-sums` follows `release-please`, whatever its result, and
checks the `go.work.sum` of each release commit the push brought or `release`
tagged ([go.work.sum](releasing.md#goworksum)). Its log ends
`go.work.sum at <sha> holds the N go.mod checksums its release of M modules requires`
for each, or `… nothing to check` after a push that released nothing, and
`go.work.sum: <sha> releases nothing: …` for a merge that carries in an earlier
release.

Where the workflow publishes to npm, `sdk-release`
(`command: select-publication`) selects the release tagged at the push's commit,
whichever run's `release` command created the tag ([Publication](releasing.md#publication)).
Its log says:

- `core: <sha> is tagged core/vX.Y.Z; publish follows the push's ci`, or
  `core: no release is tagged at <sha>; nothing to publish`;
- `core: core/vX.Y.Z, tagged at <sha> before the push's head, has no run of its own; unpublished fails naming it`
  for each release no run can publish, since npm provenance attests a run's own
  commit;
- `core: core/vX.Y.Z-…, tagged at <sha>, is a pre-release, and publication is stable-only; unpublished fails naming it`
  for a pre-release at the head, in the push or tagged by the run before it;
- `core: core/vX.Y.Z, tagged by this run at <sha> before the push, is run <id>'s to publish (<state>)`,
  or `… has no run that publishes it; unpublished fails naming it`, for a
  release the run's `release` command tagged at a commit an earlier push
  brought, or one that stands in the history a push created main with
  (`tagged at <sha> before the push's head`);
- `… after the push's head, is its own push's run's to publish` for a release
  tagged at a commit after the push's head; that push's run selects it.

For such a release, `sdk-release` reads that
commit's push runs of the workflow and their latest jobs from the Actions API.
The first of these states that holds of a run decides whether it publishes the
release:

1. **Its `publish` job succeeded**: publishes it.
2. **Its `release-please` job concluded other than success** (cancelled while it
   waited for `release-please-tags`, failed or skipped): does not.
3. **Its `release-sums` job failed**: does not, since `ci` and `publish` need it
   and a rerun fails it again.
4. **Its `sdk-release` job succeeded and its `Selected a release to publish`
   step did not**: does not. It read the tags before this run created the tag,
   and a rerun keeps its outputs.
5. **Queued or in progress**: publishes it; its `sdk-release` selects the tag,
   or selected it.
6. **Completed without a successful `publish`, whatever its conclusion**: does
   not. A run that failed before selecting the release ran its `published` job
   before the tag existed, so this run's `unpublished` is the only job that
   names it.

The release is refused when no run publishes it, when the commit has no push run
(it was not a push's head), and when the runs cannot be read: no token, an HTTP
error, a timeout or a malformed answer, the reason in the refusal. Then `ci`
runs on the push, the `publish` job publishes the selected release once the
push's `ci` has passed, and `unpublished` fails the run with an error for each
refused one, whatever else the run did. Last, whatever happened, `published`
(`command: check-published`) reads the remote's tags at the push's commit as
they are then: it logs
`core: no release is tagged at <sha>; nothing to publish`,
`core: core/vX.Y.Z at <sha> is published by this run`, or
`… is on the registry (this run's publish job <did what>)`, and otherwise fails
the run with
`core/vX.Y.Z at <sha> is not published: this run's publish job <did what>. Publish it with gh workflow run …`.

## Action step failures

- **`release-please: command takes release, release-pr, check-commits, check-config, check-release-sums, select-publication, check-published, not "<x>"`**,
  exit 2: fix `command`.
- **`<command> reads no <inputs>; remove it`** (or `them`): the step sets an
  input another command reads, often one copied from another step. Remove it; an
  empty value is fine.
- **`<command> needs <input>`**: an input it needs is empty after the action
  filled it from the run. `token` or `check-token` empty means the expression
  gave nothing (a secret unset with no `|| github.token`); `base` or `head` for
  `check-commits` means it is not running on a pull request event, so pass both;
  `publish-result` means the job does not list `publish` in `needs`; `workflow`
  means `GITHUB_WORKFLOW_REF` named no file, so pass it.
- **`<command> needs pushed, <before>..<after>, outside a push`**:
  `check-release-sums` or `select-publication` ran on another event, such as a
  `workflow_dispatch` of the release workflow. Gate the job on
  `github.event_name == 'push'`, or pass `pushed`.
- **`npm-registry mode must be auto or off`**: fix the input.
- **`::notice::The runner npm registry cache <url> is not ready (<reason>); packages download from the registry the job configures`**:
  the cache did not answer `/-/ping` within 3 seconds, and the install went to
  the job's own registry. Nothing failed. Check the cache's health if the notice
  repeats, or set `npm-registry: off`.
- **`npm ci in <dir> exited <status>`** or **`running npm ci in <dir>: …`**,
  exit 2: the install failed; npm's own output above says why. A registry it
  cannot reach, or a cache that answered the probe but not the install: rerun,
  or set `npm-registry: off` to install from the job's registry. `EINTEGRITY`:
  the registry served other bytes than the lockfile records; do not work around
  it. `npm: command not found` with `node-version` empty: the job has no npm on
  `PATH`, so set `node-version`.
- **A tool fails on syntax or an import with `node-version` empty**: the `node`
  on `PATH` is older than 22, release-please's floor. Set `node-version`, or put
  Node.js 22 or later first on `PATH`.
- **`GITHUB_OUTPUT line N is neither name=value nor name<<delimiter`** or
  **`<name>'s delimiter never closes`**, exit 2: a tool wrote step outputs the
  step cannot read, which is a bug in the action; report it with the job's log.
- **A later step of the job runs on another Node.js**: the action's
  `actions/setup-node` step put `node-version` on `PATH` for the rest of the
  job. Set up the Node.js the later steps need after the action, or give the
  action the same `node-version`.

## release and release-pr

- **A release PR workflow run that ended in `startup_failure`**, with no jobs
  and the annotation
  `Event 'workflow_run' is not allowed to trigger Actions workflows`: the
  Actions policy that governs the repository does not allow `workflow_run`.
  Allow the event again where the policy is set (the repository's, the
  organization's or the enterprise's Actions settings), then rerun a job of the
  push's release workflow run that only reads, such as `published`
  (`gh run rerun <run> --job <id> -R <owner>/<repo>`), so its run completes
  again and starts the release PR workflow.
- **`release-please failed: Error: GITHUB_TOKEN is not set`**: the step had no
  token for `run.mjs`; check `token` and the job's `permissions`.
- **`invalid Release-As version: "<value>". Expected a SemVer version …`**: a
  commit on main, or a branch commit of a merge there, carries a `Release-As`
  footer that is not a version alone, which `check-commits` fails on a pull
  request. Give the pull request that brought it a commit override stating its
  whole change, with the footer as `Release-As: 1.2.3` or without it, then
  rerun `release-pr` or push to main.
- **`… has no entry with its header; its branch commits stay listed`**:
  release-please listed the merge, but none of its entries carries the header
  the plugin parsed from the merge's message, so the plugin kept the branch
  commits rather than risk dropping their change. Look at how release-please
  read that merge's message in the dry run.
- **`first-parent: release paths … set different changelog-sections; set one for all of them`**:
  give every path the same `changelog-sections`, or none.
- **A module released for a change its pull request made elsewhere** (a
  sub-module bumped, or listed as breaking, for the core's change): in that
  module's path the merge subject stayed a floor. Either a branch commit
  touching the module is unparseable, or the subject claims a type or `!` that
  no branch commit carries. Run the dry run and check the merge's branch commits
  with `git log --format='%h %s' <merge>^1..<merge>^2 -- <path>`; mark the
  breaking branch commit itself (`feat(…)!:` or a `BREAKING CHANGE:` footer), or
  edit the release PR.
- **`first-parent: no release path has these commits; each merge counts at least as its subject`**:
  release-please handed `processCommits` commits that match no path from
  `preconfigure`, so a release-please upgrade changed how the manifest calls
  plugins. Versions are safe but can be too high; the action needs a fix in
  `plugin.mjs` and its tests, so report it.
- **`… counts as feat, from … ; its subject's type is lower than its change's`**:
  a merge subject understates its branch (`fix(…)` over a `feat` commit). The
  release is right; the release PR lists the entry under the raised type with
  the merge's subject. Word future merge subjects by the change's highest type.
- **`<config> on main names no first-parent plugin; adding it`**: the default
  branch's config doesn't list `first-parent`. The notes are still first-parent;
  restore the entry so `release-please-action` keeps refusing the config.
  `check-config` fails on the same.
- **`<config> on main names no go-work-sum plugin; adding it`**: the config
  doesn't list `go-work-sum`. The release PR still carries the `go.work.sum`
  lines; restore the entry.
- **A change listed twice in the release PR**: release-please can't parse the
  merge commit's message (a subject that is not conventional, or a body line it
  cannot indent: [What release-please cannot
  read](release-notes.md#what-release-please-cannot-read)), so its branch commits stayed listed
  (by design, rather than dropping the change). Edit the release PR, and land
  future pull requests with a conventional merge subject and a message
  release-please can read.
- **A change missing from the release PR**: run the dry run and look for the
  change's merge commit in its output. A merge whose message release-please
  can't parse lists its branch commits instead; one whose diff touches no
  release path counts toward no release.
- **`… is a shallow clone; first-parent needs the whole history (fetch-depth: 0)`**:
  the release PR workflow's checkout must keep `fetch-depth: 0`, and a local dry
  run needs a full clone.
- **`… is listed, but no entry of it is its header; its branch commits stay listed`**:
  release-please parsed entries from the merge's message, but none from its
  first line, and more than one besides trailers, so the plugin can't tell which
  entry stands for the change. Give future merges a conventional subject.
- **`the checkout at … keeps the credentials actions/checkout persists, …`**:
  the job's checkout of `path` ran without `persist-credentials: false`. Set it
  on that `actions/checkout` step. A later step that pushes or fetches with git
  gets its own token.
- **`git fetch` fails** in `release-pr`: the runner fetches the default branch
  with `token`, and the build check with `check-token`, so each needs
  `contents: read` on the repository. `could not read Username` means `origin`
  isn't at `GITHUB_SERVER_URL`; `Permission denied (publickey)` means checkout
  was given an `ssh-key`, which makes `origin` an SSH URL: check out without it.
- **`Unknown plugin type: first-parent`** (or `go-work-sum`): something ran the
  stock release-please, or `release-please-action`, against this config. Run it
  through this action.
- **`go-work-sum: … release in separate pull requests; the plugin needs one release pull request for every module`**:
  the config sets `separate-pull-requests`, globally or for those paths, or
  lists one package without setting it to `false`. Set it to `false`.
- **`waiting for the release PR <sha> merges: GitHub does not show pull request #<N> merged after 120 s. …`**
  failing the `release-please` job: the push merged release PR #<N>, but GitHub
  had not marked it merged within `merged-wait`, so the job created no releases
  and the push's `ci` did not run. Read
  `gh pr view <N> -R <owner>/<repo> --json state,mergeCommit`; once it shows the
  release PR merged as `<sha>`, rerun the run's failed jobs
  (`gh run rerun <run> -R <owner>/<repo> --failed`). If it never does, follow
  [Release PR left unmerged](#release-pr-left-unmerged). A release PR
  `release-merge` replaced loses its labels, and a rerun of the job does not
  wait for it.
- **A release PR proposing versions that were just released**: a release PR
  workflow run of an earlier push was still building when a later push's
  `release-please` job tagged the release. Close that PR; the next push's run
  builds the right one.
- **`release PR body does not read back: … would be lost or changed; see docs/release-please/release-notes.md in the release-please action`**:
  a release's notes hold text that reads as a section boundary of the body (a
  line `</details>` followed by a `<details><summary>…</summary>` line). Find
  the commit whose message carries it in the dry run, and reword the release
  PR's notes; the job writes no body that would drop a release ([Release PR
  body](release-notes.md#release-pr-body)).
- **`release PR body: section … has no </details> line before the next section`**:
  the merged release PR's body was edited by hand and lost a closing line.
  Restore it, put the `autorelease: pending` label back if the job moved it, and
  rerun the `release-please` job. When editing a release PR's body, keep its
  `---` and `<details>` lines.
- **A module whose release PR merged but has no tag or GitHub release**: check
  the `release-please` job's log for
  `Pull request contains releases, but not for component: <path>`. The merged
  body did not read back with that release; fix the body, set the PR's label
  back to `autorelease: pending` and rerun the job. Existing tags are reported
  as duplicates and kept.
- **`<merge> (<subject>) is missing what release-please cannot read of its branch commit <sha> (<subject>): …`**
  in `release-pr`'s log: that merge's entry in the release PR lacks the commit's
  type, `BREAKING CHANGE` notes or references. Before the release PR merges, add
  to the merged pull request's description a commit override that states its
  whole change, then rerun `release-pr` (or push to main); the plugin then reads
  the override and the warning goes. After the release, repair the changelog by
  hand ([Commit messages](release-notes.md#commit-messages)).
- **GitHub rate limits (403 `API rate limit exceeded`)**: release-please makes a
  few hundred REST calls a run, on the token's account. Rerun the job once the
  limit resets.

## go.work.sum checks

- **`release PR's merge does not hold in go.work.sum the go.mod checksums its release requires`**
  from the release PR check: main changed a released module's `go.mod` after the
  release PR was last built, or the PR was built by a runner without
  `go-work-sum` or edited by hand. Wait for the release PR workflow run of
  main's latest push to rebuild the PR (or rerun it), then run the check again;
  never edit the PR's `go.work.sum`. If that run finished and its log says
  `PR … remained the same`, the config on main has lost `always-update`: restore
  it, then rerun the release PR workflow.
- **`release PR releases nothing`** from the release PR check: the branch's
  merge changes no version in the manifest, so it is already merged or not a
  release PR. Find the open release PR with
  `gh pr list -R <owner>/<repo> --head release-please--branches--main`.
- **`check-release-sums failed: fetching release-please--branches--main from origin: no such branch`**:
  no release PR is open, so there is nothing to merge.
  **`fetching … : <git error>`**: the remote is unreachable or needs
  credentials; fix the clone's `origin` and rerun.
- **`go.work.sum at <sha> does not hold the go.mod checksums its release requires`**
  from the `release-sums` job: the release PR was merged behind a push that
  changed a released module's `go.mod`. The tags are right and stay. Commit the
  change the job prints (`-` lines out, `+` lines in) to main's `go.work.sum` in
  a `chore` pull request, which releases nothing; until it lands, every
  workspace build fails with
  `verifying <module>@<version>/go.mod: checksum mismatch`, and `ci` did not run
  on the release commit. The fix's own push then runs CI.
- **`go.work: use <dir> has no go.mod`**, **`… is outside the repository`**,
  **`<file>:<line>: …`** or
  **`conflicting replacements for …; replace it in go.work`** from `release-pr`,
  the release PR check or `release-sums`: the workspace as the release leaves it
  is one the go command refuses as well. Fix `go.work` or the named `go.mod` on
  main (for a conflict, replace the module in `go.work`), then rerun.
- **`the push's before commit <sha> is not in the history; check each release commit with --release-commit`**
  from `release-sums`: the push rewrote main's history (a force push), so the
  check cannot list the commits it brought. From a full clone, find the release
  commits with
  `git log --first-parent --format=%H <sha>.. -- .release-please-manifest.json`
  against the last commit you trust, and run
  `check-release-sums.mjs --release-commit <commit>` for each ([Local
  commands](interfaces.md#local-commands)).
- **`verifying <module>@<version>/go.mod: checksum mismatch` after a release**,
  with `go.work.sum` named as the file: as above, if `release-sums` did not run.
  Deleting the line and running `go list -m all` in the workspace writes the
  tag's checksum after checking it against sum.golang.org.
- **A build after a release still changes `go.work.sum`**: the go command needed
  a line the plugin did not write. Compare the line with the release PR's diff:
  a version the workspace requires that the release did not tag (a requirement
  raised by hand) comes from its own pull request, which commits the line; one
  the release tagged means `go-work-sum` missed a `go.mod`, so check that the
  file's directory is in `go.work`'s `use` list and that the release PR changed
  it.

## Release PR check and merge

- **`release PR built from <X>, main is at <Y>; wait for release-pr to rebuild it`**
  from the release PR check or `release-merge`: main moved after the release PR
  was built. The release PR workflow rebuilds it once the release workflow run
  of main's newest push has finished: check that run
  (`gh run list -R <owner>/<repo> -w release-please.yml -b main -L 1`), then the
  release PR workflow run after it
  (`gh run list -R <owner>/<repo> -w release-pr.yml -L 1`), and rerun the check
  once the branch has moved. A release PR workflow run that failed leaves the
  release PR stale until the next push, or a rerun of that run.
- **`release PR is not release-please's build: …`** from the release PR check or
  `release-merge`, or failing a `release-pr` step: the branch is not a chain of
  release-please's commits on main (main merged into it, a commit pushed,
  amended or edited on GitHub by hand, or nothing main lacks). Rerun the latest
  release PR workflow run, which force-updates the branch, or push to main;
  never merge such a branch.
- **`<sha> authored by <x>, where release-please's commits are authored by <y> (<source>)`**
  on the commits of every `release-pr` run, `<source>` saying where `<y>` came
  from (`RELEASE_PLEASE_AUTHOR in the environment`, which the action sets from
  `release-please-author`; the repository variable; or the default): the token
  that run uses belongs to another account than `RELEASE_PLEASE_AUTHOR` names (a
  `RELEASE_PLEASE_TOKEN` secret set or changed without the variable). Locally,
  unset a stray `RELEASE_PLEASE_AUTHOR` in the shell, which overrides the
  variable. Read the account from the latest run's commit
  (`gh api repos/<owner>/<repo>/commits/<sha> -q .author.login`), confirm it is
  the secret's, then set the variable
  (`gh variable set RELEASE_PLEASE_AUTHOR -R <owner>/<repo> -b '<login>'`) and
  rerun that run.
- **`<sha> committed by <x>, where GitHub commits release-please's itself, as web-flow`**
  or
  **`<sha>'s signature is not one GitHub verified (…), where GitHub signs release-please's commits`**
  on every run's commits: GitHub neither commits nor signs the commits the
  secret's token makes. GitHub documents that signing for API requests
  authenticated as a GitHub App or bot; use a GitHub App installation token
  ([Security](security.md)).
- **`check-release-sums failed: GET …/commits/<sha>: HTTP <status>`** or
  **`reading the RELEASE_PLEASE_AUTHOR repository variable, which needs a token that can …`**:
  the check could not read GitHub's answer, so it refuses. A 401 or 404 for the
  variable locally means `GITHUB_TOKEN` is unset or cannot read it
  (`gh auth status`; `make release-pr-check` passes `gh auth token`'s); a 403 is
  a rate limit or a token without `contents: read`; a 5xx or a timeout is
  GitHub's, so rerun.
- **`reading <owner>/<repo>'s default branch (--branch names it instead): GET …: HTTP <status>`**
  from the release PR check or `release-merge` run without `--branch`: the
  check could not read the repository from GitHub's API, so it refuses. A 404 is
  a repository name that is wrong (`--repo`, or `GITHUB_REPOSITORY` in a
  workflow) or a token that cannot see a private repository; a 5xx or a timeout
  is GitHub's, so rerun. `GitHub answered with default_branch …` in place of the
  request is an answer that names no branch: check that `GITHUB_API_URL` is
  GitHub's API and not a proxy's page. Passing `--branch <branch>` skips the
  read.
- **`no open release PR from release-please--branches--main into main`** or
  **`<n> open release PRs …`** from `release-merge`: there is nothing to merge
  yet, or a release PR was reopened beside the one release-please keeps. Check
  `gh pr list -R <owner>/<repo> -H release-please--branches--main`; close the
  extra one and run it again.
- **`release PR #<N> lacks 'autorelease: pending', which release-please finds a merged release PR by: merged, it would never be tagged`**
  from `release-merge`: the label was removed, and release-please would never
  tag the merge. Add it back with the command the error prints and run it again;
  never merge the release PR without it.
- **`release PR #<N>'s head on GitHub is <X>, not <Y>, the head the check read from origin; run it again`**
  from `release-merge`: the release PR workflow rebuilt the release PR between
  the check's fetch and its read of the pull request. Nothing was merged; run it
  again once that run has finished.
- **`error: release PR #<N> is still to be rebuilt: <workflow> run <id> (<status>, <url>), …`**
  (`Error 1` from `make release-merge`, dry run or not): a release PR workflow
  run, or a release workflow run of a push to main, has yet to complete, and the
  release PR workflow run it leads to would move the release branch as the merge
  lands. Nothing merged. Wait for the runs it names
  (`gh run watch <id> -R <owner>/<repo>`) and the release PR workflow run after
  them, then run it again. A run stuck `queued` or `waiting` holds every merge:
  let it finish or cancel it (`gh run cancel <id> -R <owner>/<repo>`).
- **`staged release PR #<N>'s merge <M> on release-merge/<N>, where CI runs on it`**,
  then **`waiting for CI on <M>: …`**: the merge is staged and the tool waits for
  CI on it, up to `--ci-wait`. Stopping it (Ctrl-C) leaves the merge staged;
  running it again takes the same merge
  (`release PR #<N>'s merge <M> is staged on release-merge/<N>`) and waits on.
- **`error: CI failed on <M>: …`** (`Error 1` from `make release-merge`):
  nothing merged, and the merge stays staged on `release-merge/<N>`. Open the run
  or check it links. If the code is wrong, fix it on main; the release PR is
  rebuilt on the fix, and the next run stages a new merge in place of this one.
  If it is not (a runner lost, a test that fails now and then), rerun the failed
  jobs (`gh run rerun <id> -R <owner>/<repo> --failed`): a run's latest attempt
  is the one that counts. Then run it again; it lands the same merge once CI
  passes.
- **`error: CI has not passed on <M>, staged on release-merge/<N>, after <s> s: <state>. …`**
  (`Error 1`): CI was still running, or had not started, when `--ci-wait` ran
  out. Run it again to keep waiting on the same merge. With
  `no run of ci.yml on <M> says anything yet`, the CI workflow did not run on
  the staging push (`gh run list -R <owner>/<repo> -b release-merge/<N>` lists
  nothing): it lacks `on: push: branches: ['release-merge/**']`, its file has
  another name (pass `--ci-workflow`), or its run was cancelled. With
  `'<check>' has not reported on <M>`, a check main requires comes from no job
  that ran on the push: a job its rules name by another name than the run
  shows, or a job the push skips.
- **`deleting: …`**, then
  **`error: <M>, staged on release-merge/<N>, is not the merge to release any more: main is at <X>, not <T>`**
  or **`… release-please--branches--main is at <X>, not <H>`** (`Error 1`): main
  or the release branch moved while the tool waited, so the staged merge would
  land under another push or release a stale head, and the tool deleted its
  branch. Wait for the release PR workflow run after the push
  (`gh run list -R <owner>/<repo> -w release-pr.yml -L 1`), then run
  `make release-merge` again. With **`… release-merge/<N> is at <X>, not <M>`**
  and no deletion, another run of the tool restaged it: let that one finish.
- **`warning: deleting release-merge/<N>, which stages the stale merge <M>, exited <status>; the next run replaces it`**:
  the remote refused the deletion; read git's message above it. The next
  staging push replaces the branch, or
  `git push origin :refs/heads/release-merge/<N>` deletes it.
- **`release PR #<N> is merged, so the merge release-merge/<N> stages for it lands nowhere`**
  (or `closed`, or `gone`), then `deleting: …`: a run that stopped short of
  landing left the branch, and its release PR is no longer open, so the tool
  deleted it. Nothing is left to do.
  **`warning: deleting release-merge/<N> exited <status>; the next run tries again`**
  or **`warning: reading release PR #<N>, whose merge release-merge/<N> stages: …; it stays`**:
  read git's or GitHub's message; the next run tries again.
- **Releasing without CI**: `make release-merge RELEASE_MERGE_SKIP_CI=1` stages
  nothing and pushes the merge straight to main, printing
  `warning: merging without CI (--skip-ci-check): …`. A main whose rules require
  status checks refuses that push
  (`GH013 … Required status check "<check>" is expected`) unless the merger may
  bypass them. The tags it leads to can't be taken back, so read CI's failure
  first.
- **`release-merge failed: reading the status checks main requires: GET …: HTTP <status>`**
  (`Error 2`): nothing staged or merged. A 403 or 404 is a token that cannot
  read the repository's rules or branch (`gh auth status`); a 5xx is GitHub's
  own, so run it again.
- **`release-merge failed: reading CI's state on the staged merge <M>: GET …: HTTP <status>`**
  (`Error 2`): the merge stays staged. A 403 is a token without `actions: read`,
  `checks: read` or `statuses: read` (`gh auth status`); fix it and run it
  again. GitHub's own failures (a 5xx, a timeout) are read again while the tool
  waits, and end here only as the wait's last state.
- **`release-merge failed: reading the workflow runs that would rebuild release PR #<N>: GET …: HTTP <status>; nothing merged`**
  (`Error 2`): the Actions API refused; a 403 or 404 is a token without
  `actions: read` (`gh auth status`), or a `--release-workflow` or
  `--release-pr-workflow` that names no workflow of the repository; a 5xx is
  GitHub's own, so run it again.
- **`error: GitHub refused staging the merge: …`** or
  **`error: GitHub refused the merge's push: main is at <X>, not <Y>, the main the check read`**
  or
  **`… release-please--branches--main is at <X>, not <Y>, the head the check passed`**
  (`Error 1`): another push moved that ref between the check and the push, and
  the remote refused the whole push, so nothing was staged or merged and the
  release PR is open as it was. With **`… release-merge/<N> is at <X>, not <Y>`**,
  another run of the tool staged a merge meanwhile: let that one finish. A push to main has made the release PR stale: wait for
  the release PR workflow run after it
  (`gh run list -R <owner>/<repo> -w release-pr.yml -L 1`), then run
  `make release-merge` again. A rebuild of the release PR means a release PR
  workflow run was finishing: wait for it, then run it again.
- **`error: GitHub refused staging the merge: git push exited <status>, and every ref is where the check read it`**
  or **`error: GitHub refused the merge's push: …`** with the same ending
  (`Error 1`): git could not push at all (credentials without push access to
  `release-merge/**` or main, the network, a server-side rule, such as a
  required check the staged merge lacks); read git's own message above it, fix
  that, and run it again.
- **`release-merge failed: reading origin's refs after pushing release PR #<N>'s merge <M> (git push exited <status>): …`**
  (`Error 2`): the remote stopped answering after the push, so whether it merged
  is unknown. Once it answers, `git ls-remote origin refs/heads/main` at `<M>`
  means the merge landed (then read
  `gh pr view <N> -R <owner>/<repo> --json state,mergeCommit` as for the wait
  below); anything else means nothing merged, and the release PR is open as it
  was.
- **`release-merge failed: making the merge commit of <head> onto <main> as you: …`**
  (`Error 2`): git has no identity to make the merge as, and nothing merged. Set
  `user.name` and `user.email` in the clone or globally;
  `git var GIT_COMMITTER_IDENT` in the clone prints the identity or fails the
  same way. With `user.useConfigOnly` unset, git makes one up from the host's
  name, which some hosts' names allow and others' do not.
- **`release-merge failed: making the signed merge commit of <head> onto <main>: …`**
  (`Error 2`): git could not sign the merge with the key the clone's config
  names, and nothing merged. Read git's message: no `user.signingkey`, an SSH
  key without `gpg.format ssh`, a key file missing or locked, or no GPG agent.
  `git commit-tree -S HEAD^{tree} -m test` in the clone signs or fails the same
  way; fix it and run it again.
- **`release-merge failed: pushed release PR #<N>'s merge <M> onto <main>, but GitHub does not show pull request #<N> merged after <s> s`**
  (`Error 2`): main is at the merge, but GitHub has neither marked the release
  PR merged nor shown it closed, or open at another head, for `--settle-wait`.
  Read `gh pr view <N> -R <owner>/<repo> --json state,mergeCommit,headRefOid`.
  Once it shows the release PR merged as `<M>`, nothing is left to do, though
  the `release-please` job of the push may have failed waiting for it ([release
  and release-pr](#release-and-release-pr)). Otherwise follow [Release PR left
  unmerged](#release-pr-left-unmerged). With `; the last read failed: …` after
  it, GitHub's API was failing at the end of the wait; read the pull request
  once it answers.
- **`release-merge failed: pushed release PR #<N>'s merge <M> onto <main>, but GitHub shows it merged as <X>`**
  (`Error 2`): GitHub names another merge of the release PR than the one pushed,
  which only another merge of it in the same seconds explains. Treat the release
  as unchecked before anything else merges: `git fetch origin main`, read
  `git log --first-parent -3 origin/main`, and run
  `check-release-sums.mjs --release-commit <X>`.
- **`main moved on to <X> after the merge <M> landed`** from `release-merge`:
  another push landed on main just after the merge. The merge is on main, and
  the tool goes on to wait for GitHub to show the release PR merged as it.
  Should GitHub leave the release PR unmerged, the tool lands nothing onto the
  later push and stops ([Release PR left unmerged](#release-pr-left-unmerged)).
- **`GitHub has shown release PR #<N> closed unmerged for <s> s since its merge <M> landed on main; GitHub reopens no pull request whose head is in main, so a new release PR takes its place`**,
  then `moving its branch: …`,
  `opened release PR #<P> from release-please--branches--main at <H>, with #<N>'s title, description and labels`,
  `staging: …`, `staged release PR #<P>'s merge <L> on release-merge/<P>, where CI runs on it`,
  `CI passed on <L>: …`, `merging: …` and
  `merged release PR #<P> as <L> onto <M>, in place of release PR #<N>` (exit
  0): GitHub closed the release PR unmerged as its merge landed, because
  something deleted the release branch before GitHub took in the push to main,
  and the tool landed the release under release PR #<P>, which carries #<N>'s
  notes and labels. release-please tags `<L>`, whose tree is `<M>`'s. Nothing is
  left to do; #<N> stays closed without its labels.
  **`warning: removing '<label>' from #<N>: …`** before the last line: remove it
  with the command the warning prints, or the `release-please` job of `<M>` may
  wait for #<N> until `merged-wait` and fail.
- **`GitHub has shown release PR #<N> at <X>, not <head>, for <s> s since its merge <M> landed on main: release-please--branches--main moved as the merge landed; merging that head, which holds the merge's tree, onto <M>`**,
  then `staging: …`, `staged release PR #<N>'s merge <L> on release-merge/<N>, where CI runs on it`,
  `CI passed on <L>: …`, `merging: …` and `merged release PR #<N> as <L> onto <M>` (exit 0): a
  rebuild of the release PR landed with the merge's push, and GitHub's pull
  request followed it. The rebuild, made on the main the check read, releases
  what `<M>` does, so the tool merged it onto `<M>`, and release-please tags
  `<L>`. Nothing is left to do.

## Release PR left unmerged

`make release-merge` exits 2 with an error that names a merge `<M>` on main and
ends `follow "Release PR left unmerged" in docs/release-please/operations.md`,
or GitHub does not show the release PR merged after the wait above. The release
is on main, but GitHub shows no release PR merged as a commit with `<M>`'s tree,
so release-please has not tagged it, and the `release-please` job of `<M>` may
fail waiting.

Merge nothing else, and first stop the release PR workflow from rebuilding the
release PR: once the release workflow run of `<M>` completes, a release PR
workflow run builds a release PR on `<M>`, which reads `<M>`'s untagged versions
in the manifest as released and proposes the next ones under other notes.
`gh workflow disable release-pr.yml -R <owner>/<repo>` stops it;
`gh workflow enable release-pr.yml -R <owner>/<repo>` once the release is
tagged, or once main does not hold `<M>`'s release. Then read
`git ls-remote origin refs/heads/main refs/heads/release-please--branches--main`,
`gh pr list -R <owner>/<repo> -H release-please--branches--main --state all -L 3 --json number,state,mergeCommit,headRefOid`,
and `gh run list -R <owner>/<repo> -w release-pr.yml -L 3`:

- **A release PR shows merged as a commit on main with `<M>`'s tree**: nothing
  is left to do but enabling the release PR workflow again.
- **main is still at `<M>`, no release PR workflow run has completed since `<M>`
  landed, and release PR #<N> is closed, or open at the head `<head>` the tool
  merged**: #<N>'s title and description are still those of the build the check
  passed, so land the release as the tool does, from a clone with `origin`
  fetched.
  1. Make a head main lacks, with `<M>`'s tree, on `<head>`:
     `h=$(git commit-tree -S -p <head> -m '<title>' '<M>^{tree}')`.
  2. Push it as the release branch, holding main:
     `git push --atomic --force-with-lease=refs/heads/main:<M> --force-with-lease=refs/heads/release-please--branches--main:<tip> origin <M>:refs/heads/main $h:refs/heads/release-please--branches--main`,
     with `<tip>` the branch's commit, or nothing after the colon when the
     branch is gone. An open #<N> now shows `$h`.
  3. For a closed one, open its replacement,
     `gh pr view <N> -R <owner>/<repo> --json body -q .body > body.md`, then
     `gh pr create -R <owner>/<repo> -H release-please--branches--main -B main -t '<title>' -F body.md -l 'autorelease: pending'`,
     and take the label off #<N>,
     `gh pr edit <N> -R <owner>/<repo> --remove-label 'autorelease: pending'`.
  4. Merge the open one, `<P>`:
     `m=$(git commit-tree -S -p <M> -p $h -m '<title> (#<P>)' '<M>^{tree}')`;
     stage it, `git push origin $m:refs/heads/release-merge/<P>`, and wait for
     CI to pass on it (`gh run list -R <owner>/<repo> -b release-merge/<P>`);
     then
     `git push --atomic --force-with-lease=refs/heads/main:<M> --force-with-lease=refs/heads/release-please--branches--main:$h --force-with-lease=refs/heads/release-merge/<P>:$m origin $m:refs/heads/main $h:refs/heads/release-please--branches--main :refs/heads/release-merge/<P>`,
     and read `gh pr view <P> -R <owner>/<repo> --json state,mergeCommit` until
     it shows the release PR merged as `$m`. A merged `<P>` may still need the
     `release-please` job of `<M>` rerun.
- **Otherwise** (main has moved past `<M>`, a release PR workflow run has
  rebuilt the release PR since `<M>` landed, or #<N> follows a head with another
  tree): a merge on main's head would release another push's commits, or the
  release PR's description would not describe `<M>`'s release. Close any release
  PR opened since `<M>`, enable the release PR workflow again, revert `<M>` on
  main in a pull request (`git revert -m 1 <M>`), and once the release PR
  workflow has rebuilt the release PR, run `make release-merge` again.

Then report the case in an issue on ashtonian/go-ci-actions, with the tool's
output.

## Publication failures

- **`select-publication failed: the push's before commit <sha> is not in the history; publish each core release the push brought from its tag (docs/release-please.md, "Publication")`**
  from `sdk-release`: the push rewrote main's history (a force push). List the
  release commits as for `release-sums` ([go.work.sum
  checks](#goworksum-checks)), and publish each release with
  `gh workflow run release-please.yml -R <owner>/<repo> --ref core/vX.Y.Z -f tag=core/vX.Y.Z -f publish=true`.
- **`core/vX.Y.Z is not published: npm provenance attests a run's own commit, and this push brought <sha> before its head <head>, so no run publishes it. Publish it with gh workflow run …`**
  in an `unpublished` error: two release commits reached main in one push. Run
  the dispatch the line names.
- **`core/vX.Y.Z is not known to be published: it is tagged at <sha>, in the history this push created the branch with, and …`**
  in an `unpublished` error: the push created main, and no run on that commit is
  known to have published the release main's manifest names. If the registry
  holds the version, nothing is missing and the next push's run doesn't ask
  again. If it lacks it, run the dispatch the line names.
- **`core/vX.Y.Z is not published: this run's release-please job tagged it at <sha>, which an earlier push brought, and …`**
  in an `unpublished` error: the rest of the line says why no run on that commit
  publishes it. For `no push run of <workflow> on it publishes it (run <id>: …)`
  or `it has no push run of <workflow>`, publish it with the dispatch the line
  names. For `its runs of <workflow> could not be read (…)`: `HTTP 403` or
  `no GITHUB_TOKEN to read the Actions API with` means the job lost
  `actions: read` or its token; `HTTP 404` means `workflow` names no workflow of
  the repository; `HTTP 5xx` or a `TimeoutError` means the API was down. Open
  the commit's runs
  (`gh run list -R <owner>/<repo> -w release-please.yml -c <sha>`): one that is
  queued, in progress or has published needs nothing, otherwise dispatch as the
  line says.
- **`core/vX.Y.Z-… is not published: publication is stable-only, and core/vX.Y.Z-… at <sha> is a pre-release`**:
  a pre-release was tagged on main. Delete its tag and GitHub release, or
  release a stable version.
- **`core/vX.Y.Z at <sha> is not published: this run's publish job …`** from
  `published`: the release tagged at the push's commit is not on the registry.
  `failed`, or `was skipped` after a failed `ci` or `sdk-release`: rerun the
  run's failed jobs. `was skipped` after a failed `release-sums`, or after an
  `sdk-release` that logged `nothing to publish` (another push's
  `release-please` job tagged the commit later), and `was cancelled`: run the
  dispatch the line names. Just after a dispatch published it, the registry may
  not serve the version document yet; rerun `published` a few minutes later.
- **`core/vX.Y.Z at <sha> is not known to be published: …, and the registry could not be read (…)`**:
  the registry did not answer, answered other than 2xx or 404, or answered for
  another package or version. Check `registry` and `package`, then rerun the job
  once it answers.
- **`check-published failed: …`** from `published`, exit 2: `git ls-remote`
  could not read the remote's tags (GitHub unreachable, or the repository not
  public), arguments it refuses (`--commit takes a full commit SHA`,
  `--workflow takes a workflow's file name`), or a commit tagged twice (delete
  the tag release-please did not create). Rerun the job once fixed.
- **`select-publication failed: <sha> is tagged core/vA and core/vB: a release commit releases one version of core`**
  from `sdk-release`: a tag was created by hand on a release commit. Delete the
  tag release-please did not create (`gh release list`, and its log), then rerun
  the failed jobs.

## check-config findings

`check-config` prints each finding as an error annotation titled
`release-please config` and ends
`<config>: N findings; fix them before the next release` (exit 1), or
`<config>: N packages, N extra files, N linked groups and N go.mod files hold; a feature in every package builds one release PR`.
`check-config failed: …` (exit 2) means it could not run: `path` is not in a git
work tree, or `git` failed reading it.

- **`… does not exist`**, **`reading <config> and <manifest>: …`** or
  **`release-please refuses <config>: …`**: the files are missing or are not
  JSON release-please accepts; check `config-file` and `manifest-file` against
  the checkout.
- **`names no first-parent plugin`**, **`does not set always-update`**,
  **`sets ignore-pull-request-overrides`**,
  **`releases its packages in separate pull requests`**: set what
  [release-please configuration](configuration.md#release-please-configuration) lists.
- **`release-please refuses <dir>'s extra files: …`**: release-please cannot
  build the package's extra-file updates, for a path outside the repository
  (`illegal pathing characters in path`) or an unknown `type`; fix the entry.
- **`<dir>'s extra-files glob <glob> matches no tracked file`**: write the glob
  from the root, as the finding shows, or remove it.
- **`<file>, an extra file of <dir>, holds no version a release would move`** or
  **`… release-please cannot update it: …`**: the structured file lacks the
  field its `jsonpath` or `xpath` names, or does not parse.
- **`tags <path>'s releases <tag>, not <path>/v1.2.3, its Go module tag`**: set
  `include-component-in-tag`, `tag-separator: "/"`, `include-v-in-tag` and the
  package's `component` (its path) so release-please's tag is the Go module's.
- **`<path> has no version in <manifest>`**: list the package in the manifest at
  the version its extra files pin.
- **`<file>, an extra file of <dir>, has no x-release-please marker around a version`**,
  **`<file>:<line> is marked but pins no …`**,
  **`<file>:<line>: a release rewrites more of the line than …`**,
  **`<file>: a release changes its line count`** or
  **`<file>:<line> pins <dir>'s v<version> outside the x-release-please markers`**:
  fix the markers so each wraps the pin alone. `x-release-please-version` on the
  line of a full version; `x-release-please-major`, `-minor` or `-patch` on the
  line of one number; a `<!-- x-release-please-start-version -->` …
  `<!-- x-release-please-end -->` block around Markdown pins.
- **`the <group> group's members are at different versions`** or
  **`… have no version in the manifest`**: set every member to the group's
  version in the manifest, in the same pull request that moves their pins.
- **`the <group> group's <component> is no package's component`**: give the
  package the group means that `component`, or correct the group's list. A
  package tagged without a component (`include-component-in-tag: false`, a root
  module) is a member only by the `component` it sets; the finding names such a
  package that sets none ([A root module in a linked
  group](configuration.md#a-root-module-in-a-linked-group)).
- **`<go.mod> (now|after a release) requires <module> <v>, below the <w> that <tree>/go.mod requires, the working tree it replaces <module> with`**:
  raise the requirement, mark it `x-release-please-version`, and list the file
  in that module's `extra-files`.
- **`a feature in every package builds N release PRs, not one`**,
  **`releases none of …`**,
  **`the <group> group releases at … not one version`** or
  **`the release PR writes <path> … to <manifest>, not its release …`**: the
  release-please configuration does not release the packages together; read the
  config against [release-please configuration](configuration.md#release-please-configuration).

## Commit message check

The pull request check (`check-commits`) runs on each pull request event
`opened`, `synchronize`, `reopened` and `edited`, apart from the pull request
CI: it checks commits, not the tree, so a description edit reruns only it. Its
log ends with
`N commits in origin/main..<sha> [and the commit override] read as release-please reads them;`
and either `nothing is lost` or
`fix the errors above (<a link to Commit messages>)`, each error above it,
titled `Release notes`, naming a commit (short sha and subject) or
`the commit override`.

- **`release-please cannot parse it (unexpected token … at L:C, …)`**: the
  parser stopped at line L, column C of that commit's message, counting from its
  first non-blank line and counting a lone carriage return as a line break. On
  line 1, the subject is not a conventional header (`type: description`, with an
  optional `(scope)` and `!`). On a later line (`valid tokens [)]`), the line
  opens with a word that runs straight into `(`, column C is a second `(`, a
  line break or the end before its `)`, and release-please did not indent the
  line: the word holds a thin, narrow no-break, ideographic or other Unicode
  space the parser reads as part of a word, or a lone carriage return comes
  before the word or before its `)`. Replace that character with a plain space
  or a line feed, or reword the line, and amend or rewrite the commit; or give
  the pull request a commit override, after which the commit only warns.
- **`… cannot parse its entry "<header>" (…)`**: one entry of a message with
  several, such as a nested commit of the override; L counts that entry's lines.
- **`it has N BREAKING CHANGE footers, and release-please keeps only the last; state every break in one footer`**:
  merge the footers into one `BREAKING CHANGE:` paragraph.
- **`it has the footer "Release-As: <value>", and release-please fails the run that versions a release from one that is not a SemVer version alone; …`**:
  write the version alone, `Release-As: 1.2.3` or `Release-As: 1.2.3-rc.1`.
- **`release-please reads "<header>" as part of the entry before it`**: an
  override (or commit) has a further `type(scope)!: ` entry; wrap it in
  `BEGIN_NESTED_COMMIT` … `END_NESTED_COMMIT`.
  **`… as part of the nested commit before it`**: a nested block holds two
  entries; give each its own block.
- **`… release-please reads the commit override in its place`** (a warning): the
  commit's problem never reaches the release notes, as long as the description
  keeps its override.
- **`check-commits failed: … is a shallow clone`** or **`unknown revision`**:
  the checkout lacks the history or the base branch; the job's checkout keeps
  `fetch-depth: 0`, and locally `git fetch origin main`.
