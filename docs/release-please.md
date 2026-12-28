# release-please

## Overview

`ashtonian/go-ci-actions/release-please` runs
[release-please](https://github.com/googleapis/release-please), at the version
its lockfile pins ([External dependencies](#external-dependencies)), for a Go
monorepo whose modules release together from one manifest, with plugins the
stock `release-please-action` cannot load, and the checks a release depends on.
It is a composite action: it sets up Node.js and runs the tool its `command`
input names from the action's own directory. The tools also run outside Actions,
from a checkout of this repository at the commit a consumer pins ([Local
commands](#local-commands)).

What it adds to release-please:

- **First-parent release notes.** A pull request lands as a merge commit whose
  subject is conventional (`fix(core)!: … (#12)`), and the commits on its branch
  are conventional too. release-please reads the target branch's whole history,
  so it would list each change once per branch commit and again as its merge.
  The `first-parent` plugin keeps the merge: release notes and version bumps
  come from main's first-parent history, one entry per pull request, with what
  its branch commits call for folded in ([First-parent release
  notes](#first-parent-release-notes)). A repository that batches unrelated
  changes in one pull request lists the branch commits instead ([Entries by
  commit](#entries-by-commit)).
- **Linked Go module versions** that read first-parent's commits ([Linked
  versions](#linked-versions)).
- **`go.work.sum` in the release PR.** The `go-work-sum` plugin writes the
  `go.mod` checksums a release requires, and two checks hold the release PR's
  merge and each release commit to them ([go.work.sum](#goworksum)).
- **A release PR body that reads back.** release-please 17.13.1 reads a merged
  release PR's body as HTML and loses releases; the action reads it as the
  Markdown release-please writes ([Release PR body](#release-pr-body)).
- **Checks around a release**: the pull request's commit messages ([Commit
  messages](#commit-messages)), the configuration
  ([Configuration](#configuration)), the release PR's provenance, and the npm
  publication of a release tagged at a push's commit
  ([Publication](#publication)).
- **A local merge of the release PR**, `release-merge.mjs`, which merges the
  head the check passed onto the main it read and nothing else, staged on a
  branch of its own until CI has passed on that very commit, so a default
  branch that requires status checks needs no bypass for it ([Merging the
  release PR](#merging-the-release-pr)).

The consumer's config names the `first-parent` and `go-work-sum` plugins, which
`check-config` requires, so the stock action, which cannot load them, refuses
the config (`Unknown plugin type: first-parent`) instead of producing duplicate
notes.

### Commands

Each command runs in a job of the consumer's own workflows
([Workflows](#workflows)):

- `release`: in the release workflow's `release-please` job, on every push to
  main. It waits for GitHub to show the release PR the push merged, if it merged
  one, merged as the pushed commit, then creates the GitHub releases and tags
  every merged release PR describes. Outputs `releases-created`,
  `paths-released` and `release-shas`.
- `release-pr`: in the release PR workflow, once a push's run of the release
  workflow has completed. It opens the release PR, or rebuilds it on main's
  head, and when it opened or updated one, checks that the branch is
  release-please's build. Outputs `prs-created`, `pr` and `prs`.
- `check-commits`: on every pull request event. It fails naming each commit, or
  the commit override, whose type, `BREAKING CHANGE` notes or issue references
  the release notes would lose, or whose `Release-As` footer release-please
  refuses.
- `check-config`: on pull requests. It checks the release-please configuration
  and the files a release moves, then simulates a release of every package.
- `check-release-sums`: in the release workflow's `release-sums` job. It checks
  the `go.work.sum` of each release commit the push brought or `release` tagged.
- `select-publication`: in the release workflow's `sdk-release` job. It selects
  the release of `release-path` this run publishes to npm, and refuses those no
  run can. Outputs `tag` and `refusals`.
- `check-published`: in the release workflow's `published` job, after every
  other job. It fails when a release tagged at the push's commit was neither
  published by this run nor is on the registry.

Merging the release PR is not a command: `release-merge.mjs` runs locally
(`make release-merge`), since it pushes a merge commit signed with the merger's
key.

### The action step

The action runs on Linux and macOS runners, hosted or self-hosted. On Windows
it fails at once, saying so: npm is a script there that only a shell runs, and
this repository has no Windows runner to test the tools on. Its CI runs the
action on Linux.

The composite action runs `actions/setup-node` v7.2.0 with `node-version`
(default `lts/*`), which puts that Node.js on `PATH` for the later steps of the
job too; with `node-version` empty it skips the setup and uses the `node` and
`npm` already on `PATH`. Its one step, `action.mjs` (which runs `step.mjs`),
reads the inputs from its environment, refuses an input without a default that
the command does not read and an empty one it needs ([Action
inputs](#action-inputs)), and runs each tool with `node` from the action's
directory, its arguments passed as an array and never through a shell.

`release`, `release-pr`, `check-commits` and `check-config` load release-please,
so the step installs it first: `npm ci --ignore-scripts --no-audit --no-fund` in
the action's directory, from `release-please/package-lock.json`, which pins
release-please and every package below it with its integrity hash, and
runs no dependency's install scripts. The install writes the lockfile's SHA-256
to `node_modules/.installed-lockfile`, and a later step of the same job that
finds it there installs nothing. With `npm-registry: auto` it installs through
the runner's npm registry cache when one is configured and answers `/-/ping`
(`lib/policy.cjs`), unless the job's environment already names a registry;
otherwise from the registry npm is configured with. `check-release-sums`,
`select-publication` and `check-published` import nothing of release-please and
run with Node.js and git alone.

Each tool gets the token its command needs, as `GITHUB_TOKEN`: `token` for
`release`, `release-pr`'s release-please run and `select-publication`,
`check-token` for `release-pr`'s build check, and none for the others. Every
process the step starts, `npm ci` included, gets only these of the job's
environment, each by its exact name (matched case-insensitively, since proxies
are often set lowercase):

- what Node.js, npm and git need to run: `PATH`; `HOME`, `USER` and `LOGNAME`,
  where their configuration and caches live, and `XDG_CONFIG_HOME` and
  `XDG_CACHE_HOME` where those are elsewhere; `LANG`, `LANGUAGE`, `LC_*` and
  `TZ` (release-please dates a release's notes in local time); `TMPDIR`,
  `TEMP` and `TMP`, which Node.js takes its temporary directory from; and
  `TERM`, `CI`, `NO_COLOR` and `FORCE_COLOR`, which decide whether output is
  colored;
- the network settings of the runner: `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`,
  `ALL_PROXY`, `NODE_USE_ENV_PROXY`, and the certificates it is reached
  through, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, and git's
  `GIT_SSL_CAINFO` and `GIT_SSL_CAPATH`;
- of the run's description, what the tools read: `GITHUB_ACTIONS` (whether to
  write annotations), `GITHUB_REPOSITORY`, `GITHUB_API_URL`,
  `GITHUB_GRAPHQL_URL`, `GITHUB_SERVER_URL` (the only origin git sends the
  token to) and `GITHUB_SHA` (the pushed commit `release` waits for
  GitHub to show a release PR merged as). The step reads `GITHUB_EVENT_NAME`,
  `GITHUB_EVENT_PATH`, `GITHUB_BASE_REF`, `GITHUB_WORKFLOW_REF` and
  `RUNNER_TEMP` itself and passes what it takes from them as arguments; each
  tool writes its outputs to a `GITHUB_OUTPUT` of its own;
- for `npm ci` alone, npm's configuration (`NPM_CONFIG_*`) and the registry
  cache's.

Everything else stays with the step: the action's inputs (`INPUT_*`),
`GITHUB_TOKEN`, `GH_TOKEN`, the files that change later steps (`GITHUB_ENV`,
`GITHUB_PATH`, `GITHUB_STATE`, `GITHUB_STEP_SUMMARY`), the run's OIDC and
Actions service credentials (`ACTIONS_ID_TOKEN_REQUEST_*`, `ACTIONS_RUNTIME_*`,
`ACTIONS_RESULTS_URL`, `ACTIONS_CACHE_*`), every other `GITHUB_*`, `RUNNER_*`
and `GIT_*` variable, among them credentials a job sets under those names
(`GITHUB_PAT`, `RUNNER_TOKEN`, `GIT_ASKPASS`, `GIT_SSH_COMMAND`,
`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT` and its keys and values), and any
secret the job's `env` holds, such as `NODE_AUTH_TOKEN` or a storage endpoint,
so release-please's dependency tree sees none of them. A tool that needs
another variable gets it as an input.

The commands that install release-please also refuse a checkout at `path` that
keeps the credentials `actions/checkout` persists by default, before they
install anything: its dependencies run in that checkout, and a token in its git
configuration is as readable to them as one in their environment. The step
looks (`git-auth.mjs`) for what checkout v7.0.1 writes, an `includeIf` entry
naming a `git-credentials-<uuid>.config` under `RUNNER_TEMP`; for the
`http.<server>/.extraheader` earlier majors write into the clone itself; and
for the `core.sshCommand` an `ssh-key` sets. So every checkout before the action
sets `persist-credentials: false`. The git fetches of `release-pr` then
authenticate with the token the tool was given, in the environment of that one
git process and for `GITHUB_SERVER_URL`'s origin alone, so a private repository
needs no kept credentials either; its `origin` must be an HTTPS URL, which
checkout sets unless it is given an `ssh-key`. `check-release-sums`,
`select-publication` and `check-published` load nothing of release-please, and
accept a checkout that keeps its credentials: in a private repository their own
git reads (a shallow clone's history, the remote's tags) need them. The step
looks at the checkout at `path` alone, not at others the job made.

The tools write their step outputs to a file of their own under `RUNNER_TEMP`;
the step writes the command's outputs as the action's, kebab-case, after the
command ends, whether it passed or failed, each empty where the tool wrote none.
`release` writes its outputs once every release is created, so a failed
`release` leaves `release-shas` empty, and `release-sums` checks the pushed
range alone. The step's exit status is the tool's: for the
checks, 1 for a finding or a refusal and 2 for a check that could not run;
`run.mjs` exits 1 on any failure. An input error or a failed install exits 2
with an error annotation titled `release-please`.

### Release flow

```text
pull request ──► check-commits, check-config
     │ merged as a merge commit
     ▼
push to main ──► release workflow (on: push)
                  release-please (release) ─► release-sums (check-release-sums) ─► ci ─► publish
                         └─► sdk-release (select-publication) ─────────────────────────┘
                                   └─► unpublished (each refusal)
                  published (check-published), after every other job
                 run completes ─► release PR workflow (on: workflow_run) ─► release-pr
release PR ──► release-merge.mjs (local): the signed merge, pushed to release-merge/<N> ─► CI (on: push) passes on it
                 ─► release-merge.mjs: that merge, pushed to main ─► that push's run tags it
```

## Release notes

### First-parent release notes

For each release path, the plugin's `processCommits` hook, which runs before
versions and notes are computed, takes the conventional commits release-please
gathered for that path and:

- keeps commits on main's first-parent chain: merge commits, release commits,
  anything pushed to main directly;
- drops each commit a merge brought in when the merge has a header: the plugin
  parses the merge's whole message with release-please's own
  `parseConventionalCommits`, as release-please does, and takes the entry its
  first line gave (the parser can respace it), not a trailer such as
  `Co-authored-by:` that it parses into an entry of its own. In a path the
  merge's changes reach, that entry takes over what the dropped commit calls
  for:
  - its type, when that ranks higher (`feat` over any other type the changelog
    shows, over hidden types such as `chore`, `refactor` and `test`), so a
    feature merged as `fix(…)` still bumps the minor version and a fix merged as
    `refactor(…)` still cuts a release and is listed. The job warns when this
    happens;
  - its `BREAKING CHANGE` notes. A breaking branch commit still raises the
    version, and its description replaces the note the merge's `!` gives it,
    which only repeats the subject;
  - its `Release-As` footer;
  - its issue references (`Closes #215`), one per issue.

  A branch commit that a revert on the same branch undid (git's
  `This reverts commit <sha>`), and the revert, take nothing over.

  The subject names the whole pull request, and a batched one changes each
  release path differently: a breaking change to `core`, a fix to
  `core/provider`, only a test of `core/client`. So where the merge's branch is
  complete in a path, its branch commits there decide its type and whether it
  breaks, and the subject's type and `!` count for nothing more. A pull request
  whose `feat(core)!:` merge also brought `test(core/provider): …` lists
  `core/provider` as a hidden `test` entry, which cuts no release, and its `!`
  is dropped from that entry's header, since the changelog writer would
  otherwise read it as a breaking change. The branch is complete in a path when
  each of its non-merge commits whose files release-please would list there (its
  own split by path, nested paths and `exclude-paths` included, read from git)
  reached the plugin as a conventional commit, or reads as one from git (see
  below). It is not when one is a commit release-please's parser can't read
  (`wip`, `fixup! …`).

  Elsewhere the subject is a floor the branch commits only raise: in a path
  where the branch is not complete, and in every path for a subject that claims
  more than its branch shows anywhere. That is a subject type that no branch
  commit's type ranks as high as, or a `!` (or `BREAKING CHANGE` footer) with no
  breaking branch commit. A pull request whose subject says `feat(core)!:` over
  unmarked branch commits breaks as before, so mark the breaking branch commit
  itself when a pull request reaches more than one release path.

  In a path the merge's net changes don't reach, a branch commit there was taken
  back before the merge, so nothing takes it over;
- drops every branch commit of a merge whose own pull request sets
  `BEGIN_COMMIT_OVERRIDE`: release-please lists that merge as the override,
  which its author wrote to stand for the whole change (as ashtonian/pkg#60 and
  ashtonian/pkg#62 did). A commit carrying the override of a stacked pull
  request, one merged into this one's branch, folds into the merge it landed
  through like any other branch commit;
- keeps a branch commit whose merge has no header, so a change is duplicated
  rather than lost: a merge whose message release-please can't parse (a subject
  that is not conventional, such as a bare `Merge pull request #1 from …`, or a
  body line release-please cannot indent: [What release-please cannot
  read](#what-release-please-cannot-read)), and a merge release-please lists
  without an entry the plugin can take as its header (with a warning). GitHub's
  older default merge message, `Merge pull request #9 from a/b` above the pull
  request's title, counts as that title when it is the message's one
  conventional entry. When the title breaks (`feat(core)!: …`), release-please
  lists no entry for the merge at all, because it starts an entry only at a
  header without `!`. So the plugin's `preconfigure` hands release-please the
  title alone as the merge's message, and release-please lists it as the merge's
  entry, with the merge's files, in each path the merge reaches; a second
  paragraph that is not one conventional line is not taken as a title. Merge
  settings that make a merge's subject the pull request's title, with an empty
  message ([Commit messages](#commit-messages)), give new merges their header on
  their first line;
- keeps a commit newer than the history it read, which it cannot place;
- drops the commits that a release path's files shipped in while another path
  held them. A module split out of another, as `core/client` out of `core`,
  lists what changed below it since `core` last released, the merge that split
  it included; the changes up to that release are in `core`'s notes.
  release-please lists every change under the config the release reads, so
  without this the split module would list them again, and `core`, which no
  longer holds the files, would not list the ones it never released.

  The runner reads this from the config's and the manifest's history on the
  target branch's first-parent chain (`config-file`, `manifest-file`). Another
  path holds a path's files while the config does not name the path, as
  release-please splits a commit: the longest other path the path lies in,
  unless that one excludes it (`exclude-paths`), or the root path when no other
  contains it, unless the root excludes it. A release is a commit that changes
  the version the manifest gives the holder or the path itself; a manifest's
  first version of a path is where it starts, not a release. At the last commit
  that took the files back from their holder, by naming the path or by the
  holder excluding it, the path starts after the last release of its files
  before that commit, its own or its holder's. A release in that same commit is
  of the holder without the path's files.

  A path without such a release keeps everything: one whose holder never
  released, one no other held, as each path of the config's first version, and
  a module added later beside the others. Its first release goes back as far as
  release-please reads, so a repository that adopts the config after its
  modules have released sets where that ends ([release-please
  configuration](#release-please-configuration)). Paths with the same commits
  keep what the earliest of their starts keeps, and all of them when one has no
  start.

`processCommits` is not told which path it is handling. release-please calls the
plugin's `preconfigure` hook first, with each path's commits, and then hands
`processCommits` its own parse of one path's; the plugin parses each path's
commits in `preconfigure` the same way and finds the path by the parse.
`preconfigure` also adds to each path's commits the branch commits read from git
that touch it (below), and release-please parses that same list, so two paths
share a parse only when they hold the same commits. A merge then counts as
complete only when it is complete in each of them. A branch commit
release-please cannot parse leaves no trace in a parse, so it can leave two
paths' parses alike, and the merge incomplete in both. If no path matches, the
job warns and every merge's subject stays a floor.

release-please cuts the commits it gathers at each path's last release in
history (date) order, so a branch commit older than that release, on a pull
request merged after it, never reaches the plugin. ashtonian/pkg#372's breaking
commit predated its module's 0.5.0 release that way, and its `BREAKING CHANGE`
description was lost. The plugin reads those commits from git instead: in
`preconfigure`, where it knows the path, it adds to each path's commits each
branch commit of a merge listed there that touches the path and that
release-please did not list, which release-please then parses like a listed one.
So when every branch commit of a batch predates the last release, as
ashtonian/pkg#533's did a linked group's 0.23.0, each linked module still lists
the breaking notes of the commits that touch it. Such a commit's pull request
description is not read, so a stacked pull request's `BEGIN_COMMIT_OVERRIDE`
does not replace it.

### Entries by commit

One entry per pull request suits a pull request that makes one change. Where one
batches several, its title says little in any one module's changelog. Set
`entries` on the plugin to list the branch commits instead:

```json
"plugins": [{"type": "first-parent", "entries": "commits"}, "go-work-sum"]
```

| `entries` | A merged pull request is listed as |
|---|---|
| `"merges"` (default) | its merge, with what its branch commits call for folded in |
| `"commits"` | each of its branch commits, in the paths whose files that commit changes |

With `"commits"`, each commit's own type decides the version, and the pull
request's title counts for nothing, so it needs no conventional form. In both
modes a branch commit older than a path's last release is read from git and
counts toward the next one. Four rules cover the rest:

- **The merge is listed after all** in a path where none of its branch commits
  is a conventional commit, so that a change is listed under the title rather
  than lost. The job warns, naming each commit release-please cannot read.
- **A pull request's own `BEGIN_COMMIT_OVERRIDE`** still stands for all of it, in
  every path the merge changes. The override of a pull request stacked on the
  branch is listed once, beside the branch's other commits.
- **A change the branch took back is not listed**: a commit and its revert, or a
  commit in a path where the merge changes nothing.
- **Other merges made on the branch**, such as main merged into it, are not
  listed. The commits they bring are.

### What release-please cannot read

release-please drops a commit its parser cannot read, and with it the commit's
type, `BREAKING CHANGE` notes and references, logging only
`commit could not be parsed` at debug level; of several `BREAKING CHANGE` notes
in one message it can read, it keeps the last. Nothing fails.
`commit-messages.mjs` reads a message as release-please does: `entries` splits
it into the texts release-please parses one by one (each
`BEGIN_NESTED_COMMIT … END_NESTED_COMMIT` block is one; the rest splits at a
blank line followed by a header of a standard type, `feat`, `fix`, `docs`,
`style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore` or `revert`, without
`!`), and `messageProblems` parses each with release-please's parser and names
what release-please would lose or refuse:

- an entry it cannot parse, with the parser's error. A subject that is not a
  conventional header (`type: description`, with an optional `(scope)` and `!`)
  fails. A body line whose first word runs straight into `(`, with another `(`
  or the line's end before its `)`, reads as a footer token with a scope and
  fails the parser: `parse_decimal(CAST('10.50' AS BLOB)) was '10.5', …` at the
  start of a line gives `unexpected token '(' at 4:19, valid tokens [)]`, and is
  how ashtonian/pkg#287 lost its breaking note (ashtonian/pkg#289). Since
  17.12.0, release-please then indents each such line by one space, which makes
  it body text, and parses the message again; `messageProblems` does the same,
  and reports the second parse's error. Finding those lines, release-please ends
  the first word at any Unicode space and a line at a line feed only, while the
  parser ends a word only at a space, tab, vertical tab, form feed, no-break
  space or byte order mark, and a line at a lone carriage return too. So a line
  still fails the whole message when its first word holds another Unicode space
  (a thin, narrow no-break or ideographic space, often pasted from a document),
  or a lone carriage return comes before the word or before its `)`;
- an entry with more than one `BREAKING CHANGE` or `BREAKING-CHANGE` footer or
  paragraph, of which release-please keeps the last;
- a header after a blank line within one entry: a `type(scope)!: ` header, at
  which release-please does not split, or any header inside a nested commit. The
  entry before it absorbs it, and either loses its own breaking note to the
  header's footer or drops the header's entry altogether;
- a `Release-As` footer whose value is not a SemVer version alone, with a
  leading `v` or without: `1.2.3.4`, `1.2.3 (final)`, `next`. This one fails.
  release-please versions a release from the first `Release-As` footer of the
  newest commit that has one, and since 17.13.0 the run that reads such a value
  ends with `invalid Release-As version`.

Two places use it:

- `check-commits.mjs`, which the `check-commits` command runs on every pull
  request event, each edit of its description included. It reads every commit
  `--head` brings onto `--base`, and the commit override in the description, and
  fails naming each with a problem, the parser's error included. Merges are not
  read: a merge carries no release note of its own. Nor are a commit and its
  revert within the range, which the plugin reads as nothing. release-please
  reads a pull request's override in place of each of its commits, so with one,
  the commits' problems are warnings and only the override's fail.
- The plugin warns, for each merge among a path's commits, about every branch
  commit release-please cannot read whole, naming the merge whose entry lacks
  it, unless the merge's own pull request sets an override.

### Commit messages

Releases are cut from [Conventional
Commits](https://www.conventionalcommits.org) (`feat(core): …`,
`fix(core/provider): …`). Each commit counts toward the release paths whose
files it touches; `feat` raises the minor version and `fix` the patch, and a
breaking change raises the major version, or the minor while a module is at `v0`
and the config sets `bump-minor-pre-major`. `check-commits` fails a pull request
that breaks the rules below, and its summary links them as the version that ran
has them: at the ref the workflow pins, which the runner's download directory
(`_actions/<owner>/<repo>/<ref>`) names, or at `main` from a checkout of this
repository.

The rules are for the plugin's default, one entry per merge. With
[`entries: "commits"`](#entries-by-commit) the merge's subject and message are
free, and rules 2 to 6 hold.

1. **Land each pull request as a merge commit**, main its first parent, with a
   conventional subject that summarizes the whole change, `!` included when
   anything breaks: the pull request's title and number, `feat(core)!: … (#12)`,
   and an empty message.
   `gh api -X PATCH repos/<owner>/<repo> -f merge_commit_title=PR_TITLE -f merge_commit_message=BLANK`
   makes that GitHub's default for merge commits, and
   `gh pr merge <N> --merge --subject "<title> (#<N>)" --body ""` writes the
   same. The merge's diff must hold the change itself, not only a later merge of
   main into the branch.
2. **Write each branch commit as a conventional commit, and mark the breaking
   one itself** (`feat(core)!: …`, or a `BREAKING CHANGE:` footer). Each release
   path counts the branch commits that touched it, so a pull request that breaks
   one module and only adds a test to another releases the first and not the
   second. The subject counts instead, as a floor, in every path the merge
   touched when no branch commit carries its type or `!`, and in a path where a
   branch commit touching it is older than the path's last release or not
   conventional ([First-parent release notes](#first-parent-release-notes)).
3. **release-please must parse every commit.** The subject is a conventional
   header (`type: description`, with an optional `(scope)` and `!`). A body line
   must not start with a word that runs straight into `(` with a second `(` or
   the line's end before its `)` unless release-please can indent it: a word
   holding a thin, ideographic or other Unicode space, or a lone carriage return
   before the word or before its `)`, loses the whole message. Write body text
   with plain spaces and line feeds.
4. **One `BREAKING CHANGE` per commit**, or per entry of a message that holds
   several: release-please keeps only the last `BREAKING CHANGE` (or
   `BREAKING-CHANGE`) footer or paragraph. State every break in one.
5. **A `Release-As` footer is a SemVer version alone**: `Release-As: 1.2.3` or
   `Release-As: 1.2.3-rc.1`, with a leading `v` or without. release-please fails
   the run that versions a release from any other value, such as `1.2.3.4` or
   `1.2.3 (final)`.
6. **A commit override follows the same rules, and one more.** release-please
   reads a pull request's `BEGIN_COMMIT_OVERRIDE … END_COMMIT_OVERRIDE` block in
   place of each of its commits, and starts a new entry only at a blank line
   followed by a header without `!` (`feat(…): `, `fix(…): `, or another
   standard type). A further `type(scope)!: ` header is read into the entry
   before it, which then loses its own breaking note or takes the next one's.
   Put each further breaking entry in its own
   `BEGIN_NESTED_COMMIT … END_NESTED_COMMIT` block, one entry per block.

`check-commits` reads, with release-please's own parser, each commit the pull
request brings and the override, and fails naming each commit (short sha and
subject) or override entry whose type, notes or references release-please would
lose, or whose `Release-As` footer it refuses. Merges are not read, nor a commit
and its revert on the same branch, which count for nothing. With an override, a
commit's problems only warn. Run it before pushing ([Local
commands](#local-commands)).

On main, the `release-pr` run warns naming each merge whose entry lacks what
release-please could not read of one of its branch commits. Before the release
PR merges, give that pull request's description an override stating its whole
change, then rerun `release-pr` or push to main. Once the release is published,
repair it by hand: add what release-please would have written (the entry under
its type's section, the `BREAKING CHANGE` note, the references) to that
version's section of the module's `CHANGELOG.md` in a `docs` commit of a feature
pull request, which releases nothing, never in a release commit, and edit the
GitHub release's notes to match the section.

### Release PR body

release-please 17.13.1 reads a merged release PR's body back with an HTML
parser. A word in angle brackets in one release's notes (`include=<key>`, or
`Key<T>` in a code span) reads as an element that swallows the releases after
it, and the entities it decodes come back raw when it renders the body again
before each path reads it, so those modules merge in the release PR but are
never tagged
([googleapis/release-please#2952](https://github.com/googleapis/release-please/issues/2952),
[#2899](https://github.com/googleapis/release-please/issues/2899),
[#2801](https://github.com/googleapis/release-please/issues/2801)).
`release-body.mjs` replaces that reading: the runner installs a parser that
reads the body as the Markdown release-please writes, one `<details>` section a
release, keeping each release's notes as written, and every body release-please
renders must read back as the same releases or the job fails before writing it.
The plugin also escapes `<` and `>` in `BREAKING CHANGE` notes outside code
spans, as release-please already escapes commit subjects, so changelogs, release
PRs and release pages show them. A test pins the upstream behaviour; when a
release-please upgrade reads every release itself, that test fails and the
override can go.

### Linked versions

A `linked-versions` plugin in the config releases its components at one version:
say `core`, its provider module `core/provider` and its client `core/client`.
Each member's `go.mod` requires the others at that version, a Go constant can
refuse another (`x-release-please-version`, `-major`, `-minor` and `-patch`
markers, which `check-config` holds to the manifest's version), and `core`'s
entry can also move the workspace's `go.work` replacements of the group's
modules, an extra file whose leading `/` makes its path the repository root's.
The replacements let the workspace load a version before its tag exists: the go
command reads each replaced version's `go.mod` from the workspace's copy instead
of the module proxy. The plugin's `merge: false` keeps the group's releases in
the one release PR that `separate-pull-requests: false` opens.

release-please's plugin computes the group's version in its `preconfigure` from
each member's raw commits, before any `processCommits`, so it would read a
batched merge's `!` (or a branch commit taken back) where first-parent gives the
member a fix: the group would release as a breaking change, and a member whose
own commits release nothing, such as a test alone, would be counted as
releasing, get none of the commits that release it at the group's version
(`Release-As`), and be left out. The runner replaces each `linked-versions`
plugin with `FirstParentLinkedVersions`, which hands release-please's plugin
views of the strategies whose release reads first-parent's commits for the path,
and the strategies back as they were. The commit release-please appends to a
member it releases only for the group has no sha; first-parent keys the path's
commits without it.

A member tagged without its component, as a root module tagged `v<version>` is
(`include-component-in-tag: false`), joins the group by the `component` its
config sets. release-please gives such a package an empty component
(`getComponent()` in 17.13.1), and its plugin's `preconfigure`
skips a package without one, so the group would release without it: with a
fix in the root and a feature below it, the root would release at the next
patch while the rest of the group took the minor, and a feature below it alone
would leave the root out. The views
`FirstParentLinkedVersions` hands the plugin answer the configured `component`
for such a package; its release keeps release-please's own, so the root's
section of the release PR is headed `0.33.0`, its notes compare
`v0.32.0...v0.33.0`, and it is tagged `v0.33.0`. The upstream fix,
[googleapis/release-please#1749](https://github.com/googleapis/release-please/pull/1749),
is open and unmerged; the override goes once a release-please release finds
such a member itself. [A root module in a linked
group](#a-root-module-in-a-linked-group) shows the configuration.

## Releasing

### go.work.sum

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
  commands](#local-commands)), checks the open release PR's merge before it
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
  names passes ([Security](#security)).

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

### Merging the release PR

`release-merge.mjs` (`make release-merge` in [Local commands](#local-commands))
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
  for a person to land ([Release PR left unmerged](#release-pr-left-unmerged)).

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

#### Staging branches

No `release-merge/<N>` outlives its release. Landing deletes it, a new merge
staged for the same release PR replaces it, and a merge the target or the
release branch moved past has its branch deleted. Each run that is not a dry run
also reads the release PR of every `release-merge/<N>` other than its own, and
deletes the branch when GitHub shows that pull request merged, closed or gone:
`release PR #<N> is closed, so the merge release-merge/<N> stages for it lands nowhere`.
A branch under the prefix that names no number is left alone. A deletion the
remote refuses, or a release PR GitHub does not answer for, only warns, and the
next run tries again.

### CI on the staged merge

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
in the push that lands the merge reuses that run's jobs (the README's Push
acceptance), so the release's push to the target does not run them twice.

`--skip-ci-check` (`make release-merge RELEASE_MERGE_SKIP_CI=1`) stages nothing
and pushes the merge straight to the target, for an operator who has to release
with the Actions API down or CI red. It skips no other check, prints
`warning: merging without CI (--skip-ci-check): <M> goes to main unstaged, with no CI run on it, which a branch that requires status checks refuses unless the pusher may bypass them`,
and holds for that one merge.

### Creating releases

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

### Publication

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
    from the Actions API ([Release workflow runs](#release-workflow-runs) has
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
  workflow](#release-workflow) shows; a run whose `release-sums` failed never
  publishes, since a rerun fails it again.

## Configuration

### Action inputs

| Input | Type | Default | Description |
|---|---|---|---|
| `command` | `release`, `release-pr`, `check-commits`, `check-config`, `check-release-sums`, `select-publication` or `check-published` | required | release, in a push's run: creates the releases a merged release PR describes. release-pr: opens or updates the release PR, then checks it is release-please's build. check-commits, in a pull request: fails naming each commit whose type, breaking-change notes or issue references the release notes would lose, or whose Release-As footer release-please refuses. check-config: checks the configuration and the files a release moves. check-release-sums, in a push's run: checks each release commit's go.work.sum. select-publication and check-published: the npm release a push's run publishes, and its last word on it. |
| `path` | directory under the workspace | `.` | The checkout's directory under the workspace, as actions/checkout's path. release, release-pr, check-commits and check-config refuse one that keeps its credentials (check it out with persist-credentials: false). release-pr and check-commits need its whole history (fetch-depth: 0); check-release-sums and select-publication fetch it into a shallow one. |
| `config-file` | path in the checkout | `release-please-config.json` | release-please's configuration, relative to the checkout. |
| `manifest-file` | path in the checkout | `.release-please-manifest.json` | release-please's manifest of released versions, relative to the checkout. |
| `token` | GitHub token | `${{ github.token }}` | release and release-pr: the token release-please creates releases, labels and the release PR with (contents and pull-requests write). A release PR opened with the run's GITHUB_TOKEN starts no workflow. select-publication: a token that reads Actions runs (actions: read). |
| `check-token` | GitHub token | `${{ github.token }}` | release-pr: the token the release PR check reads the release branch's commits with (contents: read). |
| `release-please-author` | account login, or empty | `""` | release-pr: the account that authors release-please's commits, the account of token; empty is github-actions[bot]. Pass vars.RELEASE_PLEASE_AUTHOR. |
| `merged-wait` | whole seconds, from 1 | `120` | release: seconds to wait for GitHub to show the release PR the push merged as merged, before tagging it. |
| `base` | revision | `""` | check-commits: the revision the pull request merges into; empty is origin/<the pull request's base branch>. |
| `head` | revision | `""` | check-commits: the pull request's head commit; empty is the event's. |
| `body` | text | `""` | check-commits: the pull request's description, for its BEGIN_COMMIT_OVERRIDE block; empty is the event's. |
| `pushed` | `<before>..<after>` | `""` | check-release-sums and select-publication: the push's <before>..<after>; empty is the push event's. |
| `release-shas` | JSON array of commit SHAs, or empty | `""` | check-release-sums and select-publication: the release job's release-shas output, the commits it tagged. |
| `release-path` | release path | `""` | select-publication and check-published: the release path whose releases publish to npm, as release-please-config.json's packages name it: `.` for the root package, whose releases are tagged `v<version>`. |
| `package` | npm package name | `""` | check-published: the npm package the release publishes. |
| `commit` | full commit SHA | `""` | check-published: the push's commit; empty is the run's. |
| `publish-result` | `success`, `failure`, `cancelled` or `skipped` | `""` | check-published: the publish job's result, needs.publish.result. |
| `workflow` | workflow file name | `""` | select-publication and check-published: the workflow file whose push runs publish the releases and whose dispatch publishes one from its tag; empty is the running workflow. |
| `registry` | URL | `""` | check-published: the npm registry the release publishes to; empty is https://registry.npmjs.org/. |
| `node-version` | `actions/setup-node` version spec, or empty | `lts/*` | Node.js the tools run on, as actions/setup-node's node-version (22 or later); empty uses the node on PATH. |
| `npm-registry` | `auto` or `off` | `auto` | auto installs release-please through the runner's npm registry cache when it answers /-/ping; off from the registry the job configures. |

The step validates the inputs before it runs anything, and exits 2 with an error
annotation titled `release-please` naming the problem:

- `command` must name one of the seven commands.
- `release-please-author`, `base`, `head`, `body`, `pushed`, `release-shas`,
  `release-path`, `package`, `commit`, `publish-result`, `workflow` and
  `registry` are read only by the commands their descriptions name, and a
  command refuses one of them set to anything but empty:
  `<command> reads no <inputs>; remove it`.
- `token`, `check-token`, `merged-wait`, `config-file`, `manifest-file` and
  `npm-registry` are ignored, not refused, by a command that does not read them.
  Each has a default in `action.yml`, so it is never empty, and a composite
  action cannot tell a value the workflow set from its default. `path` is read
  by every command.
- An input a command needs must not be empty, after the action fills it from the
  run: `token` for `release`, `release-pr` and `select-publication`;
  `check-token` for `release-pr`; `base` and `head` for `check-commits`;
  `release-path` for `select-publication` and `check-published`; `package`,
  `commit` and `publish-result` for `check-published`; `workflow` for both
  publication commands. Otherwise `<command> needs <input>`.
- `pushed` outside a push event must be set:
  `<command> needs pushed, <before>..<after>, outside a push`.
- `npm-registry` is read only when the command installs release-please, and must
  then be `auto` or `off`.

The inputs other than `body` are trimmed, so a YAML block's trailing newline is
harmless. The tools validate the values themselves: `merged-wait` must be a
whole number of seconds from 1, `pushed` two revisions joined by `..`, neither
starting with `-`, `release-shas` a JSON array of full SHAs or empty, `commit` a
full 40-character SHA, `workflow` a file name matching `^[\w.-]+\.ya?ml$`, and
`publish-result` one of the four results; a value they refuse exits 2.

Each command passes the checkout as `--checkout <path>`. `release`, `release-pr`
and `check-config` pass `config-file` and `manifest-file`; `release-pr`'s build
check, `check-release-sums` and `select-publication` pass `manifest-file`;
`check-commits` and `check-published` read neither.

### Action outputs

| Output | Command | Description |
|---|---|---|
| `releases-created` | `release` | release: true when it created a release. |
| `paths-released` | `release` | release: JSON array of the release paths it released. |
| `release-shas` | `release` | release: JSON array of the commits it tagged, for check-release-sums and select-publication. |
| `prs-created` | `release-pr` | release-pr: true when it opened or updated the release PR. |
| `pr` | `release-pr` | release-pr: the release PR, as JSON. |
| `prs` | `release-pr` | release-pr: JSON array of the release PRs. |
| `tag` | `select-publication` | select-publication: the release tagged at the push's head that this run publishes, or empty. |
| `refusals` | `select-publication` | select-publication: one line per release no run publishes, each naming the dispatch that publishes it; empty when none. |

An output its command did not give is empty, and each is written whether the
command passed or failed. `releases-created` and `prs-created` are `true` or
`false`. The outputs follow `release-please-action` v5's names and encoding,
kebab-cased. Its per-path outputs (`<path>--tag_name`, `<path>--version` and the
rest) are not the action's: a composite action's outputs are declared in
`action.yml`, so they cannot depend on the config's paths. Read a release's tag
and version from `paths-released` and the manifest, or from the GitHub release.

### Commands at a glance

| Command | Installs release-please | `GITHUB_TOKEN` it passes | History it needs | Outputs |
|---|---|---|---|---|
| `release` | yes | `token` | the pushed commit | `releases-created`, `paths-released`, `release-shas` |
| `release-pr` | yes | `token`, then `check-token` | whole (`fetch-depth: 0`) | `prs-created`, `pr`, `prs` |
| `check-commits` | yes | none | whole (`fetch-depth: 0`) | none |
| `check-config` | yes | none | the working tree | none |
| `check-release-sums` | no | none | fetched if shallow | none |
| `select-publication` | no | `token` | fetched if shallow | `tag`, `refusals` |
| `check-published` | no | none | any; tags from the remote | none |

### Repository settings

- **Default branch.** release-please releases the repository's default branch,
  and every release PR check, `release-pr`'s build check, the local check and
  `release-merge.mjs`, reads the release PR into it
  (`release-please--branches--<branch>`), as GitHub's API names it, unless
  given `--branch`.
- **Merge commits.** Land pull requests as merge commits with the title as the
  subject and an empty message:
  `gh api -X PATCH repos/<owner>/<repo> -f allow_merge_commit=true -f merge_commit_title=PR_TITLE -f merge_commit_message=BLANK`
  ([Commit messages](#commit-messages)).
- **`RELEASE_PLEASE_TOKEN` secret**, optional. Without it, `release` and
  `release-pr` use the job's `GITHUB_TOKEN`, and a release PR opened with it
  starts no workflow, so the pull request CI never runs on it. With it, its
  account authors the release PR's commits, and `RELEASE_PLEASE_AUTHOR` must
  name that account. `release-merge.mjs` needs no CI run on the release PR,
  since CI runs on the merge it stages ([CI on the staged
  merge](#ci-on-the-staged-merge)). Use a GitHub App's token rather than a user's
  ([Security](#security)); an installation token lasts an hour, so a secret
  cannot hold one, and the `release-please` and release PR jobs mint it from the
  App's key (`actions/create-github-app-token`) and pass it as `token` in place
  of the secret.
- **`RELEASE_PLEASE_AUTHOR` repository variable**, empty or unset while
  release-please runs with the job's `GITHUB_TOKEN` (meaning
  `github-actions[bot]`), otherwise the token's account (a GitHub App's is
  `<app-slug>[bot]`). Set it in the same change as the token: the release PR
  checks refuse commits by any other account. The release PR workflow passes it
  as `release-please-author: ${{ vars.RELEASE_PLEASE_AUTHOR }}`.
- **CI on a staged merge.** The CI workflow, `ci.yml` unless
  `release-merge.mjs` is given `--ci-workflow`, runs on a push to
  `release-merge/**` ([CI on the staged merge](#ci-on-the-staged-merge)). Where
  its acceptance job records receipts, it records on that push too, so the
  release's push to the default branch reuses the run (the README's Push
  acceptance).
- **Required status checks, no bypass.** The default branch's ruleset or branch
  protection may require the checks CI reports with no bypass actor: the
  release lands as the staged merge, which carries them. The merger pushes to
  `release-merge/**` and to the default branch.
- **The Actions policy allows `workflow_run`**, which starts the release PR
  workflow once a push's release workflow run completes.
- **Labels.** release-please finds a merged release PR to tag by its labels: the
  config's `label`, else `autorelease: pending`. A release PR without them is
  never tagged.

### release-please configuration

release-please's own settings stay in `release-please-config.json` (or
`config-file`): release type, components, `exclude-paths`, `changelog-sections`,
`extra-files`, `initial-version` for a path's first release, and where
release-please stops reading history. A path with a release of its own stops
there. For one without, set `bootstrap-sha`, the last commit already released,
which release-please reads only while a path has no release, or
`last-release-sha`, which bounds every release; without either, the first
release lists what the last 500 commits (`commit-search-depth`) changed. The
action needs more of it than release-please does, and `check-config` checks each
of the following, naming each finding in an error annotation titled
`release-please config`:

- **`plugins` names `first-parent` and `go-work-sum`.** The runner adds a
  missing one anyway, but the names keep `release-please-action`, which cannot
  load them, from releasing from the same file. `first-parent` can also be an
  object that sets `entries` ([Entries by commit](#entries-by-commit)); any
  value but `merges` and `commits` fails the run.
- **`always-update: true`**, so every run of the release PR workflow rebuilds
  the release PR on main's head and its `go.work.sum` lines stay right
  ([go.work.sum](#goworksum)).
- **`separate-pull-requests: false`.** The `go-work-sum` plugin computes one set
  of lines over every module the release tags, which needs the one release PR.
  release-please defaults it to `true` when the config lists one package, so a
  single-package config sets it explicitly.
- **`ignore-pull-request-overrides` unset.** With it, release-please reads each
  commit of a pull request whose description holds a commit override, while
  `check-commits` lets the override stand for them ([Commit
  messages](#commit-messages)), so the release notes would lack what
  release-please cannot read of those commits.
- **Each package's tag is its Go module tag**: `<path>/v<version>`, and
  `v<version>` for the root path `.`. Set `include-component-in-tag: true`,
  `tag-separator: "/"`, `include-v-in-tag: true`, and each package's `component`
  to its path (`include-component-in-tag: false` on the root package, which
  still sets a `component` when a `linked-versions` group releases it: the group
  names it by that, as [A root module in a linked
  group](#a-root-module-in-a-linked-group) shows).
- **Every package has a version in the manifest**, the version its extra files
  pin. A new module enters the manifest at the version it starts from, or sets
  `initial-version`.
- **Each extra file release-please updates by marker pins its package's
  manifest version only inside `x-release-please` markers, and a release moves
  only those pins.** The check takes each package's extra files from its
  release-please strategy, as a release builds them: an entry listed by name, a
  `generic` entry, a root path (`/go.work`), and a `glob` entry expanded over
  the tracked files. For each file release-please updates with its `Generic`
  updater, it runs that updater over the file for a probe version:
  a file without a marker around a version, a marked line that pins no part of
  the manifest version (`x-release-please-version`, or the `-major`, `-minor` or
  `-patch` number), a marked line the updater rewrites beyond the pin, a change
  of line count, and a `@v<version>` of the manifest version outside the markers
  (a README's `go get example.com/mono/core@v1.2.3`, which belongs in an
  `<!-- x-release-please-start-version -->` … `<!-- x-release-please-end -->`
  block) are findings. A file updated by its structure (a `json`, `yaml`, `toml`
  or `xml` entry, or a `.json`, `.yaml`, `.toml` or `.xml` file listed by name)
  must hold a version the release moves. A missing extra file, a path outside
  the repository (release-please refuses it), and a `glob` that matches no
  tracked file are findings too. release-please 17.13.1 matches a package's
  glob against repository paths, so a glob written from the package
  (`internal/**/pin.go` in `core`) matches nothing; write it from the root
  (`/core/internal/**/pin.go`).
- **The check reads what git tracks**, as release-please reads the branch on
  GitHub: an untracked file is missing, and a symbolic link reads as the path it
  holds, never its target's content.
- **The members of each `linked-versions` group are packages at one version**
  in the manifest, and each has one. A group names each member by its
  component, and a package tagged without one (`include-component-in-tag:
  false`) by the `component` it sets, so a group component that names no
  package is a finding, which names such a package that sets none.
- **Each `go.mod` that replaces in-repo modules with their working trees
  requires the repository's modules at least at the versions those trees
  require, now and after a release**, so `go mod tidy` leaves it alone across a
  release. A module such as `core/examples/server` that requires
  `example.com/mono/core` and `example.com/mono/core/provider` and replaces both
  with `../..` and `../../provider` must require `core` at least at the version
  `core/provider/go.mod` requires it. A release moves the replaced modules'
  marked requirements, so the replacing module's must move with them: mark the
  requirement `x-release-please-version` and list the file in that module's
  `extra-files`. A replacement of an in-repo module with a directory that holds
  no `go.mod` is a finding.
- **A feature in every package builds one release PR**: the check gives every
  package a `feat` commit and builds the release PR through the same `Manifest`,
  plugins and updaters `release-pr` runs, from the working tree instead of
  GitHub. It must release every package, each linked group at one version, and
  write the manifest at those versions. This runs once everything above holds.

The plugin ranks types by `changelog-sections`, which every path must then
share: `processCommits` is not told which path it is handling, so a config whose
paths set different sections is refused at release time
(`first-parent: release paths … set different changelog-sections`).

A configuration for a workspace whose `core` module releases with its provider
and client modules, its TypeScript SDK's `package.json` and the workspace's
`go.work` replacements:

```json
{
  "$schema": "https://raw.githubusercontent.com/googleapis/release-please/main/schemas/config.json",
  "release-type": "go",
  "include-component-in-tag": true,
  "include-v-in-tag": true,
  "tag-separator": "/",
  "bump-minor-pre-major": true,
  "separate-pull-requests": false,
  "always-update": true,
  "plugins": [
    "first-parent",
    {
      "type": "linked-versions",
      "groupName": "core",
      "components": ["core", "core/provider", "core/client"],
      "merge": false
    },
    "go-work-sum"
  ],
  "packages": {
    "core": {
      "component": "core",
      "exclude-paths": ["core/provider", "core/client", "core/examples/server"],
      "extra-files": [
        {"type": "json", "path": "sdk/ts/package.json", "jsonpath": "$.version"},
        {"type": "generic", "path": "examples/server/go.mod"},
        {"type": "generic", "path": "/go.work"}
      ]
    },
    "core/provider": {
      "component": "core/provider",
      "extra-files": [{"type": "generic", "path": "go.mod"}, {"type": "generic", "path": "contract.go"}]
    },
    "core/client": {
      "component": "core/client"
    }
  }
}
```

`core/provider/go.mod` pins the group's version on its requirement,
`require example.com/mono/core v1.2.3 // x-release-please-version`, and
`go.work` replaces each member's version with its directory,
`replace example.com/mono/core v1.2.3 => ./core // x-release-please-version`.

#### A root module in a linked group

A repository whose root module `example.com/mono` releases with the modules
below it, `driver`, `client` and `client/rpc`, at one version: the root is
tagged `v<version>`, each module below it `<dir>/v<version>`. The root package
sets `include-component-in-tag: false`, so its tag has no component, and
`component: "mono"`, the name the group lists it by; without that `component`
the group cannot find it ([Linked versions](#linked-versions)), and
`check-config` says so: `the mono group's mono is no package's component: . is
tagged without a component (include-component-in-tag is false) and sets none,
so no group can name it; set its component to "mono"`. Its `exclude-paths`
keeps the modules below it out of its notes, as `client`'s keeps `client/rpc`
out of its own.

```json
{
  "$schema": "https://raw.githubusercontent.com/googleapis/release-please/main/schemas/config.json",
  "release-type": "go",
  "include-component-in-tag": true,
  "include-v-in-tag": true,
  "tag-separator": "/",
  "bump-minor-pre-major": true,
  "separate-pull-requests": false,
  "always-update": true,
  "plugins": [
    "first-parent",
    {
      "type": "linked-versions",
      "groupName": "mono",
      "components": ["mono", "driver", "client", "client/rpc"],
      "merge": false
    },
    "go-work-sum"
  ],
  "packages": {
    ".": {
      "include-component-in-tag": false,
      "component": "mono",
      "exclude-paths": ["driver", "client"]
    },
    "driver": {"component": "driver"},
    "client": {"component": "client", "exclude-paths": ["client/rpc"]},
    "client/rpc": {"component": "client/rpc"}
  }
}
```

With every module at `0.32.0`, a fix in the root and a feature in `client`
release all four at `0.33.0`: the release PR's root section is headed
`0.33.0` and compares `v0.32.0...v0.33.0`, and the merge is tagged `v0.33.0`,
`driver/v0.33.0`, `client/v0.33.0` and `client/rpc/v0.33.0`.

### Tool flags

The action passes these; a local run ([Local commands](#local-commands)) gives
them itself. Every tool reads `GITHUB_ACTIONS` (`true` writes errors and
warnings as annotations) and, where it calls GitHub, `GITHUB_API_URL` (default
`https://api.github.com`; GitHub Enterprise Server's includes `/api/v3`);
`run.mjs` also reads `GITHUB_GRAPHQL_URL` (default
`https://api.github.com/graphql`) for release-please's GraphQL queries. With a
`GITHUB_TOKEN`, `run.mjs` and `check-release-sums.mjs --pull-request` fetch from
a remote at `GITHUB_SERVER_URL` (default `https://github.com`) over HTTPS with
that token; a remote elsewhere, or over SSH, is read with git's own credentials.

`run.mjs`, the `release` and `release-pr` commands:

| Flag or variable | Type | Default | Description |
|---|---|---|---|
| `GITHUB_TOKEN` (env) | string | required | Token release-please reads and writes the repository with: the action's `token` |
| `GITHUB_OUTPUT` (env) | path | set by the action | Step output file; required unless `--dry-run` |
| `--repo` | `owner/name` | `$GITHUB_REPOSITORY` | Repository to release |
| `--config-file` | path in the repository | `release-please-config.json` | release-please config, read from the default branch on GitHub; the plugin also reads its history in the clone, for where each release path starts |
| `--manifest-file` | path in the repository | `.release-please-manifest.json` | Released versions, read from the default branch on GitHub; the plugin also reads its history in the clone, for the releases a split path starts after |
| `--checkout` | local path | `.` | A clone of the repository. Building the release PR needs its full history (`fetch-depth: 0`): the runner fetches the default branch into it and reads the history there |
| `--remote` | remote name | `origin` | The clone's remote for the repository; the default branch is fetched from it as GitHub has it when the run starts |
| `--skip-github-release` | flag | off | Don't create releases: the `release-pr` command |
| `--skip-github-pull-request` | flag | off | Don't open or update the release PR, and read no history: the `release` command |
| `--merged-wait` | whole seconds, from 1 | `120` | How long the release step waits for GitHub to show the release PR the pushed commit merged, merged as that commit |
| `GITHUB_SHA` (env) | commit SHA | set by Actions | The pushed commit whose release PR the release step waits for; unset, it waits for none |
| `--dry-run` | flag | off | Print the release PRs release-please would open, and write nothing to GitHub. It still fetches the default branch into the clone, which moves `FETCH_HEAD` and the remote-tracking branch, and it shows no release a merged release PR is waiting on |

`check-commits.mjs`, the `check-commits` command:

| Flag | Type | Default | Description |
|---|---|---|---|
| `--base` | revision | required | The branch the pull request merges into; commits it holds are not the pull request's. The action passes `origin/<base branch>` |
| `--head` | revision | `HEAD` | The pull request's head commit |
| `--body-file` | path | none | The pull request's description, read for its `BEGIN_COMMIT_OVERRIDE` block; without it, no override. The action writes `body` to a file under `RUNNER_TEMP` |
| `--checkout` | local path | `.` | A clone with the whole history (`fetch-depth: 0`) |

`check-config.mjs`, the `check-config` command, reads the checkout's files and
no token:

| Flag | Type | Default | Description |
|---|---|---|---|
| `--checkout` | local path | `.` | A directory in a git work tree; the check reads the work tree from its top level (`git rev-parse --show-toplevel`) and its `go.mod` files from `git ls-files` |
| `--config-file` | path in the repository | `release-please-config.json` | The config to check |
| `--manifest-file` | path in the repository | `.release-please-manifest.json` | The manifest to check |

`check-release-sums.mjs`, the `check-release-sums` command and `release-pr`'s
build check, takes `--pull-request`, or the release commits to check: `--pushed`
with or without `--release-shas`, `--release-commit`, or both. Any other
combination is refused with the usage, exit status 2:

| Flag or variable | Type | Default | Description |
|---|---|---|---|
| `--pull-request` | flag | off | Check the open release PR's merge into the target branch, both fetched from `--remote`: release-please's build on the target's head, releasing something, and its `go.work.sum` holding the release's lines |
| `--build-only` | flag | off | With `--pull-request`, check only that the release PR is release-please's build, on any head of the target branch: `release-pr`'s check of the build it made |
| `--repo` | `owner/name` | `$GITHUB_REPOSITORY` | The repository `--pull-request` asks GitHub's API about; required with `--pull-request` |
| `--pushed` | `<before>..<after>` | none | Check the release commits a push brought: each commit on `<after>`'s first-parent chain since `<before>` whose manifest differs from its first parent's, or, with an all-zero `<before>` (a push that created the branch), each release that stands at `<after>`. Fetches the whole history and the tags into a shallow clone; any other `<before>` or `<after>` the history lacks (a force push's) fails |
| `--release-shas` | JSON array of commit SHAs, or empty | none | Check the commits release-please tagged: the `release` command's `release-shas` output, empty when it created no release or failed. Only with `--pushed`, the push whose run it is |
| `--release-commit` | revision, repeatable | none | Check a release commit after tagging: its `go.work.sum` against its own `go.mod` files, the release taken against its first parent, which the clone must have, less the versions tagged on a commit it descends from |
| `--remote` | remote name | `origin` | The remote `--pull-request` fetches the target branch and the release PR's branch from, as they are now, and a shallow clone's history comes from |
| `--branch` | branch name | the repository's default branch, from GitHub's API | The target branch; the release PR's branch is the one release-please names for it (`release-please--branches--<branch>`). Without `--pull-request`, it only names the branch in the failure's advice |
| `--checkout` | local path | `.` | A clone of the repository, or a directory in one; `--pull-request` fetches what it lacks |
| `--manifest-file` | path in the repository | `.release-please-manifest.json` | The manifest whose versions a merge changes |
| `GITHUB_TOKEN` (env) | string | none | Token `--pull-request` reads GitHub's API with: `contents: read` for the commits, and outside a workflow a collaborator's token for the `RELEASE_PLEASE_AUTHOR` variable (a classic token needs `repo`; `make release-pr-check` passes `gh auth token`'s). Without it the commits of a public repository are read anonymously, at 60 requests an hour, and the variable cannot be read at all |
| `RELEASE_PLEASE_AUTHOR` (env) | account login, or empty | unset | The account release-please's commits are authored by; empty means `github-actions[bot]`. The action always sets it, from `release-please-author`. Unset, `--pull-request` reads the repository variable from the API, a 404 meaning `github-actions[bot]` |

`release-merge.mjs` takes `--repo` (required), `--remote`, `--branch`,
`--checkout`, `--manifest-file` and the `GITHUB_TOKEN` and
`RELEASE_PLEASE_AUTHOR` environment variables as `--pull-request` does above,
and:

| Flag or setting | Type | Default | Description |
|---|---|---|---|
| `--config-file` | path in the repository | `release-please-config.json` | The config whose `label` names the labels release-please finds a merged release PR by |
| `--release-workflow` | workflow file name | `release-please.yml` | The release workflow; a run of it for a push to the target branch that has yet to complete refuses the merge, since its completion starts a rebuild of the release PR |
| `--release-pr-workflow` | workflow file name | `release-pr.yml` | The release PR workflow; a run of it that has yet to complete refuses the merge |
| `--ci-workflow` | workflow file name | `ci.yml` | The CI workflow, whose run on the staged merge must pass ([CI on the staged merge](#ci-on-the-staged-merge)). One GitHub does not know counts as having no runs |
| `--ci-wait` | whole seconds, from 1 | `3600` | How long it waits for CI to pass on the staged merge before refusing; run again, it waits on the same merge |
| `--ci-poll` | whole seconds, from 1 | `15` | How often it reads CI's state, and the refs, while it waits |
| `--skip-ci-check` | flag | off | Stage nothing and push the merge straight to the target with no CI on it, printing a warning; a target that requires status checks refuses that push unless the merger may bypass them. `make release-merge RELEASE_MERGE_SKIP_CI=1` passes it. Every other check still refuses |
| `--merged-wait` | whole seconds, from 1 | `120` | How long it waits, after the push, for GitHub to show the release PR merged as the merge commit, and again after a second merge that lands the release |
| `--settle-wait` | whole seconds, from 1, less than `--merged-wait` | `10` | How long GitHub must keep showing the release PR closed unmerged, or open at a head other than the one merged, after the push before the tool lands the release itself. GitHub showed such a state for 0.2 to 1.2 seconds before marking a pull request merged in 13 of 14 pushes that merged it and deleted its branch (ashtonian/pkg#588) |
| `--dry-run` | flag | off | Push and delete nothing: with a merge staged, print CI's state on it and the landing push; otherwise print the `git commit-tree`, staging push and landing push commands the check allows, refusing as the merge does while a rebuild of the release PR is to come; `make release-merge RELEASE_MERGE_DRY_RUN=1` passes it |
| git identity (git config) | `user.name`, `user.email` | none | Who the merge commit is made as, from the `--checkout` clone's effective git config. `release-merge.mjs` reads it (`git var`) before making the merge; without one it merges nothing |
| commit signing (git config) | `user.signingkey`, and `gpg.format` | none | The key `git commit-tree -S` signs the merge with, from the `--checkout` clone's effective git config (`gpg.format ssh` for an SSH key; `gpg.program` or `gpg.ssh.program` when not the default). Without a key it can use, it merges nothing |
| push access to `--remote` | git credentials | none | The merger's own credentials for pushing to `release-merge/**` and the target branch and, when GitHub leaves the release PR unmerged, the release branch |
| `GITHUB_TOKEN` (env) | string | `gh auth token`'s through make | As `--pull-request`'s above, and also `actions: read` for CI's runs and those that rebuild the release PR, `checks: read` and `statuses: read` for the required checks on the staged merge, and `pull-requests: write` to open a release PR in place of one GitHub closed unmerged and move its labels (a classic token needs `repo`) |

`select-publication.mjs`, the `select-publication` command:

| Flag or variable | Type | Default | Description |
|---|---|---|---|
| `--path` | release path | required | The path whose release the push publishes (`core`); its releases are tagged `<path>/v<semver>`, `v<semver>` for `.` |
| `--pushed` | `<before>..<after>` | required | The push's range, `github.event.before` and `github.sha`; an all-zero `<before>` is a push that created the branch. Fetches the whole history and the tags into a shallow clone; any other `<before>` or `<after>` the history lacks (a force push's) fails |
| `--release-shas` | JSON array of commit SHAs, or empty | none | The commits the run's `release` command tagged. A release of `--path` at one before the push is refused unless a push run of `--workflow` on it publishes it; one after the push's head is left to its own push's run |
| `--workflow` | workflow file name | required | The workflow whose push runs publish the releases (`release-please.yml`), matched by its path `.github/workflows/<file>`, never its runs' names, and whose dispatch the refusals name |
| `--repo` | `owner/name` | `$GITHUB_REPOSITORY` | The repository the refusals' dispatches and the Actions API name |
| `--checkout` | local path | `.` | A clone of the repository, or a directory in one |
| `--remote` | remote name | `origin` | The remote a shallow clone's history and tags come from |
| `--manifest-file` | path in the repository | `.release-please-manifest.json` | The manifest whose changes mark a release commit |
| `GITHUB_TOKEN` (env) | string | none | Token for the Actions API, with `actions: read`. Without it, a release before the push is refused, since none of its runs can be read |
| `GITHUB_OUTPUT` (env) | path | set by the action | Step output file; without it the command logs the selection only |

`check-published.mjs`, the `check-published` command:

| Flag | Type | Default | Description |
|---|---|---|---|
| `--path` | release path | required | The path whose release the push publishes (`core`) |
| `--package` | npm package name | required | The package the release publishes (`@scope/sdk`), whose version document the registry is asked for |
| `--commit` | full commit SHA | required | The push's commit (`$GITHUB_SHA`); the release tagged there is checked |
| `--publish-result` | `success`, `failure`, `cancelled`, `skipped` or empty | required | The run's `publish` job's result (`needs.publish.result`); `success` passes without asking the registry, and empty reads as a `publish` job that did not run |
| `--workflow` | workflow file name | required | The workflow whose dispatch the error names |
| `--registry` | URL | `https://registry.npmjs.org/` | The npm registry the version document is read from. The package's path is added below it, whether or not it ends in `/` |
| `--repo` | `owner/name` | `$GITHUB_REPOSITORY` | The repository the dispatch in the error names |
| `--checkout` | local path | `.` | A clone of the repository, at any depth: the tags come from its remote |
| `--remote` | remote name | `origin` | The remote whose tags are read, as it has them now |

## External dependencies

- **release-please 17.13.1**, pinned in `package.json` and `package-lock.json`,
  with every package below it and its integrity hash. `plugin.mjs` imports
  `ManifestPlugin` from `release-please/build/src/plugin.js`,
  `parseConventionalCommits` from `release-please/build/src/commit.js`,
  `ROOT_PROJECT_PATH` from `release-please/build/src/manifest.js`, and
  `CommitSplit` and `CommitExclude` from `release-please/build/src/util/`, paths
  outside its documented exports. `plugin.test.mjs` builds the plugin through
  release-please's plugin factory, drives it as the manifest does
  (`preconfigure`, then each path's parse through `processCommits`), pins that
  the manifest parses each path's commits from the object it passed to
  `preconfigure`, after every plugin's (the plugin hands a breaking title under
  GitHub's merge subject to release-please that way), and writes the notes with
  release-please's `DefaultChangelogNotes`, so an upgrade that moves any of
  them, changes how the parser splits a merge's trailers, or makes the changelog
  writer read a header differently fails `npm test`. Dependabot proposes updates
  of the lockfile monthly; take one only once `npm test` passes on it.
- **`@conventional-commits/parser`**, the parser `parseConventionalCommits`
  runs, at the version release-please's install resolves (0.4.1 in
  `package-lock.json`); `commit-messages.mjs` loads it through release-please
  rather than depending on it. `parseConventionalCommits` logs a parse error at
  debug level and keeps no syntax tree, so `commit-messages.mjs` splits a
  message as release-please's `splitMessages` does, parses each entry with that
  parser, and, when the parser fails, indents the entry as release-please's
  `sanitizeBodyScopes` does and parses it again; release-please exports neither
  function. `commit-messages.test.mjs` parses each case's entries one by one
  through `parseConventionalCommits` and requires the result to equal its parse
  of the whole message, and `messageProblems` to name the entries it cannot
  parse with the errors it logs, so an upgrade that splits, indents or parses
  messages differently fails `npm test`. `messageProblems` reads an entry's
  `Release-As` footers through `parseConventionalCommits` and holds each to
  `Version.isValidReleaseAs` (`release-please/build/src/version.js`); the test
  requires release-please's `DefaultVersioningStrategy` to fail on the values
  it names and on no other.
- **release-please's file handling.** `go-work-sum.mjs` imports
  `FileNotFoundError` from `release-please/build/src/errors/index.js` and
  `mergeUpdates` from `release-please/build/src/updaters/composite.js`, and
  reads files through release-please's `GitHub.getFileContentsOnBranch`.
  `go-work-sum.test.mjs` builds the release PR's files with release-please's own
  `GitHub.buildChangeSet` and `Generic` updater, so an upgrade that changes how
  a release PR's files are written fails `npm test`. `config-check.mjs` runs the
  same `Generic` updater and `Manifest` over the working tree.
- **The go command's formats.** `gomod.mjs` follows `go.mod` and `go.work`
  directives as `golang.org/x/mod/modfile` reads them, `semver.Compare`,
  `module.Sort`, `dirhash.Hash1`, and `go.sum` reading and writing
  (`cmd/go/internal/modfetch`). `go-work-sum.test.mjs` holds it to a
  `go.work.sum` the go command wrote.
- **A Linux or macOS runner.** The action refuses Windows ([The action
  step](#the-action-step)).
- **Node.js 22 or later**, release-please's floor (`engines`). The action
  installs `node-version` through `actions/setup-node` v7.2.0, pinned by commit;
  with `node-version` empty it needs `node` and `npm` on `PATH`.
- **npm**, from that Node.js, for `npm ci`. `check-release-sums`,
  `select-publication` and `check-published` import nothing of release-please:
  `release-sums.mjs`, `gomod.mjs`, `publication.mjs`, `runs.mjs`,
  `registry.mjs`, `github-api.mjs`, `outputs.mjs` and `release-files.mjs` load
  only Node.js built-ins and each other, and `release-sums.mjs` loads
  release-please only for `--pull-request`'s branch name, which `release-pr`
  runs after its install. So those commands install nothing.
  `release-sums.test.mjs` and `publication.test.mjs` run them from a copy of the
  tools without dependencies.
- **The runner's npm registry cache**, optional: `NPM_REGISTRY_CACHE_URL`, else
  `npmRegistryURL` in `$RUNNER_TOOL_CACHE/go-ci-cache/v1/config.json`
  (`lib/policy.cjs`, shared with the `npm-registry` action). With
  `npm-registry: auto`, a cache that answers `GET /-/ping` within 3 seconds
  becomes `npm ci`'s registry (`npm_config_registry`, `pnpm_config_registry`,
  `COREPACK_NPM_REGISTRY`), unless the job's environment already sets one of
  those (either case); one that does not answer leaves a notice and the job's
  own registry.
- **`git` on `PATH`**, for the history read, the pull request's commits, the
  checks and the merge.
- **The repository's Actions policy allowing the `workflow_run` event**, which
  starts the release PR workflow once a push's release workflow run completes.
- **GitHub's REST and GraphQL APIs**, through release-please. One run costs a
  few hundred REST calls, most of them release-please fetching each branch
  commit's files.
- **GitHub's Actions REST API**, from `select-publication` (`runs.mjs`), only
  for a release the run's `release` command tagged at a commit an earlier push
  brought:
  `GET /repos/{owner}/{repo}/actions/workflows/<workflow>/runs?event=push&head_sha=<commit>`,
  then `GET /repos/{owner}/{repo}/actions/runs/{id}/jobs?filter=latest` for each
  run on it, 100 a page, each request with a 30-second deadline and API version
  `2022-11-28`. A run is matched by its `path`, its jobs by the names the jobs
  API gives them (`release-please`, `release-sums`, `sdk-release`, `publish`),
  and `sdk-release`'s selection by its `Selected a release to publish` step's
  conclusion, since the API shows no job outputs.
- **GitHub's REST API from the release PR checks** (`github-api.mjs`):
  `GET /repos/{owner}/{repo}/commits/{sha}` for each of the release PR's
  commits, and outside a workflow
  `GET /repos/{owner}/{repo}/actions/variables/RELEASE_PLEASE_AUTHOR`, each
  request with a 30-second deadline and API version `2022-11-28`. The commits
  endpoint's `author.login`, `committer.login` and
  `commit.verification.verified` are what it reads; any answer but a 2xx fails
  the check closed, but a 404 for the variable, which means it is unset.
- **From `release-merge.mjs`**: GitHub's REST API
  (`GET /repos/{owner}/{repo}/pulls?state=open&head=…&base=…`, then
  `GET …/pulls/<N>` for its state and the wait), the Actions API
  (`GET …/actions/workflows/<release workflow>/runs?event=push&branch=<target>&status=<s>`
  and `GET …/actions/workflows/<release PR workflow>/runs?status=<s>`, for each
  of `requested`, `queued`, `pending`, `waiting` and `in_progress`, 100 a page,
  a run matched by its `path`; and for CI
  `GET …/actions/workflows/<workflow>/runs?head_sha=<commit>` of the CI and the
  release workflow and `GET …/actions/runs/<id>/jobs?filter=latest`, which
  `--pull-request` reads too), and, for a release PR GitHub closed unmerged,
  `POST …/pulls`, `POST …/issues/<N>/labels` and
  `DELETE …/issues/<N>/labels/<label>`; `git commit-tree -S` with the merger's
  signing key, `git push --atomic` and `git ls-remote` against `--remote`, and
  `git fetch` of the release branch. From the `release` command:
  `GET …/pulls/<N>` for the pull request the pushed commit names. Each request
  has a 30-second deadline and API version `2022-11-28` (`github-api.mjs`).
- **From `check-published`**: `git ls-remote --tags <remote> refs/tags/<path>/*`
  (`refs/tags/*` for `.`), anonymous over HTTPS for a public repository (npm
  provenance needs one), and npm's version document,
  `GET <registry>/<package>/<version>` with a 30-second deadline
  (`registry.mjs`); a 404 means the registry does not hold the version.

## Interfaces

### Workflows

Pin the action by full commit SHA. The examples use `FULL_COMMIT_SHA`; [Local
commands](#local-commands) reads the pin from the release workflow, so keep one
pin across the workflows.

#### Release workflow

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

#### Release PR workflow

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

#### CI workflow

The consumer's CI workflow, `.github/workflows/ci.yml` as the release workflow
above calls it, also runs on a push to `release-merge/**`, the merge
`release-merge.mjs` stages ([CI on the staged merge](#ci-on-the-staged-merge)):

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
release's push to main reuses the run (the README's Push acceptance).

#### Pull request checks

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

### Local commands

`release-merge.mjs`, the release PR check, `run.mjs --dry-run`,
`check-commits.mjs` and `check-config.mjs` run from a checkout of this
repository at the commit the release workflow pins, with the consumer's clone as
the working directory. A Makefile that keeps that checkout in a shared cache and
moves it when the pin moves:

```make
# The go-ci-actions commit the release workflow pins.
GO_CI_ACTIONS_SHA := $(shell sed -n 's|.*ashtonian/go-ci-actions/release-please@\([0-9a-f]\{40\}\).*|\1|p' .github/workflows/release-please.yml | head -n 1)
RELEASE_TOOLS ?= $(HOME)/.cache/go-ci-actions
RELEASE_PLEASE := $(RELEASE_TOOLS)/release-please
GITHUB_REPO ?= $(shell gh repo view --json nameWithOwner -q .nameWithOwner)

.PHONY: release-tools release-pr-check release-merge
release-tools:
	@test -n "$(GO_CI_ACTIONS_SHA)" || { echo 'no ashtonian/go-ci-actions/release-please pin in .github/workflows/release-please.yml' >&2; exit 2; }
	@test -d $(RELEASE_TOOLS)/.git || git init -q $(RELEASE_TOOLS)
	@test "$$(git -C $(RELEASE_TOOLS) rev-parse -q --verify HEAD)" = "$(GO_CI_ACTIONS_SHA)" || { \
	  git -C $(RELEASE_TOOLS) fetch -q --depth 1 https://github.com/ashtonian/go-ci-actions $(GO_CI_ACTIONS_SHA) && \
	  git -C $(RELEASE_TOOLS) checkout -q --detach FETCH_HEAD; }
	@cd $(RELEASE_PLEASE) && npm ci --ignore-scripts --no-audit --no-fund --silent

release-pr-check: release-tools
	GITHUB_TOKEN=$${GITHUB_TOKEN:-$$(gh auth token)} node $(RELEASE_PLEASE)/check-release-sums.mjs --pull-request --repo $(GITHUB_REPO)

release-merge: release-tools
	GITHUB_TOKEN=$${GITHUB_TOKEN:-$$(gh auth token)} node $(RELEASE_PLEASE)/release-merge.mjs --repo $(GITHUB_REPO) $(if $(RELEASE_MERGE_DRY_RUN),--dry-run) $(if $(RELEASE_MERGE_SKIP_CI),--skip-ci-check)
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
RELEASE_PLEASE=~/.cache/go-ci-actions/release-please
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

### Modules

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
  release notes](#first-parent-release-notes) says; `complete` holds the merges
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
  PR](#merging-the-release-pr)); exit 0 merged, 1 refused with nothing merged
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
  merge](#ci-on-the-staged-merge)); it throws when GitHub can't be read.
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
  runs](#release-workflow-runs));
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
- `run.mjs`: the `release` and `release-pr` commands. Outputs, named as
  `release-please-action` v5 names them: `releases_created`, `paths_released`,
  and per released path `<path>--release_created`, `<path>--tag_name`,
  `<path>--version`, `<path>--body`, `<path>--html_url` and the release's other
  fields; `prs_created`, `pr`, `prs`; and the runner's own, `release_shas`, a
  JSON array of the commits the created releases tag, each once. The action
  exposes those its `action.yml` declares.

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
commands](#local-commands)); `run.mjs --dry-run` shows the release PR a change
to the tools would build for a real repository before it merges.

## Operations

The commands below write `<owner>/<repo>` for the repository,
`release-please.yml` for the release workflow and `release-pr.yml` for the
release PR workflow; substitute the consumer's.

### Release workflow runs

Every push to main runs the release workflow. Its `release-please` job
(`command: release`) creates the releases every merged release PR describes, one
run's job at a time and none cancelled (`concurrency: release-please-tags`,
`queue: max`), so once it ends every release PR merged before the push is tagged
and the push's `ci` can start. Its log shows
`release PR #<N>: GitHub shows it merged as <sha>` when the push merged one,
then release-please's own lines.

Once the push's run has finished, whatever it concluded, the release PR workflow
(`on: workflow_run`) opens the release PR or rebuilds it on main's head
(`always-update`, [go.work.sum](#goworksum)), one run at a time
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
tagged ([go.work.sum](#goworksum)). Its log ends
`go.work.sum at <sha> holds the N go.mod checksums its release of M modules requires`
for each, or `… nothing to check` after a push that released nothing, and
`go.work.sum: <sha> releases nothing: …` for a merge that carries in an earlier
release.

Where the workflow publishes to npm, `sdk-release`
(`command: select-publication`) selects the release tagged at the push's commit,
whichever run's `release` command created the tag ([Publication](#publication)).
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

### Action step failures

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

### release and release-pr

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
  read](#what-release-please-cannot-read)), so its branch commits stayed listed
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
- **`release PR body does not read back: … would be lost or changed; see docs/release-please.md in the release-please action`**:
  a release's notes hold text that reads as a section boundary of the body (a
  line `</details>` followed by a `<details><summary>…</summary>` line). Find
  the commit whose message carries it in the dry run, and reword the release
  PR's notes; the job writes no body that would drop a release ([Release PR
  body](#release-pr-body)).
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
  hand ([Commit messages](#commit-messages)).
- **GitHub rate limits (403 `API rate limit exceeded`)**: release-please makes a
  few hundred REST calls a run, on the token's account. Rerun the job once the
  limit resets.

### go.work.sum checks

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
  commands](#local-commands)).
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

### Release PR check and merge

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
  ([Security](#security)).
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

### Release PR left unmerged

`make release-merge` exits 2 with an error that names a merge `<M>` on main and
ends `follow "Release PR left unmerged" in docs/release-please.md's Operations`,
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

### Publication failures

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

### check-config findings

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
  [release-please configuration](#release-please-configuration) lists.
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
  group](#a-root-module-in-a-linked-group)).
- **`<go.mod> (now|after a release) requires <module> <v>, below the <w> that <tree>/go.mod requires, the working tree it replaces <module> with`**:
  raise the requirement, mark it `x-release-please-version`, and list the file
  in that module's `extra-files`.
- **`a feature in every package builds N release PRs, not one`**,
  **`releases none of …`**,
  **`the <group> group releases at … not one version`** or
  **`the release PR writes <path> … to <manifest>, not its release …`**: the
  release-please configuration does not release the packages together; read the
  config against [release-please configuration](#release-please-configuration).

### Commit message check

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

## Security

- **Tokens and secrets.** The action step gives each tool the token its command
  needs, as `GITHUB_TOKEN`: `token` to `release`, `release-pr`'s release-please
  run and `select-publication`, `check-token` to `release-pr`'s build check, and
  none to the others. Every process it starts, `npm ci` included, gets only
  the variables of the job's environment the action step names exactly ([The
  action step](#the-action-step)), so the action's inputs, `GH_TOKEN`, the
  run's OIDC and Actions service credentials, credentials set under `GITHUB_`,
  `RUNNER_` or `GIT_` names (`GITHUB_PAT`, `RUNNER_TOKEN`,
  `GIT_CONFIG_PARAMETERS`) and any secret in the job's `env` never reach
  release-please's dependency tree or a tool, even in a job with
  `id-token: write`. `run.mjs` hands the
  token to release-please, to its own wait's reads of the pulls API and to its
  git fetch, and never logs it; `github-api.mjs` sends a token only to
  `GITHUB_API_URL` and never logs it; `git-auth.mjs` gives one to git for
  `GITHUB_SERVER_URL`'s origin alone.
- **Inputs never reach a shell.** The step runs each tool with an argument
  array. The pull request's description reaches `check-commits` through the
  event payload or an environment variable and a file under `RUNNER_TEMP`, never
  a script's text.
- **Install.** `npm ci --ignore-scripts` installs release-please and every
  package below it from `package-lock.json` alone, at the versions and integrity
  hashes it records, and runs no dependency's install scripts. The runner's npm
  registry cache serves the same bytes or fails the integrity check.
- **Workflow permissions.** The `release-please` job and the release PR
  workflow's job hold `contents: write` and `pull-requests: write`; the release
  PR workflow runs from the default branch's copy of its file alone
  (`workflow_run`), and only for a release workflow run of a push.
  `release-sums`, `unpublished` and `published` hold `contents: read` alone, and
  `published` reads tags and the registry without credentials; `sdk-release`
  holds `contents: read` and `actions: read`, and its selection step alone gets
  the job's token, which `runs.mjs` sends only to `GITHUB_API_URL`. The pull
  request check holds `contents: read` alone. Every checkout keeps no
  credentials (`persist-credentials: false`), and the history read runs `git`
  against that checkout only. The commands that install release-please refuse a
  checkout that keeps them ([The action step](#the-action-step)), since its
  dependency tree could read a token there that its environment withholds; the
  fetches of `release-pr` get theirs in the environment of the git process that
  makes them, never in its arguments or the clone's configuration.
- **Release PR provenance.** The release PR checks rest on GitHub's signature
  verification of each commit, since GitHub reports the author and committer
  accounts by the emails git recorded, so a commit pushed onto the release PR's
  branch fails them whatever identities it records. One gap remains: GitHub
  commits and signs a web edit as `web-flow` too, so an edit through GitHub's
  web interface by the account `RELEASE_PLEASE_AUTHOR` names passes. With the
  job's `GITHUB_TOKEN`, that account is `github-actions[bot]`, which no one
  signs in as. A token of release-please's own moves the gap to that token's
  account. A GitHub App's account (`<app-slug>[bot]`) is no one's to sign in as
  either, and GitHub's commit signature verification docs describe its signing
  of API requests authenticated as a GitHub App or bot ("Signature verification
  for bots"); they say nothing of API commits made with a user's token. A user's
  personal access token leaves the gap open to that user. Whatever the token,
  the `release-pr` run that first builds the release PR with it checks that
  build, so a token whose commits GitHub does not commit as `web-flow` and
  verify fails that run.
- **The local merge.** `release-merge.mjs` pushes to `release-merge/<N>` and to
  main with the merger's own git credentials and signs the merge with the
  merger's own key, neither of
  which it reads or logs. It reads GitHub's API with `GITHUB_TOKEN`
  (`gh auth token`'s through make), and with that token alone opens a release PR
  in place of one GitHub closed unmerged and moves its labels, never logging it.
- **Publication.** The release workflow's `publish` job is the consumer's; it
  alone needs `id-token: write` for npm trusted publishing, and it publishes the
  release checked out at the tag whose commit the run's provenance attests.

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
- `docs-link.mjs`: `docsUrl(anchor)`, the link to this document a failure
  prints, at the ref the workflow pins.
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
  and at main from a checkout.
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
  runs](#release-workflow-runs); `actionsRuns` against a fake Actions API: the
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
  group](#a-root-module-in-a-linked-group) shows.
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
