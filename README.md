# Go CI actions

GitHub Actions for a Go repository's CI on ephemeral runners: Go installed
with fresh module and build caches, a run narrowed to the jobs and packages a
change needs, a merge's push that reuses what its pull request passed, and
releases of a Go workspace through release-please. Each action is called on
its own, and the tools behind them also run outside a workflow.

The root action installs Go and restores the job's caches. It wraps the
official setup-go and cache actions, pinned by commit, and supports Go
workspaces, workload matrices, Linux and macOS. Runner 2.338.0 or later is
required, self-hosted runners included. Call it after checkout:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<sha>
      - uses: ashtonian/go-ci-actions@FULL_COMMIT_SHA
        with:
          go-version-file: go.mod
      - run: go test ./...
```

## Actions

Some need a service the runner provides, such as a remote build cache or an
artifact gateway; each page says which, and what the action does without it.

Go and its caches:

- **`ashtonian/go-ci-actions`** installs Go and keeps module and build caches
  per workload, in the GitHub cache or the runner's remote build cache and
  module proxy ([Go toolchain and caches](docs/go-caches.md)). It also gives
  tracked files times derived from their content, so `go test` replays a
  result recorded in another checkout ([Test results across
  checkouts](docs/test-results.md)).
- **`npm-registry`** points pnpm, npm and Corepack at the runner's registry
  cache ([npm registry cache](docs/npm-registry.md)).
- **`buildx-native`** selects a buildx builder with a native node per
  architecture, so an arm64 image builds without QEMU ([Native multi-arch
  builder](docs/buildx-native.md)).
- **`buildx-cache`** gives an image build its BuildKit `cache-from` and
  `cache-to` entries ([BuildKit cache](docs/buildx-cache.md)).
- **`private-modules`** lets the job's `go` commands read private module
  repositories, with a token git sends to those repositories alone ([Private
  modules](docs/private-modules.md)).

What a run has to do:

- **`scope`** decides which of a workflow's jobs a change needs and, for Go
  jobs, which packages they check ([Change scope](docs/scope.md)).
- **`acceptance`** lets the push that merges a pull request skip the checks
  the pull request already passed on the same tree ([Push
  acceptance](docs/acceptance.md)).
- **`already-passed`** tells a scheduled workflow whether named jobs already
  passed on this commit ([Unchanged scheduled
  runs](docs/already-passed.md)).
- **`next-go`** names the newest beta or release candidate of Go's next
  release, for a scheduled run on it ([Go's next release](docs/next-go.md)).

Checks of the repository itself:

- **`runner-labels`** fails a workflow that names a self-hosted runner label
  no runner of the repository carries ([Runner
  labels](docs/runner-labels.md)).
- **`private-references`** fails when a tracked file of a public repository
  names private code ([Private references](docs/private-references.md)).

Artifacts and releases:

- **`upload-artifact`**, **`download-artifact`**, **`artifact-setup`** and
  **`build-record`** store workflow artifacts and Docker build records in
  SeaweedFS with the job's own OIDC token ([SeaweedFS workflow
  artifacts](docs/artifacts.md)).
- **`release-please`** runs release-please for a Go workspace whose modules
  release together, with release notes read from the first-parent history
  and the checks a release depends on
  ([release-please](docs/release-please/README.md)). One module, or modules
  that do not require each other, need only the stock action ([When the stock
  action is enough](docs/release-please/README.md#when-the-stock-action-is-enough)).

## Outside a workflow

A Makefile, a hook or a test calls the same tools from an install of this
repository at one commit, which `install.cjs` places and prunes. The install
also holds a report of the commits a checkout pins, GitHub's own expression
evaluator and the workflow readers the checks use ([Local
tools](docs/local-tools.md)).

## Pinning and upgrading

Pin every action to the full commit SHA of a release you have reviewed, with
the release in a comment (`@<sha> # v1.2.3`). Releases are signed, immutable
`vX.Y.Z` tags, and [CHANGELOG.md](CHANGELOG.md) says what each one changes and
what a consumer has to change with it. Upgrade by changing the SHA in a
reviewed pull request, and roll back by restoring the previous one.

## Documentation

- [docs/README.md](docs/README.md) lists every page.
- [CONTRIBUTING.md](CONTRIBUTING.md) covers running the tests, changing an
  action and releasing.
- [Shared action design](docs/design.md) explains what this repository owns
  and why.
