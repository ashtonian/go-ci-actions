# Internals

## Build, run and test

```bash
cd release-please
npm ci --ignore-scripts --no-audit --no-fund
npm test                                     # node --test: every *.test.mjs here
node --test release-sums.test.mjs            # one file
```

The tests need `git`, `ssh-keygen` (the merge tests sign commits with an SSH
key) and Node.js 22 or later, and no network: scratch
repositories, a fake GitHub API and a fake npm registry on a local port
(`fake-api.mjs`) stand in for GitHub and npm. `node_modules/` is not committed.

CI's `release-please` job (`.github/workflows/ci.yml`) runs when a pull request
changes `release-please/**` or `lib/policy.cjs` (the scope action's
`release-please` entry). It installs and runs `npm test` here, then lays out
`testdata/workspace-ccead9df` as a git repository, `.release-please-smoke`, and
runs the action itself on it with `command: check-config`, which installs
release-please through the step and checks a workspace of linked modules end to
end. It then lays the same files out in a clone `actions/checkout` left its
credentials in, `.release-please-credentials`, and requires the action to
refuse it.

Locally, the commands run from this directory against any clone ([Local
commands](interfaces.md#local-commands)); `run.mjs --dry-run` shows the release PR a change
to the tools would build for a real repository before it merges.

## Upgrading release-please

The action installs the release `package.json` pins, whatever is newest.
`upstream.mjs` reaches into the package's internals, so a release can break
the action without any change here, and two things say so before a pin moves:

- **The canary** (`.github/workflows/release-please-canary.yml`) runs weekly
  and on dispatch. When the newest published release is not the pinned one,
  it installs that release over the lockfile's and runs `npm test`, on a
  GitHub-hosted runner with a read-only token and no secret. A failure
  opens one issue labelled `release-please-canary`, which each later failure
  rewrites and the first pass closes. It blocks nothing.
- **Dependabot** proposes the lockfile update monthly. Its pull request runs
  no contract job, since CI's scope job takes the owner's pull requests
  alone, so run `npm test` on its branch before merging.

To take a release: `npm install --save-exact release-please@<version>` in
`release-please/`, then `npm test`. `upstream.test.mjs` names an export the
release no longer provides, or says that its own body reading and rendering
is no longer reachable; any other failure names behaviour the action depends
on, which [External dependencies](dependencies.md) describes.
Record the version in that page and in `CHANGELOG.md`.

## Code map

- `action.yml`: the composite action: its inputs, outputs, the
  `actions/setup-node` step and the step that runs `action.mjs` with every input
  in its environment.
- `action.mjs`: the step's entry: runs `step.mjs`'s `main`, exits with its
  status, or 2 with an annotation.
- `step.mjs`: the step: input validation, each command's plan, the install
  from the lockfile, the environment each process sees, the run of each tool
  and the outputs written as the action's.
- `package.json`, `package-lock.json`: release-please and every package below
  it; `npm test`.
- `../lib/policy.cjs`: `npmRegistry`, the runner's npm registry cache the
  install goes through, shared with the `npm-registry` action.
- `upstream.mjs`: everything the tools take from release-please: its public
  API, the internals under `build/src`, the parser resolved through the
  package, and the replacing of its methods. No other module names the
  package.
- `run.mjs`: the `release` and `release-pr` commands: the wait for a pushed
  release PR's merge, releases, the release PR, step outputs, `--dry-run`.
- `manifest.mjs`: `runnerManifest`, release-please's `Manifest` with the
  runner's body handling and plugins, for `run.mjs`, `config-check.mjs` and the
  tests.
- `plugin.mjs`: `FirstParentPlugin`, `FirstParentLinkedVersions`,
  `registerFirstParent`: the plugin release-please builds from the config;
  `runnerPlugins`, the runner's plugin order.
- `file-versions.mjs`: `fileVersions`: a file's versions along a list of
  commits, for the config's history and the manifest's.
- `first-parent.mjs`: `fetchBranchHead`, `readHistory`, `typeRanker`,
  `firstParentCommits`, `revertsWithin`, `commitOverride`, `overridingMerge`,
  `warnUnreadable`: which commits count, the type, notes and references a merge
  takes over, and the warning about a branch commit release-please cannot read.
- `go-work-sum.mjs`: `GoWorkSumPlugin`, `GoWorkSum`, `registerGoWorkSum`: the
  `go.work.sum` lines a release PR carries.
- `release-body.mjs`: `installReleaseBody`, `parseReleaseBody`,
  `renderReleaseBody`, `releaseSections`, `escapeNotes`: the release PR body
  read as Markdown, the read-back check on every body rendered, breaking notes
  escaped.
- `release-sums.mjs`: `requiredSums`, the checks of a release PR's build and
  merge, with the commits' provenance from GitHub, and of a release commit.
- `check-release-sums.mjs`: the checks' command: `check-release-sums`',
  `release-pr`'s build check and the local release PR check.
- `release-merge.mjs`: the local merge: the open release PR from the pulls API,
  the staging branches of release PRs no longer open deleted, the check, the
  status checks main requires, the signed merge commit or the one already
  staged, the refusal while a run that rebuilds the release PR is to come, the
  leased atomic staging push to `release-merge/<N>`, the wait for CI on the
  staged merge while main and the release branch stay put, the leased atomic
  landing push that keeps the release branch and deletes the staging branch,
  the wait for GitHub to show the release PR merged, and the landing of a
  release GitHub left unmerged, staged as the first.
- `merged-release.mjs`: `releaseLabels`, `mergedPullRequestNumber`,
  `isReleasePullRequest`, `watchPullRequest`, `awaitMergeCommit`,
  `awaitPushedRelease`, `parseWait`, `parseMergedWait`: the release PR a pushed
  commit merged, and the waits for GitHub to show a pull request merged.
- `publication.mjs`: `releaseTagsByCommit`, `remoteReleaseTags`, `publication`,
  `earlierPublication`, `unpublishedEarlier`, `refusal`, `earlierRefusal`,
  `howToPublish`, `checkPublished`: the release of a path a push publishes,
  those no run can, and whether the push's release was published.
- `runs.mjs`: `runPublishes`, `actionsRuns`, `incompleteRuns`, `commitRuns`,
  `runJobs`, `JOBS`, `SELECTED_STEP`: whether a commit's runs of the workflow
  publish the release tagged at it, which runs of a workflow have yet to
  complete, and a commit's runs and their jobs, from the Actions API.
- `ci-verdict.mjs`: `requiredChecks`, `ciVerdict`, `parseCiOptions`,
  `CI_OPTIONS`: the status checks main requires, and whether CI passed on a
  staged merge.
- `registry.mjs`: `registryHasVersion`: whether an npm registry holds a package
  version.
- `select-publication.mjs`: the `select-publication` command and its step
  outputs.
- `check-published.mjs`: the `check-published` command.
- `config-check.mjs`: `checkConfig` and its checks: plugins, `always-update`,
  one release PR, tags, manifest versions, extra-file markers, linked versions,
  `go.mod` replacements, and the simulated release.
- `check-config.mjs`: the `check-config` command.
- `commit-messages.mjs`: `entries`, `messageProblems`, `pullRequestCommits`,
  `checkPullRequest`: what release-please loses or refuses of a commit message,
  a pull request's commits and its override.
- `check-commits.mjs`: the `check-commits` command.
- `docs-link.mjs`: `docsUrl(page, anchor)`, the link to a heading of these
  pages a failure prints, at the ref the workflow pins or the commit an
  install is named for.
- `git-auth.mjs`: `withToken`, `keepsCredentials`: the token of a git fetch, and
  the credentials a checkout keeps.
- `github-api.mjs`: `githubApi`, `HttpError`: GitHub's REST API as the tools use
  it, JSON GET, POST and DELETE with the version header, the token and a
  deadline.
- `gomod.mjs`: `go.mod`, `go.work` and `go.sum` as the go command reads and
  writes them, version order, and a `go.mod`'s checksum.
- `outputs.mjs`: the step outputs and the tools' annotations.
- `release-files.mjs`: the default config and manifest paths.
- `action.test.mjs`: `action.yml` passing every input the step reads and
  declaring every output a command gives; each command's tools, arguments and
  single token; inputs a command does not read refused, and those it needs
  required; a tool's environment holding only the names the step passes,
  without the action's inputs, the run's credentials or credentials a job sets
  under `GITHUB_`, `RUNNER_` and `GIT_` names; a checkout that keeps its
  credentials refused by each command that installs release-please, before the
  install, and accepted by one that does not; a Windows runner refused; step
  outputs read back as the
  tools write them; the step running a command and writing its outputs as the
  action's.
- `config-check.test.mjs`: a workspace that releases a linked group of Go
  modules holding every check, and each of its extra files pinning its package's
  version with a release moving only those pins; extra files refused for a pin
  outside its markers, a marker around other text, or no marker; a linked group
  at different versions; a `go.mod` requiring less than the working trees it
  replaces, now and after a release; the release a feature in every package
  gets; configurations the action cannot release from, each refused naming what
  to change; a root module tagged `v<version>`; a root module in a linked group
  accepted with its `component` and refused without it, naming the fix; the
  command against a checkout, failing naming each finding.
- `docs-link.test.mjs`: the link at the ref a runner downloaded the action at,
  at the commit an install is named for, and at main from a checkout.
- `upstream.test.mjs`: that no module but `upstream.mjs` names release-please,
  that it exports what the modules take and nothing else, each of them
  provided by the installed release; a method replaced on an object, a class
  and a prototype, and one release-please lacks refused; release-please's own
  body reading and rendering still reachable once replaced.
- `first-parent.test.mjs`: counting, the fallbacks, trailers, overrides (the
  merge's own, a stacked pull request's, and one nothing carries), paths a merge
  doesn't reach, type, breaking, Release-As and reference folding; per-path
  typing where the branch is complete, and the subject as a floor where its
  branch doesn't back it; the warning naming a merge with a branch commit
  release-please cannot read, and none under the merge's own override;
  `readHistory` on scratch repositories (a sync merge, a branch cut from
  another, a wrapped subject, branch commits' files, and where each release path
  starts: after its holder's last release, the longest holder's rather than the
  root's, where the holder excluded it, after a release of its own or its
  holder's when it went back and came out again, a release in the splitting
  commit not counted, and no start for a path whose holder never released or
  that no other held);
  `fetchBranchHead` against a bare remote.
- `plugin.test.mjs`: the runner's plugin order and the plugins it adds; the
  config's `first-parent` built through release-please's factory;
  release-please's own parse of a merge with trailers, a respaced subject, a
  subject with trailing space and a body, a body line release-please indents,
  and one it still cannot parse; unparseable merges; one warning a run;
  `changelog-sections` that differ refused, the same written differently
  accepted; per-path entries and their notes as release-please writes them, a
  branch commit cut by the release read from git (ashtonian/pkg#372's footer),
  an unparseable one, `exclude-paths`, paths sharing commits, and no
  `preconfigure`; breaking notes escaped on the commits it keeps; a branch
  commit release-please cannot parse named with its merge, and not once reverted
  on its branch or once it is the ashtonian/pkg#289 line release-please indents.
- `manifest.test.mjs`: the runner's `Manifest` over the workspace fixture: a
  feature builds one release PR that releases the linked group at its next minor
  version, pins it in the members' `go.mod` files and in `go.work`'s
  replacements, and leaves `go.work.sum` alone, with every module released
  before, with a module joining the group, and with the whole group released for
  the first time (no release to read, so a module's latest is its manifest
  version); an open release PR whose notes are unchanged rebuilt on the branch
  (`always-update`); a first release listing the changes a repository's history
  holds from before its config; a module split out listing the changes below
  it that its parent had not released (#45); a root module in a linked group (`root-group-fixture.mjs`)
  released at the group's version with its section headed by the version
  alone, its notes comparing `v<version>` tags and its merge tagged
  `v<version>`, for a fix in the root with a feature below it and for a feature
  below it alone.
- `go-work-sum.test.mjs`: a released module's `go.mod` checksum against
  sum.golang.org's; a release PR simulated from the branch it was cut from
  (`testdata/release-0.20.0/before`), its `go.mod` files and `go.work.sum` byte
  for byte as the release and the go command wrote them (`after`); a release of
  every configured module of the workspace fixture moving `go.work`'s
  replacements and adding no line; a released module's checksum taken after the
  PR's updates; no line for a module required outside the workspace or not at
  all, and none without `go.work`; no line for a version a workspace `go.sum`
  holds, and `go.work.sum`'s removed; lines replaced and kept; separate pull
  requests refused; the config's `go-work-sum` built through release-please's
  factory.
- `release-sums.test.mjs`: scratch repositories (`release-fixture.mjs`) with a
  remote holding the release PR's branch, and GitHub's view of each commit
  served as the commits API serves it: a current release PR's merge passing, and
  its build passing `--build-only`; one built from an earlier main refused,
  whatever main's newer commits changed, while its build still passes, and
  checked again once rebuilt on main's head; wrong and conflicting checksums
  failing with the exact lines; the provenance of every commit (pushed from a
  clone, under an email no account has, under release-please's recorded
  identity, beneath a commit of release-please's, edited on GitHub by another
  account, amended, committed by `web-flow` without a verified signature, of
  another message, main merged in) refused by both checks; the author from the
  environment and the repository variable; a private remote read with the token,
  and refused with another; GitHub's API failing closed, an answer without a
  default branch included; CI's result reported without failing the check; no
  release branch, a branch with nothing main lacks, a merge releasing nothing
  and an unreachable remote failing closed; release commits merged behind main
  and current; versions a workspace `go.sum` holds; a push's release commits
  from its first-parent chain and from `release-shas`, from a shallow clone too,
  and a push the history lacks failing closed; a push that creates the branch
  checked for the releases that stand at its head, the repository's first commit
  among them, and not for those superseded; a branch's merge of main after a
  release releasing nothing; each package's tag as release-please names it; the
  release PR check and a push's check reading a manifest at a path
  `--manifest-file` names; the command's arguments and refusals; the lines
  through the workspace's
  replacements and the workspaces the go command cannot load; the release commit
  checks run from a copy of the tools without their dependencies.
- `publication.test.mjs`: scratch repositories with tagged release commits: the
  head's release selected, one pushed before the head refused, other paths' and
  nested paths' tags left out, an annotated tag, pre-releases refused as
  stable-only, a commit tagged twice refused; the refusals' text; earlier and
  later releases from the run's tagged commits, and an earlier release refused
  when no run publishes it, it has no run, or its runs cannot be read; the
  command's step outputs from a shallow clone against a fake Actions API, its
  release commits read from the manifest `--manifest-file` names, its
  argument and history errors, a push that creates the branch publishing the
  head's release and refusing the one that stands before it unless a run
  published it, and a run from the tools without their
  dependencies; the remote's release tags as it has them now; `checkPublished`
  for each `publish` result, a registry holding the version, one that cannot be
  read, a pre-release and a commit tagged twice; a registry below a path, with
  and without its trailing slash; `check-published.mjs` against a
  scratch remote and a fake registry.
- `runs.test.mjs`: `runPublishes` for each state under [Release workflow
  runs](operations.md#release-workflow-runs); `actionsRuns` against a fake Actions API: the
  query, headers and latest jobs, runs matched by path and commit, not name,
  every page, an API path prefix, and HTTP errors, a malformed answer, a timeout
  and no token failing.
- `release-merge.test.mjs`: the merge against a scratch remote and a fake
  GitHub: the signed merge of the checked head onto the checked main, the
  release branch left; the release PR merged whichever order GitHub takes in
  main and the branch's deletion; one GitHub closes unmerged replaced by a new
  release PR with its title, description and labels; a push that lands on the
  merge; a rebuild that lands with the merge, with the merge's tree and without;
  another push to main or a rebuild before or as the push lands, merging
  nothing; another push to main or a rebuild before or as the staging push
  lands, staging nothing or deleting the stale merge's branch; a run that
  rebuilds the release PR still to come refusing the merge and the dry run; CI
  on the staged merge, its workflow's run and the checks main's rulesets and
  branch protection require, for each way a run or check can end, a check from
  another app, a commit status, under another workflow name, waited out and
  unreadable; a second run landing the merge the first staged, or staging a
  stale one again; the staging branches of release PRs no longer open deleted;
  `--skip-ci-check` pushing unstaged; the wait through an open, a closed
  unmerged or a failed read, and a merge it never shows or shows as another
  commit; a merger who cannot sign or has no git identity; the dry run; each
  refusal pushing nothing and writing nothing to GitHub; answers it cannot read
  and flags it refuses; the labels and manifest read from the files
  `--config-file` and `--manifest-file` name.
- `merged-release.test.mjs`: `awaitPushedRelease` against a fake pulls API with
  an injected clock: commits that merged no release PR waiting for nothing; a
  release PR shown merged at once, after a failed read and on the third read;
  the bound; an answer that is not the pull request; the release command
  (`run.mjs`) against a fake GitHub, waiting for the release PR by the labels of
  the config `--config-file` names and loading that config and the manifest
  `--manifest-file` names.
- `commit-messages.test.mjs`: messages that parse, among them the
  ashtonian/pkg#289 body line and others release-please indents, lines it cannot
  indent, two `BREAKING CHANGE` footers, an override's swallowed `!` header,
  nested commits that are fine and two entries in one; the split, each entry's
  parse and the parser's errors held to `parseConventionalCommits`; an override
  replacing its commits; a pull request's commits read from a scratch repository
  without merges or reverted pairs; `check-commits.mjs`'s annotations and exit
  status.
- `release-body.test.mjs`: release-please's own reading pinned; every release
  read back with its notes verbatim, through the merged PR's parse, render and
  parse; section lines as text; a body that would lose a release refused; the
  single-release and non-release fallbacks; breaking notes escaped through the
  changelog writer.
- `gomod.test.mjs`: `go.mod` and `go.work` directives (blocks, comments, quoted
  and raw strings, CRLF line endings, replacements of every version or one, with
  a directory or a module version); text the go command refuses, named by file
  and line; directives nothing reads skipped; `semver.Compare`'s order,
  shorthands, build metadata and invalid versions; `go.sum` written in the order
  `module.Sort` gives, deduplicated, with the empty-`go.mod` checksum dropped; a
  malformed line refused.
- `git-auth.test.mjs`: the credentials `actions/checkout` persists found in each
  form it writes them, one git itself does not follow included, and a clone
  without them passing; the token's git configuration; `fetchBranchHead` reading
  a private remote with the token and refused without it.
- `outputs.test.mjs`: a created release's fields under `release-please-action`'s
  names, `release_shas` naming each tagged commit once, the outputs of no
  release and no pull request, and a multiline value surviving its delimiter.
- `fake-api.mjs`: the tests' GitHub API and npm registry on a local port,
  recording each request with its method and body.
- `private-remote.mjs`: the tests' private git remote on a local port, which
  serves a bare repository to requests that carry its token.
- `release-fixture.mjs`: the release checks' scratch workspace, with its
  release-please config and manifest at the default paths or at those given,
  its remote and clones, the release PR release-please builds, and GitHub's view of each
  commit, of the pull requests from the release branch and of workflow runs, in
  memory and through `fake-api.mjs`.
- `root-group-fixture.mjs`: the release files of a Go repository whose root
  module, tagged `v<version>`, releases in one linked group with the modules
  below it, configured as [A root module in a linked
  group](configuration.md#a-root-module-in-a-linked-group) shows.
- `workspace-fixture.mjs`, `testdata/workspace-ccead9df`: the release files of a
  Go monorepo whose linked group of modules pins each other's versions in
  `go.mod`, Go constants and `go.work`: its config, manifest, `go.work`,
  `go.work.sum` and every `go.mod`. CI's `release-please` job lays it out as a
  repository and runs `check-config` on it.
- `testdata/release-0.20.0`: the files a release read (`before`: `go.work`,
  `go.work.sum` and every workspace module's `go.mod`, with an example server's)
  and wrote (`after`), with `go.work.sum` as the go command recorded it after
  the release.

Files under `testdata/` carry a `.txt` suffix, so no tool reads their `go.mod`
files as modules.
