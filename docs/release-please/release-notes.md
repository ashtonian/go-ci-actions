# Release notes

## First-parent release notes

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
  configuration](configuration.md#release-please-configuration)). Paths with the same commits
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

## Entries by commit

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

## What release-please cannot read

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

## Commit messages

Releases are cut from [Conventional
Commits](https://www.conventionalcommits.org) (`feat(core): …`,
`fix(core/provider): …`). Each commit counts toward the release paths whose
files it touches; `feat` raises the minor version and `fix` the patch, and a
breaking change raises the major version, or the minor while a module is at `v0`
and the config sets `bump-minor-pre-major`. `check-commits` fails a pull request
that breaks the rules below, and its summary links them as the version that ran
has them: at the ref the workflow pins, which the runner's download directory
(`_actions/<owner>/<repo>/<ref>`) names, at the commit an install made by
`install.cjs` is named for, or at `main` from a checkout of this repository.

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
commands](interfaces.md#local-commands)).

On main, the `release-pr` run warns naming each merge whose entry lacks what
release-please could not read of one of its branch commits. Before the release
PR merges, give that pull request's description an override stating its whole
change, then rerun `release-pr` or push to main. Once the release is published,
repair it by hand: add what release-please would have written (the entry under
its type's section, the `BREAKING CHANGE` note, the references) to that
version's section of the module's `CHANGELOG.md` in a `docs` commit of a feature
pull request, which releases nothing, never in a release commit, and edit the
GitHub release's notes to match the section.

## Release PR body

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

## Linked versions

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
group](configuration.md#a-root-module-in-a-linked-group) shows the configuration.
