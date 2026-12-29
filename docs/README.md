# Documentation

Every page, by what a reader comes for. The [README](../README.md) says what
this repository is and shows one action in use;
[CONTRIBUTING.md](../CONTRIBUTING.md) covers working on it, and
[CHANGELOG.md](../CHANGELOG.md) each release.

## Actions

One page per action: what it does, how to call it, its inputs and outputs,
and what to check when it fails.

- [Go toolchain and caches](go-caches.md): the root action's inputs, its cache
  policy, the runner's remote build cache and its module proxy.
- [Test results across checkouts](test-results.md): how the root action lets
  `go test` replay a result recorded in another checkout, and what callers
  keep forced.
- [npm registry cache](npm-registry.md): `npm-registry`.
- [Native multi-arch builder](buildx-native.md): `buildx-native`.
- [BuildKit cache](buildx-cache.md): `buildx-cache`.
- [Private modules](private-modules.md): `private-modules`.
- [Change scope](scope.md): `scope`, which jobs and packages a change needs.
- [Push acceptance](acceptance.md): `acceptance`, a merge's push reusing its
  pull request's run, and the rules by which a workflow's job names are read.
- [Unchanged scheduled runs](already-passed.md): `already-passed`.
- [Go's next release](next-go.md): `next-go`.
- [Runner labels](runner-labels.md): `runner-labels`, and what it reads of a
  workflow.
- [Private references](private-references.md): `private-references`.
- [SeaweedFS workflow artifacts](artifacts.md): `upload-artifact`,
  `download-artifact`, `artifact-setup` and `build-record`.

## release-please

- [release-please](release-please/README.md): what the action adds to
  release-please, when the stock action is enough, its commands and the
  action step.
- [Release notes](release-please/release-notes.md): entries from the
  first-parent history, the commit message rules, the release PR body and
  linked versions.
- [Releasing](release-please/releasing.md): `go.work.sum`, merging the
  release PR, CI on the staged merge, creating releases and publication.
- [Configuration](release-please/configuration.md): inputs, outputs,
  repository settings, the release-please config and each tool's flags.
- [External dependencies](release-please/dependencies.md): release-please at
  its pinned version and what the action takes from inside it.
- [Interfaces](release-please/interfaces.md): the workflows, the local
  commands and each module's exports.
- [Operations](release-please/operations.md): each failure by its message,
  and what to do.
- [Security](release-please/security.md): what each tool is given and what it
  refuses.
- [Internals](release-please/internals.md): building and testing the action,
  upgrading release-please, and the code map.

## Outside a workflow

- [Local tools](local-tools.md): installing this repository at one commit,
  the pin report, evaluating expressions and reading workflow files.

## How it is built

- [Shared action design](design.md): what this repository owns, and why each
  part is built as it is.
- [Ownership and validation](validation.md): who owns what, what CI
  validates, and what each test suite covers.
