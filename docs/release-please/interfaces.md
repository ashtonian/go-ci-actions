# Interfaces

## Workflows

Pin the action by full commit SHA. The examples use `FULL_COMMIT_SHA`; [Local
commands](#local-commands) reads the pin from the release workflow, so keep one
pin across the workflows.

### Release workflow

`.github/workflows/release-please.yml`. The jobs that need a push
(`release-please`, `release-sums`, `sdk-release`, `ci`, `unpublished`,
`published`) run only on `push`; a dispatch runs `publish` alone. A repository
that publishes nothing to npm keeps `release-please`, `release-sums` and `ci`,
and drops the rest.

```yaml
name: release-please

on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      tag:
        description: The release to publish, as its tag (core/v1.2.3)
        required: true
        type: string
      publish:
        description: Publish it; false runs the checks alone
        type: boolean
        default: false

permissions:
  contents: read

jobs:
  # One run's job at a time, none cancelled: release-please fails with
  # DuplicateReleaseError on releases another run has just created.
  release-please:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    concurrency:
      group: release-please-tags
      cancel-in-progress: false
      queue: max
    permissions:
      contents: write
      pull-requests: write
    outputs:
      release-shas: ${{ steps.release.outputs.release-shas }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - id: release
        uses: ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA
        with:
          command: release
          token: ${{ secrets.RELEASE_PLEASE_TOKEN || github.token }}

  release-sums:
    needs: release-please
    if: ${{ !cancelled() && github.event_name == 'push' }}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA
        with:
          command: check-release-sums
          release-shas: ${{ needs.release-please.outputs.release-shas }}

  sdk-release:
    needs: release-please
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      actions: read
      contents: read
    outputs:
      tag: ${{ steps.select.outputs.tag }}
      refusals: ${{ steps.select.outputs.refusals }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - id: select
        uses: ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA
        with:
          command: select-publication
          release-path: core
          release-shas: ${{ needs.release-please.outputs.release-shas }}
      # A step of this job, named exactly so: later runs read its conclusion
      # through the Actions API, which lists a job's steps, not its outputs.
      - name: Selected a release to publish
        if: steps.select.outputs.tag != ''
        env:
          TAG: ${{ steps.select.outputs.tag }}
        run: echo "$TAG is this run's to publish once its ci passes"

  ci:
    needs: [release-please, release-sums, sdk-release]
    if: ${{ !cancelled() && github.event_name == 'push' && needs.release-please.result == 'success' && needs.release-sums.result == 'success' }}
    uses: ./.github/workflows/ci.yml

  publish:
    needs: [sdk-release, ci]
    if: ${{ !cancelled() && (github.event_name == 'workflow_dispatch' || (needs.sdk-release.result == 'success' && needs.ci.result == 'success' && needs.sdk-release.outputs.tag != '')) }}
    runs-on: ubuntu-latest
    timeout-minutes: 30
    concurrency:
      group: sdk-publish
      cancel-in-progress: false
      queue: max
    permissions:
      contents: read
      id-token: write
    env:
      RELEASE_TAG: ${{ inputs.tag || needs.sdk-release.outputs.tag }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ env.RELEASE_TAG }}
          persist-credentials: false
      # Provenance attests the run's commit, which must be the release's.
      - run: test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
      # Build, check and pack the package at the release, then publish it
      # with provenance when the event is a push or inputs.publish is true.

  unpublished:
    needs: sdk-release
    if: ${{ always() && github.event_name == 'push' && needs.sdk-release.result == 'success' && needs.sdk-release.outputs.refusals != '' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
    steps:
      - env:
          REFUSALS: ${{ needs.sdk-release.outputs.refusals }}
        run: |
          while IFS= read -r refusal; do
            echo "::error title=@scope/sdk release not published::$refusal"
          done <<<"$REFUSALS"
          exit 1

  published:
    needs: [release-sums, sdk-release, ci, publish]
    if: ${{ always() && github.event_name == 'push' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA
        with:
          command: check-published
          release-path: core
          package: '@scope/sdk'
          publish-result: ${{ needs.publish.result }}
```

- **`concurrency: release-please-tags` with `queue: max`.** Once a
  `release-please` job ends, every release PR merged before its push is tagged,
  so its push's `ci` starts after them, in whatever order the jobs ran.
  `queue: max` keeps up to 100 jobs waiting, started first in, first out but not
  guaranteed to be; the default queue (`single`) cancels a waiting job when
  another arrives, and with it that push's `ci` and publication. actionlint
  1.7.12 does not know the `queue` key
  ([rhysd/actionlint#654](https://github.com/rhysd/actionlint/issues/654));
  ignore that error in `.github/actionlint.yaml`.
- **`release-sums` runs whatever `release-please` concluded** (`!cancelled()`),
  since a release whose tagging failed is checked by what the push changed. `ci`
  needs both to succeed.
- **A job replaced while it waits for a concurrency group** is skipped and
  leaves `cancelled()` false, so the gates read each job's `result`, never
  `cancelled()` alone.
- **`publish`'s concurrency group runs one publication at a time, none
  cancelled**, so each reads the registry after the one before it has published.
- **`published` runs last, whatever happened** (`always()`), so a run cancelled,
  or one whose other jobs failed or were skipped, reports its release too.

### Release PR workflow

`.github/workflows/release-pr.yml`. A workflow of its own, started once a push's
release workflow run has completed, whatever it concluded, so after that run
tagged what the push released; a run replaced while it waits for
`release-please-pr` then cancels nothing of the release workflow. `workflow_run`
names the release workflow by its `name:` and runs only the default branch's
copy of this file.

```yaml
name: release-pr

on:
  workflow_run:
    workflows: [release-please]
    types: [completed]
    branches: [main]

permissions:
  contents: read

jobs:
  release-pr:
    if: github.event.workflow_run.event == 'push'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    concurrency:
      group: release-please-pr
      cancel-in-progress: false
    permissions:
      contents: write
      pull-requests: write
    steps:
      # The whole history: the plugin maps each branch commit to its merge.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA
        with:
          command: release-pr
          token: ${{ secrets.RELEASE_PLEASE_TOKEN || github.token }}
          release-please-author: ${{ vars.RELEASE_PLEASE_AUTHOR }}
```

One run at a time (`concurrency: release-please-pr`): a newer push's pending run
replaces an older one's, so the last push writes the release PR last.

### CI workflow

The consumer's CI workflow, `.github/workflows/ci.yml` as the release workflow
above calls it, also runs on a push to `release-merge/**`, the merge
`release-merge.mjs` stages ([CI on the staged merge](releasing.md#ci-on-the-staged-merge)):

```yaml
on:
  pull_request:
  # release-merge.mjs stages the release PR's merge on release-merge/<N>; this
  # run is the release's CI, and the checks it reports let the merge land on a
  # main that requires them.
  push:
    branches: ['release-merge/**']
  # The release workflow's ci job.
  workflow_call:
```

Under go-ci-actions' change scope, a push to a new `release-merge/<N>` has no
green run on that branch to measure from, so every job runs. Where the
workflow's acceptance job records receipts, it records on that push too, and the
release's push to main reuses the run ([Push acceptance](../acceptance.md)).

### Pull request checks

`check-commits` reads commits and the description, not the tree, so it runs in a
workflow of its own on every pull request event that changes either, a
description edit included:

```yaml
name: release notes

on:
  pull_request:
    types: [opened, synchronize, reopened, edited]

permissions:
  contents: read

concurrency:
  group: release-notes-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  commits:
    name: commits release-please can read
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA
        with:
          command: check-commits
```

`check-config` reads the tree, so it belongs in the pull request CI, in any job
with a checkout at any depth that keeps no credentials:

```yaml
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA
        with:
          command: check-config
```

## Local commands

`release-merge.mjs`, the release PR check, `run.mjs --dry-run`,
`check-commits.mjs` and `check-config.mjs` run from an install of this
repository at the commit the release workflow pins, with the consumer's clone as
the working directory. `install.cjs` places that install once per commit and
prints its directory ([Local tools](../local-tools.md)). A Makefile that follows
the pin:

```make
# The go-ci-actions commit the release workflow pins.
GO_CI_ACTIONS_SHA := $(shell sed -n 's|.*ashtonian/go-ci-actions/release-please@\([0-9a-f]\{40\}\).*|\1|p' .github/workflows/release-please.yml | head -n 1)
GITHUB_REPO ?= $(shell gh repo view --json nameWithOwner -q .nameWithOwner)
# Prints the directory that holds the tools at that commit, installing them first.
INSTALL_TOOLS = curl -fsSL https://raw.githubusercontent.com/ashtonian/go-ci-actions/$(GO_CI_ACTIONS_SHA)/install.cjs | node - $(GO_CI_ACTIONS_SHA)

.PHONY: release-pin release-pr-check release-merge
release-pin:
	@test -n "$(GO_CI_ACTIONS_SHA)" || { echo 'no ashtonian/go-ci-actions/release-please pin in .github/workflows/release-please.yml' >&2; exit 2; }

release-pr-check: release-pin
	@tools=$$($(INSTALL_TOOLS)) && test -n "$$tools" && \
	GITHUB_TOKEN=$${GITHUB_TOKEN:-$$(gh auth token)} node "$$tools/release-please/check-release-sums.mjs" --pull-request --repo $(GITHUB_REPO)

release-merge: release-pin
	@tools=$$($(INSTALL_TOOLS)) && test -n "$$tools" && \
	GITHUB_TOKEN=$${GITHUB_TOKEN:-$$(gh auth token)} node "$$tools/release-please/release-merge.mjs" --repo $(GITHUB_REPO) $(if $(RELEASE_MERGE_DRY_RUN),--dry-run) $(if $(RELEASE_MERGE_SKIP_CI),--skip-ci-check)
```

A repository whose release files are not at the defaults passes `--config-file`
and `--manifest-file` to `release-merge.mjs`, and `--manifest-file` to the
release PR check; one whose workflows have other file names passes
`--release-workflow`, `--release-pr-workflow` and `--ci-workflow` to
`release-merge.mjs`.

```bash
make release-pr-check                        # the open release PR's merge into origin/main, checked; changes nothing
make release-merge                           # the same check, then the merge at the head it passed: staged, CI waited for, landed
make release-merge RELEASE_MERGE_DRY_RUN=1   # the check, then CI's state on a staged merge, or the commands it would run
make release-merge RELEASE_MERGE_SKIP_CI=1   # the merge pushed to main unstaged, with no CI, for a release that can't wait
RELEASE_PLEASE="$(curl -fsSL https://raw.githubusercontent.com/ashtonian/go-ci-actions/<commit>/install.cjs | node - <commit>)/release-please"
GITHUB_TOKEN="$(gh auth token)" node "$RELEASE_PLEASE/run.mjs" --repo <owner>/<repo> --dry-run
gh pr view <N> -R <owner>/<repo> --json body -q .body > "$TMPDIR/description.md"
node "$RELEASE_PLEASE/check-commits.mjs" --base origin/main --body-file "$TMPDIR/description.md"
node "$RELEASE_PLEASE/check-config.mjs"
node "$RELEASE_PLEASE/check-release-sums.mjs" --release-commit <sha>
```

The dry run reads the live repository and prints each release PR's title and
body, so a change to the config, or to this action, can be compared with the
open release PR before it merges. The two lines after it run the pull request
check on the current branch, with a pull request's description.

## Modules

- `step.mjs`: the action's step, which `action.mjs` runs. `COMMANDS`, each command's install, the
  optional inputs it reads, and its outputs by the tool's name; `inputsOf(env)`,
  the inputs from `INPUT_*`; `plan(inputs, env, event)`,
  `{install, steps, outputs}`, each step `{script, args, env, body, when}`,
  throwing for inputs the command cannot run with; `childEnv(env, extra)`, the
  environment a tool sees, the variables `PASSED` names exactly, and `installEnv(env, registryEnv)`,
  `npm ci`'s, with npm's configuration; `parseOutputs(text)`, a `GITHUB_OUTPUT` file's `name=value` lines
  and `name<<delimiter` blocks; `main(env)`, which installs, runs the steps in
  order up to the first that fails, and writes the outputs.
- `git-auth.mjs`: `withToken(env)`, `env` for a git process that reads
  `GITHUB_SERVER_URL` with `env`'s `GITHUB_TOKEN`; `keepsCredentials(checkout,
  env)`, whether a clone holds the credentials `actions/checkout` persists,
  throwing when git cannot read its configuration.
- `file-versions.mjs`: `fileVersions(repoDir, commits, file)`, each version a
  file has along `commits` (oldest first) as `{sha, text}`, `sha` the first
  commit to hold it, read by two git processes however long the history.
- `first-parent.mjs`: `fetchBranchHead(repoDir, remote, branch)` fetches the
  branch, with `GITHUB_TOKEN` when the process has one, and returns its commit. `readHistory(repoDir, ref, {configFile, manifestFile})`
  refuses a shallow clone and returns
  `{mergeOf, messageOf, branchCommits, revertedWithin}`: a `Map` from each
  commit a first-parent merge brought in to that merge, each such merge's whole
  message, each such non-merge commit's message and changed files (a rename's
  old and new paths both), and the commits a revert on the same merge's branch
  undid, with the reverts; from `configFile`'s history it also returns
  `positionOf`, each first-parent commit's place, and `startOf`, the commit
  after the last release of each split path's files, read with `manifestFile`'s
  history (default `.release-please-manifest.json`). `typeRanker(sections)` ranks commit types by
  `changelog-sections`.
  `firstParentCommits(commits, history, {headerOf, rank, complete, branches, warn})`
  filters one path's release-please `ConventionalCommit`s as [First-parent
  release notes](release-notes.md#first-parent-release-notes) says; `complete` holds the merges
  whose branch is complete in that path, and `branches` maps a merge to its
  branch commits' types, whether one breaks, and those release-please cannot
  read whole (`unreadable`, each `{sha, subject, problems}`), which it passes to
  `warn`. `revertsWithin(messageOf, groupOf)` returns the commits a revert among
  them undid, with the reverts. `commitOverride(body)` returns a pull request
  description's override as release-please reads it, or `''`, and
  `overridingMerge(commit)` the merge of the pull request whose override
  release-please reads in place of a commit. `warnUnreadable` warns of what
  release-please cannot read of a merge's branch commits. None of them imports
  release-please.
- `commit-messages.mjs`: `entries(message)`, the texts release-please parses one
  by one, each `{text, nested}`; `messageProblems(message)`, what release-please
  loses or refuses of a message, each a phrase to follow `<the message>: `;
  `pullRequestCommits(repoDir, base, head)`, which refuses a shallow clone and
  returns the non-merge commits `head` brings onto `base`, oldest first, as
  `{sha, message}`, without those a revert among them undid or those reverts;
  `checkPullRequest(commits, body)`, one `{source, problems, replaced}` per
  commit or override with problems, `replaced` when the description's override
  stands in for the commit.
- `check-commits.mjs`: the pull request check. It prints each problem (as an
  annotation titled `Release notes` under Actions) and a summary line, and exits
  0 when nothing fails, 1 when a commit or the override fails, and 2 when the
  check itself fails (a bad revision, a shallow clone).
- `plugin.mjs`: `FirstParentPlugin`, which parses each merge's message and each
  branch commit's with release-please's parser, records what `messageProblems`
  finds in each branch commit, maps branch commits to the paths their files
  reach, adds to each path's commits in `preconfigure` the branch commits
  release-please cut at that path's last release, lists the branch commits in
  their merges' place with `entries: 'commits'`, identifies each
  `processCommits` call's path from `preconfigure`, refuses differing
  `changelog-sections` and logs each warning once a run;
  `FirstParentLinkedVersions`, the `linked-versions` plugin over first-parent's
  commits, its members named by `linkedComponent(strategy, config)`, which
  gives a package tagged without its component the `component` its config
  sets; `registerFirstParent(history)`, which makes the config's
  `"first-parent"` build it with the config's `entries`; and `runnerPlugins(plugins, build, warn)`, which
  orders the config's plugins as the runner runs them, building with
  `build[type]()` and reporting with `warn(type)` a plugin the config does not
  name.
- `manifest.mjs`:
  `runnerManifest(github, branch, {configFile, manifestFile, history, warn})`,
  release-please's `Manifest` loaded from the branch's config and manifest as
  `run.mjs` runs it: the release PR body handling (`installReleaseBody`),
  first-parent over `history`, and `runnerPlugins`' order.
- `go-work-sum.mjs`: `GoWorkSumPlugin`, whose `run` adds one `go.work.sum`
  update to the first candidate and refuses candidates that release in separate
  pull requests; `GoWorkSum`, the updater, from `{path, version, sum, heldIn}`
  entries, which removes a version's lines when `heldIn` is set;
  `registerGoWorkSum()`, which makes the config's `"go-work-sum"` build the
  plugin.
- `release-sums.mjs`: `requiredSums(read, releases)`, the `go.mod` checksums
  `{path, version, sum, heldIn}` for released `{path, version}`s that the go
  command loads for a workspace `go.mod`'s requirements, `heldIn` naming the
  workspace `go.sum` that holds one instead of `go.work.sum`, reading files
  through `read(path)`, which the plugin and both checks share;
  `workspaceReplacement(workReplaces, modules)`, the module version the go
  command loads for a requirement (`null` for a directory), which throws on
  conflicting replacements; `releasesBetween(before, after)`, the paths two
  manifests' contents differ in; `corrections(workSum, sums)`, `{add, remove}`,
  every line of a version a workspace `go.sum` holds to remove;
  `treeReader(repoDir, treeish)`; `releaseBranchBuild(repoDir, target, head)`,
  `{base, commits}`, the commit release-please built the branch on and its
  commits from there, oldest first, or `{problem}` for a branch that is not such
  a chain; `releaseBranchProvenance(api, repository, commits, author, source)`,
  why one of the commits is not one GitHub made for `author`'s account
  (`WEB_FLOW`, its committer, and a verified signature), or `undefined`,
  throwing on an answer it cannot read;
  `releasePleaseAuthor(api, repository, env)`, `{account, source}`, the
  `RELEASE_PLEASE_AUTHOR` variable from `env` or the API, else
  `DEFAULT_RELEASE_PLEASE_AUTHOR`;
  `releasePullRequestOptions({api, repository, remote, branch, manifestFile, env})`,
  the options both release PR checks take, and the one function here that loads
  release-please (for the release branch's name);
  `checkReleaseBranchBuild(repoDir, {remote, branch, releaseBranch, provenance})`,
  `{head, target}` with `problem`, or with `base`;
  `checkReleasePullRequest(repoDir, options)`, the same with, past the build,
  `stale: true` for a build on an earlier head, or `stale: false` and the
  `releases`, `sums`, `add` and `remove` of a current build;
  `releasePullRequestVerdict(result, {remote, branch, releaseBranch, manifestFile, buildOnly})`,
  `{ok, text}`, the line either check prints; `parsePushed(text)`, a push's
  `<before>..<after>` as `{before, after}`, `before` undefined for a push that
  created its branch; `parseReleaseShas(text)`;
  `pushedReleaseCommits(repoDir, {remote, before, after, manifestFile})`, the
  release commits a push to an existing branch brought, oldest first, and
  `standingReleases(repoDir, {remote, after, manifestFile})`, the releases that
  stand at the head of a branch a push created, as `{commit, paths}`, oldest
  first, both throwing `PushOutsideHistory` for a `before` or `after` the
  history lacks; `releaseTag({path, version})`, a release's tag; and
  `checkReleaseCommit(repoDir, commit, {manifestFile, paths})`,
  `{commit, releases, carried, sums, add, remove}` for the releases of `paths`
  (all unless given), `carried` the versions the manifest changes that are
  tagged on a commit it descends from.
- `check-release-sums.mjs`: the checks' command. It exits 0 when the merge or
  commit holds its lines, 1 when the release PR is not release-please's build,
  is built from an earlier head of the target branch or releases nothing, or a
  line is missing or wrong, naming the lines, and 2 when the check itself fails:
  arguments it refuses, no release branch, a fetch, an answer of GitHub's API it
  cannot read, or a workspace the go command cannot load, a workspace `go.sum`
  holding another checksum for a released `go.mod` included.
- `release-merge.mjs`: the local merge ([Merging the release
  PR](releasing.md#merging-the-release-pr)); exit 0 merged, 1 refused with nothing merged
  (CI that failed or has not passed on the staged merge included), 2 when it
  cannot tell or cannot land the release.
- `ci-verdict.mjs`: `requiredChecks(api, repository, branch)`, each
  `{context, appId}` a push to `branch` must have passed, from its rulesets
  (`GET …/rules/branches/<branch>`, paged) and its branch protection
  (`GET …/branches/<branch>`, unless it enforces nothing);
  `ciVerdict(api, repository, {commit, ciWorkflow, required})`,
  `{state, text}`, `state` `passed`, `failed` or `pending`: whether CI passed on
  the staged merge `commit`, by the newest run of `ciWorkflow` on it that says
  something and by each of `required`, its check run (by name, and app when
  given) or else its commit status ([CI on the staged
  merge](releasing.md#ci-on-the-staged-merge)); it throws when GitHub can't be read.
  `CI_OPTIONS` and `parseCiOptions(values)`, `release-merge.mjs`'s
  `--ci-workflow`.
- `github-api.mjs`: `githubApi({apiUrl, token, fetchImpl, timeoutMs})`,
  `{url, get, find, post, remove}`: `url(endpoint, params)` the URL of a path
  below the API's base with `params` as its query, `get(endpoint, params)` the
  JSON there, throwing `HttpError` (`GET <url>: HTTP <status>`, with `status`)
  for any answer but a 2xx, and `find` the same with `undefined` for a 404;
  `post(endpoint, body)` sends `body` as JSON and returns GitHub's answer, and
  `remove(endpoint)` sends a DELETE, each throwing `HttpError` with GitHub's
  reason (`POST <url>: HTTP <status>: <message> (<each error>)`). `runs.mjs`,
  `check-release-sums.mjs`, `release-merge.mjs` and `run.mjs`'s release step use
  GitHub through it.
- `merged-release.mjs`: `releaseLabels(checkout, ref, configFile)`, the labels
  release-please finds a merged release PR by, from the config at `ref`;
  `mergedPullRequestNumber(subject)`, the pull request a merge commit's
  `<title> (#<N>)` subject names, or `undefined`;
  `isReleasePullRequest(api, repository, {number, branch, labels})`, whether
  that pull request is one into `branch` with every label (`false` for a 404);
  `watchPullRequest(api, repository, {number, timeoutMs, settled, intervalMs, now, sleep})`,
  which reads the pull request every `intervalMs` (`MERGED_POLL_MS`, a second)
  and returns the first answer `settled(pull, now)` gives other than
  `undefined`, throwing after `timeoutMs`, or at once for a read that fails
  other than by GitHub's own failure (a 5xx) or the request's deadline, which it
  reads again; `isTransient(err)`, whether a read failed that way, which
  `release-merge.mjs` also reads again while it waits for CI;
  `awaitMergeCommit(api, repository, {number, timeoutMs, intervalMs, now, sleep})`,
  the commit GitHub shows the pull request merged as, read so until GitHub shows
  it merged;
  `awaitPushedRelease(api, repository, {checkout, branch, sha, configFile, timeoutMs, intervalMs, now, sleep})`,
  the number of the release PR the pushed commit `sha` merged once GitHub shows
  it merged as `sha`, or `undefined` for a commit that merged none or a release
  PR that loses its labels while it waits; `parseWait(flag, seconds)`, a flag's
  whole seconds in milliseconds, and `parseMergedWait(seconds)`,
  `--merged-wait`'s. `now` and `sleep` are the clock the waits read and wait on.
- `publication.mjs`: `releaseTagsByCommit(repoDir, path)`, a `Map` from each
  commit to the tags of `path`'s releases naming it (`<path>/v<semver>`,
  `v<semver>` for `.`, an annotated tag by the commit it peels to, tags of paths
  below `path` left out);
  `publication(repoDir, {path, remote, before, after, tagged, manifestFile})`,
  `{head, tag, refused, earlier, later}`: the stable release of `path` tagged at
  the push's head (`''` for none), the `{tag, commit}` of each tagged at a
  release commit the push brought before it and of each pre-release, and of the
  `tagged` commits (the run's `release-shas`) outside the push, the stable
  releases at `before` and its ancestors (`earlier`) and those after (`later`),
  throwing for a commit tagged twice; with `before` undefined, a push that
  created its branch, `earlier` holds the release that stands before the head
  and those of `tagged` in its history; `earlierPublication(earlier, runsOf)`,
  each earlier release with `runs`, `runsOf(commit)`'s verdicts, or the `error`
  that lookup threw; `unpublishedEarlier(settled)`, those no run publishes, a
  failed lookup's included;
  `refusal(release, {path, repository, head, workflow})` and
  `earlierRefusal(settled, {repository, workflow, createdBranch})`, the line saying why a
  refused release is unpublished and which dispatch publishes it
  (`howToPublish(tag, repository, workflow)`), or for a pre-release that
  publication is stable-only; `isPrerelease(path, tag)`;
  `remoteReleaseTags(repoDir, {path, remote})`, `releaseTagsByCommit`'s `Map`
  from the remote's tags as it has them now (`git ls-remote`), whatever the
  clone fetched;
  `checkPublished({path, commit, tags, publishResult, hasVersion, repository, workflow})`,
  `{tag, ok, message}` for the release tagged at `commit` in `tags`: `ok` when
  none is, when `publishResult` is `success`, or when `hasVersion(version)`
  resolves true, and otherwise a message naming what `publish` did and the
  dispatch, a pre-release's stable-only refusal, or that the registry could not
  be read; a commit tagged twice throws. `WORKFLOW_FILE`, the workflow file
  names the commands take.
- `registry.mjs`: `registryHasVersion({name, version}, {registry, fetchImpl})`,
  whether the registry holds `name@version` (`GET <registry>/<name>/<version>`,
  30-second deadline): `false` for a 404, and a throw for any other non-2xx
  answer or a document for another package or version. `PUBLIC_REGISTRY`,
  `https://registry.npmjs.org/`.
- `runs.mjs`: `runPublishes(run, jobs)`, `{publishes, state}` for one push run
  of the workflow and its latest jobs ([Release workflow
  runs](operations.md#release-workflow-runs));
  `actionsRuns({apiUrl, token, repository, workflow, fetchImpl, timeoutMs})`,
  the lookup `commit => [{id, url, publishes, state}]` over the Actions API,
  which throws on an HTTP error, a timeout, a malformed answer or no token;
  `commitRuns(api, repository, workflow, commit, params)`, the runs of `workflow`
  on `commit`, and `runJobs(api, repository, id)`, the jobs of a run's latest
  attempt;
  `incompleteRuns(api, repository, workflow, params)`, the runs of `workflow`
  (its file name) that have yet to complete, of those the runs API's `params`
  select (`event`, `branch`), one listing for each status of such a run, a run
  matched by its `path`; `JOBS`, the job ids it reads; `SELECTED_STEP`, the
  `sdk-release` step that runs only when it selected a release.
- `select-publication.mjs`: the `select-publication` command,
  `--path <path> --pushed <before>..<after> --workflow <file> [--release-shas <json>]`.
  It writes the step outputs `tag` and `refusals` (one `refusal` or
  `earlierRefusal` line each) when `GITHUB_OUTPUT` is set, logs the selection,
  and exits 0, or 2 when it fails: arguments it refuses, a push outside the
  history, a fetch, or a commit tagged twice. An Actions API it cannot read
  refuses the release it asked about, and the command still exits 0.
- `check-published.mjs`: the `check-published` command,
  `--path <path> --package <name> --commit <sha> --publish-result <result> --workflow <file>`.
  It prints the verdict and exits 0 when the release is published or none is
  tagged, 1 (with a `<package> release not published` annotation under Actions)
  when it is not, and 2 when the check itself fails: arguments it refuses,
  `git ls-remote`, or a commit tagged twice.
- `config-check.mjs`:
  `checkConfig(read, {configFile, manifestFile, goModPaths})`,
  `{findings, counts}` over a repository's files through `read(path)`; the
  checks it runs, `checkExtraFile({dir, path}, text, version)`,
  `checkLinkedVersions(config, released, componentOf)`,
  `checkReplacements(goModPaths, read, afterRelease)` and
  `simulateRelease(read, {configFile, manifestFile, config, released})`;
  `loadManifest(read, options)`, the config loaded as `runnerManifest` loads it,
  over `treeGitHub(read, options)`, release-please's `GitHub` answering from the
  files and a simulated history; `genericExtraFiles(config)`; `PROBE_VERSION`,
  the version a simulated release moves pins to.
- `check-config.mjs`: the `check-config` command. It prints each finding as an
  error annotation titled `release-please config`, then a summary, and exits 0
  when everything holds, 1 with findings, and 2 when the check itself fails.
- `gomod.mjs`: `parseGoMod(text, file)` (`{module, requires, replaces}`, each
  replacement `{path, version, dir}` or
  `{path, version, target: {path, version}}`, `version` undefined for every
  version), `parseGoWork(text, file)` (`{uses, replaces}`), both throwing
  `<file>:<line>: …` on text the go command refuses and skipping directives
  nothing here reads, `compareSemver(v, w)`, `compareModuleVersions(a, b)`,
  `goModSum(content)`, `readGoSum(text, file)` (a `Map` from
  `"<path> <version>"` to `{path, version, sums}`; a malformed line throws) and
  `writeGoSum(entries)`. None of them imports release-please.
- `outputs.mjs`: `Output`, `outputReleases`, `outputPullRequests`: step outputs
  encoded as `@actions/core` encodes them (an absent value is an empty string);
  `annotation(level, title, text, env)`, a tool's error or warning line, a
  workflow command under Actions with its message escaped to one line.
- `release-body.mjs`: `installReleaseBody()`, which replaces release-please's
  reading of a release PR body; `parseReleaseBody(body, logger)`,
  `renderReleaseBody()`, `releaseSections(body)`, and `escapeNotes(commits)`,
  which escapes `<` and `>` in breaking notes outside code spans.
- `release-files.mjs`: `DEFAULT_CONFIG_FILE` and `DEFAULT_MANIFEST_FILE`, every
  tool's defaults.
- `upstream.mjs`: release-please's exports the tools use, under their own
  names; `conventionalCommitsParser`, the parser release-please installed;
  `internalSource(module)`, the text of a module under `build/src`;
  `replaceMethods(target, methods)`, which puts each method in place of
  `target`'s method of that name and refuses a name it has none for;
  `replacePullRequestBody({parse, render})`, and `stockParseBody(body,
  logger)` and `stockRenderBody(pullRequestBody)`, release-please's own
  reading and rendering whatever replaces them.
- `run.mjs`: the `release` and `release-pr` commands. Outputs, named as
  `release-please-action` v5 names them: `releases_created`, `paths_released`,
  and per released path `<path>--release_created`, `<path>--tag_name`,
  `<path>--version`, `<path>--body`, `<path>--html_url` and the release's other
  fields; `prs_created`, `pr`, `prs`; and the runner's own, `release_shas`, a
  JSON array of the commits the created releases tag, each once. The action
  exposes those its `action.yml` declares.
