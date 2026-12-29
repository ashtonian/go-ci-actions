# External dependencies

- **release-please 17.13.1**, pinned in `package.json` and `package-lock.json`,
  with every package below it and its integrity hash. `upstream.mjs` is the
  one module that names the package. It exports the public API the tools use
  and what they take from `release-please/build/src`, paths outside the
  package's documented exports, so the file is the list of what a new release
  must still export. It also holds the replacing of `PullRequestBody.parse`
  and `toString`, and `replaceMethods`, through which `config-check.mjs`
  replaces four of `GitHub`'s methods on the stand-in it reads a checkout
  with: a method to replace that release-please does not have is refused by
  name when the replacement is made. `upstream.test.mjs` fails when another
  module names the package, when the adapter exports what no module takes,
  and when the installed release lacks an export. The methods the plugins
  override are in no list; the tests that drive the plugins through
  release-please's own manifest hold them.
  Through it `plugin.mjs` takes
  `ManifestPlugin` (`release-please/build/src/plugin.js`),
  `LinkedVersions` (`release-please/build/src/plugins/linked-versions.js`),
  `parseConventionalCommits` (`release-please/build/src/commit.js`),
  `ROOT_PROJECT_PATH` (`release-please/build/src/manifest.js`), and
  `CommitSplit` and `CommitExclude` (`release-please/build/src/util/`).
  `plugin.test.mjs` builds the plugin through
  release-please's plugin factory, drives it as the manifest does
  (`preconfigure`, then each path's parse through `processCommits`), pins that
  the manifest parses each path's commits from the object it passed to
  `preconfigure`, after every plugin's (the plugin hands a breaking title under
  GitHub's merge subject to release-please that way), and writes the notes with
  release-please's `DefaultChangelogNotes`, so an upgrade that moves any of
  them, changes how the parser splits a merge's trailers, or makes the changelog
  writer read a header differently fails `npm test`. Dependabot proposes updates
  of the lockfile monthly, and a weekly canary runs `npm test` against the
  newest release before any pin moves ([Upgrading
  release-please](internals.md#upgrading-release-please)); take an update only
  once `npm test` passes on it.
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
- **release-please's file handling.** `go-work-sum.mjs` takes
  `FileNotFoundError` (`release-please/build/src/errors/index.js`) and
  `mergeUpdates` (`release-please/build/src/updaters/composite.js`), and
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
  step](README.md#the-action-step)).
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
