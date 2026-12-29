# Configuration

## Action inputs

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

## Action outputs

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

## Commands at a glance

| Command | Installs release-please | `GITHUB_TOKEN` it passes | History it needs | Outputs |
|---|---|---|---|---|
| `release` | yes | `token` | the pushed commit | `releases-created`, `paths-released`, `release-shas` |
| `release-pr` | yes | `token`, then `check-token` | whole (`fetch-depth: 0`) | `prs-created`, `pr`, `prs` |
| `check-commits` | yes | none | whole (`fetch-depth: 0`) | none |
| `check-config` | yes | none | the working tree | none |
| `check-release-sums` | no | none | fetched if shallow | none |
| `select-publication` | no | `token` | fetched if shallow | `tag`, `refusals` |
| `check-published` | no | none | any; tags from the remote | none |

## Repository settings

- **Default branch.** release-please releases the repository's default branch,
  and every release PR check, `release-pr`'s build check, the local check and
  `release-merge.mjs`, reads the release PR into it
  (`release-please--branches--<branch>`), as GitHub's API names it, unless
  given `--branch`.
- **Merge commits.** Land pull requests as merge commits with the title as the
  subject and an empty message:
  `gh api -X PATCH repos/<owner>/<repo> -f allow_merge_commit=true -f merge_commit_title=PR_TITLE -f merge_commit_message=BLANK`
  ([Commit messages](release-notes.md#commit-messages)).
- **`RELEASE_PLEASE_TOKEN` secret**, optional. Without it, `release` and
  `release-pr` use the job's `GITHUB_TOKEN`, and a release PR opened with it
  starts no workflow, so the pull request CI never runs on it. With it, its
  account authors the release PR's commits, and `RELEASE_PLEASE_AUTHOR` must
  name that account. `release-merge.mjs` needs no CI run on the release PR,
  since CI runs on the merge it stages ([CI on the staged
  merge](releasing.md#ci-on-the-staged-merge)). Use a GitHub App's token rather than a user's
  ([Security](security.md)); an installation token lasts an hour, so a secret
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
  `release-merge/**` ([CI on the staged merge](releasing.md#ci-on-the-staged-merge)). Where
  its acceptance job records receipts, it records on that push too, so the
  release's push to the default branch reuses the run ([Push
  acceptance](../acceptance.md)).
- **Required status checks, no bypass.** The default branch's ruleset or branch
  protection may require the checks CI reports with no bypass actor: the
  release lands as the staged merge, which carries them. The merger pushes to
  `release-merge/**` and to the default branch.
- **The Actions policy allows `workflow_run`**, which starts the release PR
  workflow once a push's release workflow run completes.
- **Labels.** release-please finds a merged release PR to tag by its labels: the
  config's `label`, else `autorelease: pending`. A release PR without them is
  never tagged.

## release-please configuration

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
  object that sets `entries` ([Entries by commit](release-notes.md#entries-by-commit)); any
  value but `merges` and `commits` fails the run.
- **`always-update: true`**, so every run of the release PR workflow rebuilds
  the release PR on main's head and its `go.work.sum` lines stay right
  ([go.work.sum](releasing.md#goworksum)).
- **`separate-pull-requests: false`.** The `go-work-sum` plugin computes one set
  of lines over every module the release tags, which needs the one release PR.
  release-please defaults it to `true` when the config lists one package, so a
  single-package config sets it explicitly.
- **`ignore-pull-request-overrides` unset.** With it, release-please reads each
  commit of a pull request whose description holds a commit override, while
  `check-commits` lets the override stand for them ([Commit
  messages](release-notes.md#commit-messages)), so the release notes would lack what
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

### A root module in a linked group

A repository whose root module `example.com/mono` releases with the modules
below it, `driver`, `client` and `client/rpc`, at one version: the root is
tagged `v<version>`, each module below it `<dir>/v<version>`. The root package
sets `include-component-in-tag: false`, so its tag has no component, and
`component: "mono"`, the name the group lists it by; without that `component`
the group cannot find it ([Linked versions](release-notes.md#linked-versions)), and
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

## Tool flags

The action passes these; a local run ([Local commands](interfaces.md#local-commands)) gives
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
| `--ci-workflow` | workflow file name | `ci.yml` | The CI workflow, whose run on the staged merge must pass ([CI on the staged merge](releasing.md#ci-on-the-staged-merge)). One GitHub does not know counts as having no runs |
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
