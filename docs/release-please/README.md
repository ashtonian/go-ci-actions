# release-please

`ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA` runs release-please
for a Go monorepo with release notes read from the first-parent history, one
entry per pull request or per commit, linked module versions (a root module tagged `v<version>` among them) whose pins in
go.mod, go.work and Go constants move together,
and the go.work.sum lines a release needs written into the release PR. The
same action runs the checks around a release: the pull request's commit
messages, the configuration, each release commit's go.work.sum, and which
release a push's run publishes to npm. `command` selects one of `release`,
`release-pr`, `check-commits`, `check-config`, `check-release-sums`,
`select-publication` and `check-published`.

```yaml
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - id: release
        uses: ashtonian/go-ci-actions/release-please@FULL_COMMIT_SHA
        with:
          command: release
          token: ${{ secrets.RELEASE_PLEASE_TOKEN || github.token }}
```

The action installs release-please from `release-please/package-lock.json`
with `npm ci --ignore-scripts`, never from the consumer's lockfile, and gives
each tool the token its command needs and only the variables of the job's
environment it names exactly (what node, npm and git need, the runner's proxy
and certificates, and the six `GITHUB_*` values the tools read), so no other
secret reaches release-please's dependencies. The commands that install it
refuse a checkout that keeps its credentials, so check out with
`persist-credentials: false`. It runs on Linux and macOS runners and refuses
Windows. Outputs: `releases-created`,
`paths-released`, `release-shas`, `prs-created`, `pr`, `prs`, `tag` and
`refusals`.

The local merge, `release-merge.mjs`, stages the release PR's signed merge on
`release-merge/<N>`, waits there for CI to pass on that very commit (the CI
workflow's run and every status check the default branch requires), then moves
the default branch to it in one leased atomic push that deletes the staging
branch. A default branch that requires status checks takes that push with no
bypass actor, since the commit carries them. The consumer's CI workflow runs on
`push: branches: ['release-merge/**']`, and its acceptance job records there so
the release's push reuses the run ([Push acceptance](../acceptance.md)).

## When the stock action is enough

Use [release-please-action](https://github.com/googleapis/release-please-action)
when all three hold:

- the repository has one module, or modules that do not require each other,
  so no versions move together;
- every commit on the default branch is one change to list, as when pull
  requests merge by squash, so the notes need no first-parent reading;
- no `go.work.sum` has to follow a release.

This action is for the rest, listed under [Overview](#overview). Its
`first-parent` and `go-work-sum` plugins are ones the stock action cannot
load.

## Pages

- [Release notes](release-notes.md): how entries are read from the
  first-parent history, per pull request or per commit, the commit message
  rules `check-commits` holds, linked versions, and the release PR body.
- [Releasing](releasing.md): `go.work.sum`, merging the release PR, CI on the
  staged merge, creating releases, and publication to npm.
- [Configuration](configuration.md): the action's inputs and outputs, the
  commands at a glance, repository settings, the release-please config and
  manifest, and each tool's flags.
- [External dependencies](dependencies.md): release-please at its pinned
  version, what the action takes from inside the package, and the runner.
- [Interfaces](interfaces.md): the workflows a repository runs the commands
  from, the local commands, and each module's exports.
- [Operations](operations.md): each failure by its message, and what to do.
- [Security](security.md): what each tool is given, and what it refuses.
- [Internals](internals.md): building and testing the action, and the code
  map.

## Overview

`ashtonian/go-ci-actions/release-please` runs
[release-please](https://github.com/googleapis/release-please), at the version
its lockfile pins ([External dependencies](dependencies.md)), for a Go
monorepo whose modules release together from one manifest, with plugins the
stock `release-please-action` cannot load, and the checks a release depends on.
It is a composite action: it sets up Node.js and runs the tool its `command`
input names from the action's own directory. The tools also run outside Actions,
from an install of this repository at the commit a consumer pins ([Local
commands](interfaces.md#local-commands)).

What it adds to release-please:

- **First-parent release notes.** A pull request lands as a merge commit whose
  subject is conventional (`fix(core)!: … (#12)`), and the commits on its branch
  are conventional too. release-please reads the target branch's whole history,
  so it would list each change once per branch commit and again as its merge.
  The `first-parent` plugin keeps the merge: release notes and version bumps
  come from main's first-parent history, one entry per pull request, with what
  its branch commits call for folded in ([First-parent release
  notes](release-notes.md#first-parent-release-notes)). A repository that batches unrelated
  changes in one pull request lists the branch commits instead ([Entries by
  commit](release-notes.md#entries-by-commit)).
- **Linked Go module versions** that read first-parent's commits ([Linked
  versions](release-notes.md#linked-versions)).
- **`go.work.sum` in the release PR.** The `go-work-sum` plugin writes the
  `go.mod` checksums a release requires, and two checks hold the release PR's
  merge and each release commit to them ([go.work.sum](releasing.md#goworksum)).
- **A release PR body that reads back.** release-please 17.13.1 reads a merged
  release PR's body as HTML and loses releases; the action reads it as the
  Markdown release-please writes ([Release PR body](release-notes.md#release-pr-body)).
- **Checks around a release**: the pull request's commit messages ([Commit
  messages](release-notes.md#commit-messages)), the configuration
  ([Configuration](configuration.md)), the release PR's provenance, and the npm
  publication of a release tagged at a push's commit
  ([Publication](releasing.md#publication)).
- **A local merge of the release PR**, `release-merge.mjs`, which merges the
  head the check passed onto the main it read and nothing else, staged on a
  branch of its own until CI has passed on that very commit, so a default
  branch that requires status checks needs no bypass for it ([Merging the
  release PR](releasing.md#merging-the-release-pr)).

The consumer's config names the `first-parent` and `go-work-sum` plugins, which
`check-config` requires, so the stock action, which cannot load them, refuses
the config (`Unknown plugin type: first-parent`) instead of producing duplicate
notes.

### Commands

Each command runs in a job of the consumer's own workflows
([Workflows](interfaces.md#workflows)):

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
inputs](configuration.md#action-inputs)), and runs each tool with `node` from the action's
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
