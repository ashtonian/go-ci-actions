# Releasing

## go.work.sum

A release raises workspace modules' requirements on modules it releases:
`core/provider`'s `go.mod` requires `core` at the group's version. Where
`go.work` replaces each of those versions with the workspace's copy, a release
needs no `go.work.sum` line; the plugin keeps the file right for any requirement
a release raises that `go.work` does not replace. In workspace mode the go
command checks the `go.mod` of every module version a workspace module requires,
and records its checksum in `go.work.sum` unless a workspace module's `go.sum`
holds it, which none can for a version tagged moments before. Without more, the
first build after each release would change `go.work.sum` in every checkout
until someone committed the line.

The `go-work-sum` plugin adds the lines to the release PR instead: one
`<module> v<version>/go.mod h1:…` line for each module version the release PR
tags that the go command loads for a workspace module's requirement (`go.work`'s
`use` list) as the PR leaves it.

- It loads a requirement through the workspace's replacements, as `cmd/go`'s
  workspace mode applies them: `go.work`'s `replace` first, else the workspace
  modules' (their replacements of a module `go.work` replaces are ignored), a
  replacement of the one version before one of every version. A module replaced
  with a directory needs no line, since the go command reads its `go.mod` from
  there; one replaced with a released module version needs that version's.
- The files are read as the go command reads them (a carriage return is space; a
  comment runs to the end of the line), and a workspace the go command could not
  load fails the plugin and both checks rather than being skipped: a `use`
  outside the repository or without a `go.mod`, a `go.mod` or `go.work` it
  refuses (named by file and line), or two modules replacing one module version
  differently.
- The checksum is the go command's (`dirhash.Hash1` over the one file), of the
  released module's `go.mod` as the PR leaves it, which is the file its tag
  serves, since the release tags the PR's merge. The plugin reads each file as
  release-please's `buildChangeSet` writes it: the target branch's content
  through the PR's updates for that path.
- It writes `go.work.sum` as the go command does, keeping every other line,
  ordered by `module.Sort` with each version's checksums in string order, and it
  replaces a line for a version it sets.
- A version a workspace module's `go.sum` already holds, which none can for a
  version tagged moments before unless it was written by hand, gets no line, and
  the plugin removes any line `go.work.sum` holds for it: the go command keeps
  none for such a version (`cmd/go/internal/modfetch`'s `tidyGoSum` and
  `sumInWorkspaceModulesLocked`), and both checks hold `go.work.sum` to the
  same. Another `h1:` checksum in a workspace `go.sum` for a released `go.mod`
  fails the plugin and both checks, naming the file, since every workspace build
  refuses it (`haveModSumLocked`).
- A module required only outside the workspace (an `examples/server` module
  outside `go.work`'s `use` list that replaces the group's modules with their
  trees) keeps its checksums in its own `go.sum`. A released module nothing in
  the workspace requires gets no line: the go command never writes one for it,
  and once a workspace `go.sum` holds the checksum, the go command deletes such
  a line the next time it rewrites `go.work.sum`.

The line is right while the release PR is current. release-please pushes an open
release PR again only when its notes change, so a push that changes a `go.mod`
without a release note (a `chore(deps)` bump) would leave it behind main for
good; the config sets `always-update`, which `check-config` requires, and every
run of the release PR workflow rebuilds the release PR on main's head, whatever
the push changed. A release PR merged behind a push that changed a released
module's `go.mod` tags a merge whose `go.mod` is not the one the checksum was
taken from, and every workspace build then fails with
`verifying <module>@<version>/go.mod: checksum mismatch`.
`check-release-sums.mjs` guards both sides of the merge, with the same
computation over a tree, the release being what the merge changes in the
manifest against the target branch:

- `--pull-request`, the release PR check (`make release-pr-check` in [Local
  commands](interfaces.md#local-commands)), checks the open release PR's merge before it
  happens. It needs no particular checkout: it fetches the target branch and the
  release PR's branch (`release-please--branches--main`, the name release-please
  gives the one release PR of a manifest) from the remote as they are now,
  fetching the whole history first in a shallow clone.

  The branch must be release-please's build on the target branch's current head.
  release-please's vendored code-suggester (`build/src/util/code-suggester`)
  reads the target branch's head (`github/branch.js`, `getBranchHead`), commits
  the release PR's files onto it, up to 100 a commit, each commit the next one's
  only parent and every one with the release PR's title as its message
  (`github/commit-and-push.js`, `commitAndPush`; `github/create-commit.js`), and
  force-updates the branch to the last. release-please passes no author,
  committer or signature (`github.js`, `createPullRequest` and
  `updatePullRequest`), so GitHub authors each commit as the token's account,
  commits it itself as `web-flow` and signs it. So the commits the branch has
  and the target lacks must form one chain of single-parent commits of one
  message, and its base, the first one's parent, is the head it was built from.

  The check reads each commit from GitHub's API
  (`GET /repos/{owner}/{repo}/commits/{sha}`) and requires its author's account
  to be release-please's, its committer's to be `web-flow`, and its signature
  one GitHub verified. GitHub reports those accounts by the emails git recorded,
  which any client writes as it likes, so a commit pushed from a clone under
  release-please's and GitHub's identities (`noreply@github.com` reads as
  `web-flow`) reads as both; the evidence is the signature, which only a commit
  GitHub made carries, and on a commit GitHub made as `web-flow` the author
  names the account it made it for. release-please's account is the
  `RELEASE_PLEASE_AUTHOR` repository variable's, `github-actions[bot]` while it
  is unset, the account of the `GITHUB_TOKEN` the release PR workflow uses while
  no `RELEASE_PLEASE_TOKEN` secret is set; that secret's account authors the
  commits instead, and the variable must then name it. A commit pushed from a
  clone carries no signature GitHub verified, whatever identities it records,
  and one amended keeps its author but not its committer; one made through
  GitHub's web interface is committed and signed by `web-flow` too, so only its
  author tells it apart, and a web edit by the account `RELEASE_PLEASE_AUTHOR`
  names passes ([Security](security.md)).

  A base other than the target's head fails,
  `release PR built from <X>, main is at <Y>; wait for release-pr to rebuild it`,
  whatever the target's newer commits changed: the release PR workflow rebuilds
  the release PR only once the push's release workflow run has finished. A
  branch that is no such chain, or a commit of it GitHub did not make for
  release-please's account, fails as
  `release PR is not release-please's build: …` (no commit the target lacks, a
  merge, a root, a message unlike the rest, a commit another account authored,
  one `web-flow` did not commit, one without a verified signature); an answer of
  GitHub's it cannot read ends the check with status 2. On a current build the
  merge commit gets the branch's tree, so its release is what the branch changes
  in the manifest against the target, and its `go.work.sum` must hold the lines
  its released `go.mod` files require, which is what the tag will serve. One
  that changes no version fails, `release PR releases nothing`; no release
  branch on the remote or a fetch that fails ends the check with status 2. On
  success it prints the head it checked. `release-merge.mjs` runs the same
  check, and merges the release PR at that head once CI has passed on the merge
  ([Merging the release PR](#merging-the-release-pr)). With `--build-only` it checks only
  that the branch is release-please's build, on whatever head; the `release-pr`
  command runs that on the release PR it has just built, so a build the merge
  check would refuse fails that run.
- `--pushed <before>..<after>` with `--release-shas <json>`, which the
  `check-release-sums` command runs in the release workflow's `release-sums` job
  on every push to main once `release-please` has run, whatever its result,
  checks release commits, each a release PR's merge: its `go.work.sum` against
  the `go.mod` files its tags serve, the release taken against its first parent.
  The commits are those the push brought on main's first-parent chain whose
  manifest differs from their first parent's, and those release-please tagged
  (the `release-shas` output of the `release` command), each checked once; a
  feature merge that adds a module's manifest entry counts too, and needs no
  line unless a workspace module requires that version.

  A push that creates main has an all-zero `<before>`, and every commit in its
  history is new to the branch, releases made long ago or in another repository
  among them. The check then covers the releases that stand at `<after>`: for
  each path of the manifest there, the commit that gave it the version it still
  has, checked for the versions that stand. A release since superseded is left
  out, since nothing built at `<after>` reads its checksum and its commit cannot
  be changed. A commit in `release-shas` is checked whole, as on any push. The
  job says so first:
  `go.work.sum: the push created the branch at <after>; checking the releases its .release-please-manifest.json names, each at the commit that made it`.

  A commit releases only the versions whose tag (`<path>/v<version>`,
  `v<version>` for the root path `.`) doesn't already name a commit it descends
  from: a merge that carries in an earlier release, such as a branch's merge of
  main reaching main's first-parent chain by a fast-forward, releases nothing
  and says so
  (`go.work.sum: <sha> releases nothing: the versions its manifest changes are tagged on commits it merges (…)`),
  since the release commit it merges answers for those versions. A tag the clone
  lacks counts as none, so its version is checked. So a release whose tagging
  failed is checked all the same, by what the push changed rather than by its
  subject or release-please's outputs, and one a later push's run tags is
  checked again then. A push that changed no version and tagged nothing has
  nothing to check and says so. A mismatch fails the job with the lines to
  remove and add; the tags stand, since they are right and withholding them
  would fail every build (`unknown revision`). The `ci` job needs
  `release-sums`, so it doesn't run against a `go.work.sum` the go command would
  refuse. `--release-commit <sha>` checks one commit the same way, by hand.

## Merging the release PR

`release-merge.mjs` (`make release-merge` in [Local commands](interfaces.md#local-commands))
merges the open release PR from the merger's machine, with the merger's git
credentials and signing key. It stages the merge commit on a branch of its own,
`release-merge/<N>` for release PR #N, waits there for CI to pass on that very
commit, and only then moves the target to it. A target whose rules require
status checks takes that push with no bypass, since the commit carries them
([CI on the staged merge](#ci-on-the-staged-merge)).

1. It reads the account `RELEASE_PLEASE_AUTHOR` names and lists the open pull
   requests from the release branch into the target
   (`GET /repos/{owner}/{repo}/pulls`), refusing unless there is exactly one.
   Before that refusal it deletes the staging branches of release PRs no longer
   open ([Staging branches](#staging-branches)).
2. It runs `--pull-request`'s check, and refuses unless GitHub's head for the
   release PR is the head the check fetched, which differs when a rebuild lands
   between the two reads, and unless the release PR has the labels
   release-please finds a merged release PR by to tag it (the config's `label`,
   else `autorelease: pending`).
3. It reads the status checks the target requires: its rulesets'
   (`GET …/rules/branches/<target>`) and its branch protection's
   (`GET …/branches/<target>`), before it pushes anything.
4. When `release-merge/<N>` holds the merge an earlier run staged, with the
   parents, tree and message below, it takes that one and prints
   `release PR #<N>'s merge <M> is staged on release-merge/<N>`. Otherwise it
   makes the merge commit (`git commit-tree -S`): its parents are the target the
   check read and the head it passed, its tree is the head's, its message is
   `<title> (#<N>)`, the title being the first line of the build's commit
   message, which release-please gives the release PR, and it is signed with the
   key the clone's git config names.
5. Just before pushing, it refuses while a workflow run that rebuilds the
   release PR has yet to complete: a run of `--release-pr-workflow`
   (`release-pr.yml`), or a run of `--release-workflow` (`release-please.yml`)
   for a push to the target, whose completion starts one (`runs.mjs`).
6. It stages a merge it made with `git push --atomic`: the merge to
   `release-merge/<N>` under `--force-with-lease` at what that branch held
   (nothing, or a stale merge it replaces), with the target and the release
   branch held under `--force-with-lease` at the target the check read and the
   head it passed. It prints
   `staged release PR #<N>'s merge <M> on release-merge/<N>, where CI runs on it`.
7. It waits for CI to pass on the staged merge, reading every `--ci-poll` (15 s)
   up to `--ci-wait` (3600 s) ([CI on the staged merge](#ci-on-the-staged-merge)).
   Each read first reads the three refs: once the target or the release branch
   has moved, the merge is not the one to release any more, so it deletes
   `release-merge/<N>` under a lease at the merge and refuses.
8. Once CI has passed, it refuses again while a rebuild is to come, then pushes
   with `git push --atomic`: the target to the merge under `--force-with-lease`
   at the target the check read, the release branch held under
   `--force-with-lease` at the head the check passed, and `release-merge/<N>`
   deleted under `--force-with-lease` at the merge.

In both pushes the release branch's refspec names the head it is at, as does the
target's in the staging push, so git sends nothing for those refs and checks
their leases against the refs the remote advertises to the push. The leases
refuse a ref that moved before the remote advertised its refs; the remote
refuses a ref it is sent that moves as the push lands, since it updates the ref
from the commit it advertised; and `--atomic` makes either refusal the whole
push's. Nothing refuses a release branch that moves as the landing push lands,
since the push sends nothing for it: the refusal while a run that rebuilds the
release PR is to come keeps the release PR workflow's rebuilds out of that
window, which lasts from the remote's advertisement to the end of the push, and
the tool handles a rebuild that lands in it anyway (below). A ref that moves as
the staging push lands leaves a stale merge staged, which the wait for CI finds
and deletes. GitHub's own merge cannot hold the base:
`gh pr merge --match-head-commit` takes a precondition on the head alone, so a
push to main in the seconds after the check would be merged under the release PR
and released without a note naming it (ashtonian/pkg#478).

The landing push leaves the release branch where it is because GitHub handles a
push that merges a pull request and deletes its branch in either order, and when
it takes the deletion first it closes the pull request unmerged and never marks
it merged: 1 of 15 such pushes on a scratch repository, and the release
ashtonian/pkg#588 reports. With the branch left, GitHub marked the pull request
merged by the push, with the pushed commit as its `merge_commit_sha` and GraphQL
`mergeCommit`, 1.5 to 2.5 seconds after the push landed, in 12 pushes of 12,
without showing it closed unmerged first; where the repository deletes merged
branches (`delete_branch_on_merge`), GitHub then deleted the branch, 2 to 4
seconds after the push, and the pull request stayed merged (ashtonian/pkg#588).

The tool judges each push by the refs the remote holds afterwards
(`git ls-remote`), not by `git push`'s report, which can show a ref of a refused
atomic push as updated. With the target at a commit that lacks the merge,
nothing merged, and it names the ref that moved. With the target at the merge,
or past it (another push landed on it before the tool read the refs, and it
prints `main moved on to <X> after the merge <M> landed`), it reads the release
PR (`GET …/pulls/<N>`) once a second, up to `--merged-wait`, reading again after
an answer GitHub fails or does not give within the request's deadline, and
prints `merged release PR #<N> as <merge> onto <main>` once GitHub shows it
merged as the merge.

Should GitHub keep showing the release PR closed unmerged, or open at a head
other than the one merged, for `--settle-wait`, the release is on the target and
release-please will not tag it, since it tags only a release PR GitHub shows
merged. The tool then lands the release where it is, with nothing more in it,
provided the target is still at the merge, since a merge onto a later push would
release that push's commits under the release PR's notes:

- It merges onto the merge a head the target lacks that has the merge's tree,
  signs that second merge as it signed the first, stages it on the staging
  branch of the release PR that lands it and waits for CI there as it did for
  the first, pushes it under the same leases, and waits for GitHub to show that
  release PR merged as it.
- A release PR open at a moved head, which is a rebuild that landed with the
  push and so was built on the target the check read, is merged at that head
  when the head has the merge's tree.
- GitHub refuses to reopen a pull request closed with its head in its base,
  whatever its branch holds since
  (`422 state cannot be changed. These commits are already merged`,
  ashtonian/pkg#588). So for one closed unmerged, the tool pushes the release
  branch at a new commit on the merged head with the merge's tree and the
  release PR's title, opens a release PR from it with the closed one's title,
  description and labels (`POST …/pulls`, then `POST …/issues/<M>/labels`), and
  takes those labels off the closed one (`DELETE …/issues/<N>/labels/<label>`),
  so that the `release` run of the first merge stops waiting for it
  (`merged-release.mjs`). release-please tags the second merge with the release
  PR's notes.
- A moved head with another tree, CI that does not pass on the second merge, or
  a step GitHub or the remote refuses, stops it naming the merge on the target,
  for a person to land ([Release PR left unmerged](operations.md#release-pr-left-unmerged)).

A refusal prints `error: …` and `release PR #<N> not merged` (or
`nothing merged`) and exits 1: CI that failed, has not passed within
`--ci-wait`, or ran on a merge the target or release branch moved past is a
refusal. An answer it cannot read, a merge commit it cannot sign, a pushed merge
GitHub does not show as the release PR's within the bound, or a release it
cannot land exits 2. Run through make, each of these is make's
`Error <status>`, and make itself exits 2. `--dry-run` pushes and deletes
nothing. With a merge staged it prints CI's state on it and the landing push;
otherwise it refuses as the merge does while a rebuild is to come, and prints the
`git commit-tree`, staging `git push` and landing `git push` commands instead of
running them.

### Staging branches

No `release-merge/<N>` outlives its release. Landing deletes it, a new merge
staged for the same release PR replaces it, and a merge the target or the
release branch moved past has its branch deleted. Each run that is not a dry run
also reads the release PR of every `release-merge/<N>` other than its own, and
deletes the branch when GitHub shows that pull request merged, closed or gone:
`release PR #<N> is closed, so the merge release-merge/<N> stages for it lands nowhere`.
A branch under the prefix that names no number is left alone. A deletion the
remote refuses, or a release PR GitHub does not answer for, only warns, and the
next run tries again.

## CI on the staged merge

Merging the release PR tags it: the push's release workflow run creates the tags
before its own CI starts, and a published Go module version can't be taken back.
So the merge lands only once CI has passed on that very commit, staged on
`release-merge/<N>`. The consumer's CI workflow runs on a push there:

```yaml
on:
  push:
    branches: ['release-merge/**']
```

The staging push is the merger's own, so it starts the run as any push does,
unlike a release PR opened with the job's `GITHUB_TOKEN`, which starts none. A
check the target requires counts a check run on the commit whatever branch it
ran for. GitHub's *About protected branches*: "After all required status checks
pass, any commits must either be pushed to another branch and then merged or
pushed directly to the protected branch." On a scratch ruleset with no bypass
actor, an unchecked direct push was refused
(`GH013 … Required status check "…" is expected`), and a commit whose push run
on another branch passed the check was then accepted.

`ci-verdict.mjs` reads two things on the merge, and both must pass:

1. **The CI workflow's run.** The newest run of `--ci-workflow` (`ci.yml`) on the
   commit that says something
   (`GET …/actions/workflows/<file>/runs?head_sha=<M>`), by its latest attempt.
   Success passes. Failure, timed out or could not start fails. A run not yet
   complete is pending. A cancelled or skipped run says nothing, and an older
   run decides; with none, CI is pending. A workflow GitHub does not know (404)
   has no runs.
2. **Each status check the target requires.** Its rulesets'
   `required_status_checks` (`GET …/rules/branches/<target>`), and its branch
   protection's (`GET …/branches/<target>`) unless that enforces nothing. A
   check that names an app (`integration_id`, `app_id`) is that app's check run
   of that name; one that names none is any app's check run, else the commit
   status of that context (`GET …/commits/<M>/status`). Success, neutral and
   skipped pass; another conclusion, or a status of `error` or `failure`, fails;
   a check run queued or in progress, a pending status, or none reported yet is
   pending.

A failure refuses at once (`error: CI failed on <M>: …`). The merge stays
staged, so rerunning what failed and then the tool lands it. Pending is waited
out, printing `waiting for CI on <M>: …` whenever what it waits on changes; at
`--ci-wait` it refuses with the last state
(`error: CI has not passed on <M>, staged on release-merge/<N>, after <s> s: …`),
and running it again keeps waiting on the same merge. A CI workflow with no
trigger on `release-merge/**` shows as `no run of ci.yml on <M> says anything yet`
until the wait runs out. An answer GitHub fails (a 5xx, a timeout) is read
again; any other error exits 2. Passing prints
`CI passed on <M>: ci.yml run <id> (<url>), with the required checks '<context>' (<url>), …`.

The run on the staged merge is the release's CI. When the CI workflow's
acceptance job records on a push to `release-merge/**`, acceptance's `verify`
in the push that lands the merge reuses that run's jobs ([Push
acceptance](../acceptance.md)), so the release's push to the target does not run them twice.

`--skip-ci-check` (`make release-merge RELEASE_MERGE_SKIP_CI=1`) stages nothing
and pushes the merge straight to the target, for an operator who has to release
with the Actions API down or CI red. It skips no other check, prints
`warning: merging without CI (--skip-ci-check): <M> goes to main unstaged, with no CI run on it, which a branch that requires status checks refuses unless the pusher may bypass them`,
and holds for that one merge.

## Creating releases

`run.mjs` does what `release-please-action` does: it creates the GitHub releases
a merged release PR describes (`--skip-github-pull-request`, the `release`
command), or opens or updates the release PR (`--skip-github-release`, the
`release-pr` command), and writes the step outputs. It loads the config and
manifest from the repository's default branch on GitHub. When that branch's
config doesn't name `first-parent` or `go-work-sum`, the runner adds the plugin
anyway and logs a warning. Either way the runner puts `first-parent` ahead of
the config's other plugins, so a plugin that rewrites messages (`sentence-case`)
runs after it has found each merge's entry, and `go-work-sum` after them, so it
sees every update a plugin adds. Only release-please's merge plugin, which joins
the candidates' updates into the release PR's, runs after it.

In the `release` command's run, which creates releases for the pushed commit
`GITHUB_SHA`, `run.mjs` first waits for GitHub to show the release PR that
commit merged, if it merged one, merged as that commit (`merged-release.mjs`). A
commit merged a release PR when its subject names a pull request,
`<title> (#<N>)`, that GitHub shows into the target with every label
release-please finds a merged release PR by (the config at that commit).
release-please finds the release PRs to tag by listing merged pull requests, and
GitHub marks a release PR `release-merge` pushed merged seconds after the push,
so without the wait the run could tag nothing, and the `ci` the push runs next
would fail without the tags its `go.mod` files require. It reads the pull
request once a second, up to `merged-wait`, reading again after an answer GitHub
fails or does not give in time, and fails the job naming it when GitHub does not
show it merged by then. A pull request GitHub shows merged as another commit was
not merged by this push, and it waits for none, nor for one that loses those
labels while it waits, as a release PR `release-merge` replaces does; nor for a
pull request merged through GitHub, which GitHub shows merged before the push's
run starts.

The `release` command reads no history. The `release-pr` command fetches the
target branch into the checkout and reads its whole first-parent history there
(`first-parent: history at <sha> (origin/main), N branch commits mapped to their merges`),
so its checkout needs `fetch-depth: 0`.

## Publication

A release workflow can publish one release path's releases to npm: say a
TypeScript SDK, `@scope/sdk`, versioned with the `core` module and released at
`core/vX.Y.Z`. npm provenance attests the run's own commit, so a run publishes
only the release tagged at its push's head commit, whichever run's `release`
command created the tag. Three commands and the workflow's own jobs do it:

- `select-publication`, in the `sdk-release` job, selects the stable release of
  `release-path` tagged at the push's head (its `tag` output, empty for none),
  and lists in `refusals` one line for each release no run publishes:
  - a release tagged at a release commit the push brought before its head, which
    has no run of its own;
  - a pre-release at the head, in the push, or tagged by this run before the
    push: publication is stable-only;
  - a release the run's `release` command tagged at a commit an earlier push
    brought (that push's run was cancelled before its own `release-please` job
    ran, or ran it after this one), once no push run of `workflow` on that
    commit publishes it. It reads that commit's push runs and their latest jobs
    from the Actions API ([Release workflow runs](operations.md#release-workflow-runs) has
    the table), and refuses the release when no run publishes it, when the
    commit has no push run, and when the runs cannot be read (no token, an HTTP
    error, a timeout or a malformed answer), the reason in the refusal;
  - on a push that creates main (an all-zero `before`), the release that stands
    before its head: the one tagged at the commit that gave `release-path` the
    version the manifest still names. A run on that commit, from before main was
    last deleted, may have published it, so it is looked up in the same way and
    refused when no run is known to have. The releases it superseded are not
    looked up, and the job's log says so.

  A release this run tagged at a commit after the push's head is that push's
  run's to select. Each refusal names the dispatch that publishes the release
  from its tag:
  `gh workflow run <workflow> -R <owner>/<repo> --ref <tag> -f tag=<tag> -f publish=true`,
  which publishes it from its tag. A pre-release's says to delete its tag and
  GitHub release, or release a stable version.
- The consumer's `publish` job publishes the selected release once the push's
  `ci` has passed, or, dispatched, the release its `tag` input names.
- An `unpublished` job fails the run with an error for each line of `refusals`,
  whatever else the run did.
- `check-published`, in the `published` job after every other job, whatever
  their results, reads the remote's tags at the push's commit as they are then,
  so a release another run tagged after this run's selection counts too. It
  passes when no release is tagged there, when `publish-result` is `success`, or
  when the registry holds the version (`GET <registry>/<package>/<version>`,
  30-second deadline, a 404 meaning not published), which a dispatch, an earlier
  attempt, or this publish job before a later step failed may have published.
  Otherwise it fails with an error annotation titled
  `<package> release not published`, naming what `publish` did and the dispatch.
  A pre-release tagged there fails as stable-only; a registry it cannot read
  leaves the release unpublished.

The runs `select-publication` reads are the contract between the action and the
release workflow. A completed run whose jobs it cannot match counts as not
publishing, so an earlier release only that run could have published is refused.
A run still in progress counts as publishing until a job it matches shows
otherwise, so a workflow that renames those jobs has an earlier release taken
for published while its run is under way. That run's own `published` job is the
backstop: `check-published` reads the tags and the registry, no job names, and
fails the run, naming the dispatch, if it ends without publishing the release.
The release workflow must:

- be the file `workflow` names, by default the running workflow (from
  `GITHUB_WORKFLOW_REF`), matched by its path `.github/workflows/<file>`, never
  its runs' names;
- run on `push` to main and be dispatchable (`workflow_dispatch`) with inputs
  `tag` (string) and `publish` (boolean), the dispatch publishing the release
  `tag` names from that tag when `publish` is true. Its `publish` job checks the
  tag out and publishes it, so the run's commit is the release's, which is what
  provenance attests;
- have jobs with the ids `release-please` (the `release` command),
  `release-sums` (`check-release-sums`), `sdk-release` (`select-publication`)
  and `publish`, none with a `name:`, since the jobs API names a job by its name
  and `runs.mjs` matches these ids;
- give `sdk-release` a top-level step named exactly
  `Selected a release to publish` that runs only when the selection step's `tag`
  output is non-empty. The Actions API shows a job's steps, not its outputs, nor
  the steps inside a composite action, so a later run learns from this step's
  conclusion whether this run selected a release;
- gate `ci` on `release-please` and `release-sums` succeeding, and `publish` on
  `sdk-release` and `ci` succeeding with a non-empty `tag`, as [Release
  workflow](interfaces.md#release-workflow) shows; a run whose `release-sums` failed never
  publishes, since a rerun fails it again.
