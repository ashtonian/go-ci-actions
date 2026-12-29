# Go CI actions

Install Go and reuse fresh module/build caches across ephemeral GitHub Actions
runners. This action wraps commit-pinned official setup-go and cache actions.
It supports Go workspaces, workload matrices, Linux and macOS. Runner 2.338.0
or later is required, including on self-hosted runners.

Use ashtonian/go-ci-actions@FULL_COMMIT_SHA after checkout, with go-version-file
or go-version, and workload for matrix variants. Consumers pin a reviewed commit;
immutable version tags identify releases.

## Interface

Optional inputs: go-version (empty), go-version-file (go.mod), check-latest
(false), workload (empty), cache-dependency-path (empty: the manifests under
go-version-file's directory, see Policy), cache-mode (read-write),
cache-key-prefix (go-v1), seed-from-other-workloads (true),
max-staleness-hours (2), build-cache-backend (auto), module-proxy (auto) and
test-input-mtimes (content, see Test results across checkouts).

Set cache-mode to read-only to restore without pruning or saving; off installs
Go without restoring or saving caches, and leaves the checkout's file times
alone. Include matrix variants, build flags and external C library versions in
workload. Go does not detect changes to cgo system libraries. Keep forced
execution (`-count=1`) for integration, benchmark and other
environment-dependent checks in caller workflows.

Outputs: go-version, actual-toolchain, build-cache-backend (github, remote or
off), module-proxy (the runner proxy in use, or empty), cache-primary-key
(empty when nothing is archived, which includes cache-mode off),
cache-matched-key, cache-hit, test-input-mtimes (content when the checkout's
tracked files carry content-derived times, off otherwise). A prefix restore
provides reuse even when cache-hit is false.

## Policy

Keys include runner OS/architecture, resolved GOVERSION, a digest of
workflow/job/workload, manifests, run ID and run attempt. Successful jobs save
fresh state. Restore order is same workload/manifests, same workload with older
manifests, then a compatible compiler seed when enabled. GitHub enforces branch
and repository cache scope; sharing action code does not share cached contents.

The manifest digest is computed only when something is archived (see the table
under Module proxy); a job whose build objects and modules both come from the
runner reads no manifests at all. With cache-dependency-path empty it covers
every go.mod, go.sum, go.work and go.work.sum under the directory holding
go-version-file, so sibling checkouts elsewhere in the workspace neither slow
setup nor change the key; with the default go-version-file that directory is
the workspace root. Explicit patterns are relative to the workspace, one per
line, `!` excludes matches and `#` starts a comment. Either way `**` does not
enter dot-directories or symlinked directories, `node_modules` is skipped, and
a pattern or go-version-file outside the workspace fails setup. The digest is a
SHA-256 over each matched file's SHA-256 in sorted path order; no match gives
an empty digest. The identity step logs how many manifests it hashed.

Before successful post-save, build objects unused since setup began are pruned
with two hours of slack for Go's mtime-touch granularity. Long jobs retain
objects used early. Module source is not age-trimmed. The post step walks only
the directories the archive holds and does not run when nothing is archived.
Logs and job summaries report restored/missed state, module/build bytes (`not
archived` for a directory the archive does not hold), trimmed bytes and
maintenance time. Official cache logs report transfer timing.

## Remote build cache

A self-hosted runner can provide a shared build cache: it sets
GOCACHEPROG_REMOTE_URL and puts a `gocacheprog`
[GOCACHEPROG](https://pkg.go.dev/cmd/go/internal/cacheprog) plugin on PATH.
With build-cache-backend auto (the default) the action then exports
GOCACHEPROG, and GOCACHEPROG_DIR under RUNNER_TEMP unless the runner sets one.
The plugin serves and stores build objects; the GitHub cache keeps only the
module cache. Without both signals, or with build-cache-backend github, build
objects stay in the GitHub cache. A GOCACHEPROG inherited from the runner is
cleared then, and in off mode, so each mode means what it says.

Linters keep their caches there too. With the remote backend the action also
exports GOLANGCI_LINT_CACHEPROG as the same plugin (unless the job sets it), so
golangci-lint v2.13 and later stores its analysis cache through the plugin;
staticcheck 2026.2 and later reads GOCACHEPROG itself. Both then hit across
runners on the same terms as build objects: their keys cover sources,
dependencies, the linter version and configuration, and the entries another
ref can read come only from runs on a trusted ref (see *Who fills the shared
cache*). golangci-lint (v2.15.0, `computeGoModSalt`) also salts every key with
the run's `--build-tags` and the whole content of the module's `go.mod`: lint
runs with different tags share no analyses, and any change to a module's
`go.mod`, a comment included, re-lints that module cold until a trusted-ref run
stores its new entries. Measured in a consumer's pull request that bumped one
dependency in its `go.mod`: every lookup for that module missed.

Job containers can consume the same runner-owned setup through the mounted
tool cache. Before accepting a job, the runner places a native executable at
`$RUNNER_TOOL_CACHE/go-ci-cache/v1/gocacheprog` and writes `config.json` beside
it with
`{"version":1,"remoteURL":"https://cache.example","moduleProxyURL":"http://proxy.example:3000","npmRegistryURL":"http://npm.example:4873"}`;
every endpoint is optional (see Module proxy and npm registry cache). Use a real copy of the
executable: links into the host image do not resolve in a job container.
Endpoints must be HTTP(S), without embedded credentials, a fragment, commas or
pipes. The bundle contains no token; uploads still use the current job's OIDC
authorization.

Auto mode discovers this bundle when the environment/PATH contract is absent.
An explicit endpoint takes precedence. A missing bundle or helper retains the
GitHub backend; a malformed manifest fails setup. Explicit github/off modes
ignore the bundle. The runner owns its contents and lifetime; the action does
not download a helper or infer a site endpoint.

| cache-mode | Plugin | GitHub cache (modules) |
| --- | --- | --- |
| read-write | Reads and uploads | Restores; saves on success |
| read-only | GOCACHEPROG_READ_ONLY=true | Restores only |
| off | Not used | Not used |

Uploads need the job's OIDC token: grant `permissions: id-token: write`.
Without it the plugin reads only, and the action logs a notice. What a token
lets a job write is the cache service's policy, not this action's.

Module archives are keyed by OS, architecture, workload digest and manifests,
without the run ID or compiler. Module content is fixed by the manifests, so
each workload saves once per manifest set instead of once per run. Restores
fall back to the same workload's older manifests, then (with
seed-from-other-workloads) to any workload's archive. The local plugin
directory is per job and is not trimmed, measured or archived;
max-staleness-hours applies to the GitHub backend only.

## Test results across checkouts

`go test` replays a passing package's result from the build cache when nothing
it depends on changed. The key covers the test binary (the package, every
dependency, build flags, toolchain), the cacheable test flags, the environment
variables the test read, and every file inside the module it opened or
stat'ed, recorded by absolute path, size, mode and modification time, not by
content (`cmd/go/internal/test`, `hashOpen`). A file modified less than two
seconds before the run disables caching for that package. `actions/checkout`
writes every file at checkout time, so with checkout times no package whose
tests read `testdata` ever matches a result recorded in another job, even
though its compiled objects hit the shared cache.

With test-input-mtimes `content` (the default), setup gives every tracked file
and symbolic link in the Git work tree holding go-version-file a modification
time derived from its bytes, after checkout and before any test runs:

- **Derivation.** SHA-256 over a versioned prefix and the file's bytes (a
  link's target path for a symbolic link); the first 48 bits become
  2000-01-01T00:00:00Z plus 29 bits of seconds and 19 bits of binary fraction.
  Every time falls between 2000 and 2017: years older than the two-second
  cutoff, and inside 32-bit seconds. The fraction is exact as a double and
  survives Node's microsecond timestamps, so identical bytes give an identical
  time in every checkout on every runner, and adjacent fractions stay
  distinct. Go also keys on size, so a false match needs two different
  contents of the same size at the same path whose 48 bits collide:
  probability 2^-48 per pair (2^-29 on a filesystem that stores whole
  seconds). The runners' ext4/XFS and APFS store nanoseconds.
- **Directories.** Every directory holding a stamped path (and the work tree
  root) gets 2000-01-01T00:00:00Z exactly. Go hashes a directory it reads by
  its own stat plus every entry's name and stat, so a constant directory time
  still sees an entry added, removed or changed.
- **What is on disk now.** The time comes from the file's current bytes, not
  from the index, so a file a step changed before setup gets its new content's
  time. A file written after setup gets the time of that write, which misses
  (and inside two seconds is not cached at all): conservative. Copies that
  preserve times (`cp -p`, `tar`) keep a content-derived time with its
  content. Nothing may write tracked files while setup runs.
- **Left alone.** Untracked and ignored files (generated during the job, so
  tests reading them re-execute), submodule contents (another repository's
  index), index entries absent from disk (sparse checkouts), sibling
  checkouts in the workspace other than go-version-file's, and files this user
  may not re-time. A workspace without Git, or a work tree outside the
  workspace, is logged as a notice and left unchanged.
- **Git's index.** The index caches each file's stat, so setup refreshes it
  (`git update-index -q --refresh`) after stamping; without that, plumbing
  such as `git diff-index --quiet HEAD` would report every file as changed. A
  file that differs from the index still shows as modified.

The log line reports the files, links and directories stamped and the time
taken. The cost is one read of the tracked bytes by setup plus one by Git's
refresh, which rehashes every re-timed file: in a Linux container on 4 CPUs,
a consumer's 62,950-file, 952 MB checkout (921 MB of it benchmark results)
took 3.0 s, 2.0 s of it the refresh; this repository's checkout takes tens of
milliseconds. A job that runs no `go test` can set test-input-mtimes `off`.

**What callers keep forced.** Content-derived times make a cached result as
trustworthy as the files Go can see. A test whose outcome depends on anything
else must keep `-count=1`: databases, containers, network services, processes
it starts, the installed `git` or other tools, the wall clock, kernel features
(io_uring availability, cgroups), hardware, randomness it does not seed, and
files outside the module. Integration, E2E, benchmark and fuzz lanes keep
`-count=1`. A flag outside go test's cacheable set (`-benchtime`,
`-coverprofile`, `-cpu`, `-failfast`, `-fullpath`, `-list`, `-outputdir`,
`-parallel`, `-run`, `-short`, `-skip`, `-timeout`, `-v`) disables result
caching for the run: `-count=1` by convention, but also `-bench`, `-shuffle`
and `-args`. Build flags such as `-race`, `-tags` and `-trimpath` are part of
the test binary's identity and keep caching.

**Who fills the shared cache.** A run with `-count=1` stores no result, and
a remote cache that scopes writes by ref (the site's gate: trusted refs write
the namespace every ref reads, any other ref only its own) keeps a pull
request's results to that pull request. Results another pull request can
reuse therefore come only from a cacheable run on a trusted ref. When pushes
to the default branch skip work a pull request already passed (`acceptance`)
or a change does not touch (`scope`), that run is the nightly. Make the
nightly the backstop and the filler at once: run `go clean -testcache` first,
then the same cacheable command the pull requests run. Every earlier result
is then expired, so every test executes, and the results it stores are what
the next day's pull requests replay. Measured on this repository's fixture:
after `go clean -testcache` the next run executed and the one after replayed
`(cached)`, while a `-count=1` run on a fresh cache left the next cacheable
run to execute again. Environment-dependent lanes keep `-count=1` in the
nightly too.
`go test -json` replays cached packages with their `run`/`pass` events, so
inventories built from `-json` keep working.

**The make hazard.** Content-derived times are years in the past. A tool that
decides freshness by comparing a tracked input's time with an output restored
from a cache (make, `tsc --build`, Cargo's local-crate fingerprints) sees every
restored output as newer than its inputs and skips the rebuild even when the
input changed. Checkout times hide this today because every input looks new.
Before adopting this release, a caller checks its rules that compare tracked
inputs with outputs restored from actions/cache or another job, and sets
test-input-mtimes `off` on those jobs (or removes the restored outputs).
Outputs a job builds itself are unaffected: they are newer than any stamped
input. Two tracked files compared with each other (a checked-in generated file
and its source) have an arbitrary but stable order, as with checkout times,
whose order follows checkout order.

## Module proxy

A self-hosted runner can provide a Go module proxy (the
[GOPROXY protocol](https://go.dev/ref/mod#goproxy-protocol)): it sets
GO_MODULE_PROXY_URL, or `moduleProxyURL` in the bundle for job containers; the
variable wins. With module-proxy auto (the default) the action asks the proxy
for `/readyz`, which must answer 200 within 3 seconds, and on success exports

```text
GOPROXY=<proxy>|<the job's go env GOPROXY>
```

`|` makes the go command move to the next entry on any error, so a proxy that
fails mid-job costs speed, not the build. Checksum verification is unchanged:
go.sum and GOSUMDB still check every module, and GOPRIVATE paths still skip
every proxy. Modules then stay out of the GitHub cache:

| Build cache | Module proxy | GitHub cache holds | Key namespace |
| --- | --- | --- | --- |
| remote | ready | nothing; restore and save are skipped | none (empty key) |
| github | ready | build objects | `<prefix>-build-…` |
| remote | none, off or not ready | modules | `<prefix>-mod-…` |
| github | none, off or not ready | build objects and modules | `<prefix>-…` |

The action leaves GOPROXY alone, and archives modules as before, when the job
sets GOPROXY itself, when `go env GOPROXY` is `off`, with module-proxy off, or
when the proxy is absent or fails the probe; the last logs a notice naming the
proxy and the failure. A malformed endpoint fails setup. The proxy decision
does not depend on cache-mode: off disables the GitHub cache and the build
plugin, not the module source. Only a ready proxy is used, because every
module request tries it first: a dead one that drops connections would stall
each request before the fall-through.

The go-v1 namespace and workload digest preserve existing local-helper warm
caches. Empty manifest sets are supported for scaffold-generation jobs.
Cache paths must not contain credentials.

## npm registry cache

`ashtonian/go-ci-actions/npm-registry@FULL_COMMIT_SHA` points pnpm, npm and
Corepack at a registry cache the self-hosted runner provides (any npm registry
server, such as Verdaccio). The runner sets NPM_REGISTRY_CACHE_URL, or
`npmRegistryURL` in the bundle for job containers; the variable wins. Run it
before installing the package manager and before any install step:

```yaml
- uses: ashtonian/go-ci-actions/npm-registry@FULL_COMMIT_SHA
- uses: pnpm/action-setup@<sha>
- run: pnpm install --frozen-lockfile
```

With mode auto (the default) the action asks the cache for `/-/ping`, which
must answer 200 within 3 seconds, and on success exports

```text
pnpm_config_registry=<cache>/
npm_config_registry=<cache>/
COREPACK_NPM_REGISTRY=<cache>
```

pnpm 11 and later read `pnpm_config_*` and ignore `npm_config_*`, so both are
set. Neither client falls back to a second registry within a run, which is why
only a cache that answers is used: one that does not leaves the job on the
registry it already configures, with a notice naming the cache and the failure.
The action changes nothing when the job's environment already names a registry
in any of those variables (either case), with mode off, or when the runner
provides no cache. Scoped registries and credentials in `.npmrc` keep applying.
Lockfiles are unaffected: they record integrity hashes, which the client checks
whichever registry served the tarball. A malformed endpoint fails the step.

Output: `registry` (the cache URL in use, or empty).

## Native multi-arch builder

`ashtonian/go-ci-actions/buildx-native@FULL_COMMIT_SHA` selects a buildx
builder with one native node per architecture for the rest of the job:
linux/amd64 on a BuildKit started in the job's own Docker daemon, and
linux/arm64 on a remote arm64 BuildKit reached over mutual TLS. A
multi-platform `docker buildx build` (or GoReleaser, or
docker/build-push-action) then runs each platform's `RUN` steps on its own CPU,
with no QEMU. Runners that cannot register binfmt handlers need this for any
arm64 image whose build executes arm64 code.

The runner supplies the arm64 BuildKit, as it supplies the build cache:
`BUILDKIT_ARM64_ENDPOINT` (`tcp://host:port`) and `BUILDKIT_ARM64_TLS_DIR`
(a directory holding `ca.crt`, `tls.crt` and `tls.key`). The `arm64-endpoint`
and `arm64-tls-dir` inputs override them. The TLS server name is the
endpoint's host. The action fails before creating anything when either is
missing or a certificate file is unreadable, so a runner without the client
certificate reports that instead of a later TLS error.

```yaml
- uses: ashtonian/go-ci-actions/buildx-native@FULL_COMMIT_SHA
- run: docker buildx build --platform linux/amd64,linux/arm64 .
```

Output: `name`, the builder, which is also the job's current builder. The
action sets `BUILDX_CONFIG` to an empty directory for the rest of the job: the
remote driver refuses a BuildKit config file, and later buildx calls read the
selection from there. Use it once per job. A Dockerfile that cross-compiles in
`$BUILDPLATFORM` stages should keep a single amd64 builder, because on this
builder its compile stage would run on the arm64 node.

## BuildKit cache

`ashtonian/go-ci-actions/buildx-cache@FULL_COMMIT_SHA` gives one image build
its BuildKit `cache-from` and `cache-to` entries: a registry cache in a
registry the job is already logged in to, or GitHub's cache when it names no
registry.

```yaml
- uses: docker/login-action@<sha>
  with: {registry: "${{ secrets.HARBOR_REGISTRY }}", username: ..., password: ...}
- id: cache
  uses: ashtonian/go-ci-actions/buildx-cache@FULL_COMMIT_SHA
  with:
    registry: ${{ secrets.HARBOR_REGISTRY }}
    repository: example/buildcache/server
    platforms: linux/amd64
- uses: docker/build-push-action@<sha>
  with:
    platforms: linux/amd64
    cache-from: ${{ steps.cache.outputs.cache-from }}
    cache-to: ${{ steps.cache.outputs.cache-to }}
```

A registry has no branch scoping of its own, so the tag carries it. The
default branch (pushes, schedules and dispatches on it) writes and reads
`<scope>`; a pull request writes `<scope>--pr-<number>` and reads it, then
`<scope>`; any other branch does the same with `branch-<name>`, a merge group
with `merge-group`. A pull request therefore never changes the layers a
default-branch build imports, which is the isolation GitHub's cache gives. The
export is an OCI image manifest (`image-manifest=true,oci-mediatypes=true`),
which Harbor stores where it refuses BuildKit's default cache index, with
`ignore-error=true` so a failed export does not fail the build; a missing or
unreadable import is a cold build. Without a registry the entries are
`type=gha,scope=<scope>` (GitHub scopes them by branch itself).

Platforms name the cache too: `platforms: linux/amd64` writes
`<scope>--linux-amd64`. On a builder with more than one node, such as
[buildx-native](#native-multi-arch-builder)'s, every node exports its own
platform's cache to the same reference and the last to finish wins: measured
on a two-node builder, a cold rebuild reused the amd64 layers and re-ran every
arm64 step. The action therefore refuses more than one platform on a
multi-node builder (it reads `docker buildx inspect`); build each platform in
its own invocation with its own `platforms` and combine the digests
(`docker buildx imagetools create`). A single-node builder exporting several
platforms writes them in one manifest and is accepted.

Inputs: `registry` (host, no scheme; empty uses `type=gha`), `repository`
(required with a registry: a lower-case path, by convention
`<project>/buildcache/<image>`, so a retention rule can match the cache
repositories alone), `scope` (default the job ID), `platforms` (comma- or
newline-separated, default empty), `mode` (`max`, every stage's layers, or
`min`) and `builder` (default the current one). Outputs: `cache-from` (one
entry per line, as build-push-action takes it; repeat `--cache-from` per line
for `docker buildx build`), `cache-to` and `backend` (`registry` or `gha`).

Credentials and reach are the runner's and the repository's, not this
action's: the job logs in to the registry with a robot that may push to the
project, and the builder's nodes must reach the registry and its layer
storage. In the site's runners that is Harbor for the private sets; public
sets, whose egress excludes the LAN, use GitHub's cache.

## Change scope

`ashtonian/go-ci-actions/scope@FULL_COMMIT_SHA` decides which of a workflow's
jobs a change needs and, for Go jobs, which packages they check. It runs first,
in a job the others need, and is how a repository follows "CI runs only on what
changed".

- **Base.** A pull request is measured from the base its merge commit merges
  into (the first parent of the checked-out merge; the event's base SHA when
  the checkout is not that merge, which can only widen the diff). A merge
  group is measured from its `base_sha`. A push to a branch is measured from
  the head of the newest successful run of the same workflow file on that
  branch (this repository, not the running run; the newest `lookback` (20)
  are consulted), so a push whose predecessor failed or was cancelled still
  checks that predecessor's changes. Only `push` and `schedule` runs count:
  a push ran the scope measured from an earlier base and a schedule ran
  everything, while a `workflow_dispatch` can narrow its work through inputs
  the scope never sees (a fast-runner dispatch), so a green one is no base.
  acceptance's green-base check counts the same runs. A history workflow
  that runs more than the checks, such as a release pipeline that calls the
  CI workflow and then tags or publishes, names its checking jobs in
  `history-jobs`: a run is then green when, in its latest attempt, every job
  each of those IDs shows (`name`, `name (variant)`, `name / job`) succeeded
  or was skipped and at least one succeeded, whatever its other jobs did or
  however the run concluded. A push run must not
  narrow its jobs by anything but the scope's outputs, or this induction
  breaks. A shallow checkout is enough: the base commit is
  fetched with the job token when it is missing.
- **Full runs.** `workflow_dispatch`, a pull request labelled `full-label`
  (`full-ci`), `full: true`, a tag push and any other event run every job and
  every package. A `schedule` run does too, unless the newest green scheduled
  run on the branch of the workflow the schedule triggers (the caller, when
  this is a reusable workflow) was on this same commit: then the branch has
  not moved since the last green nightly and nothing runs. So does
  anything the scope cannot decide: no green run to compare with, a
  run-history API error, a base that cannot be fetched or diffed. Those log a
  warning and set `reason`.
- **Jobs.** `jobs` maps each job ID to its inputs: path globs, Go package
  patterns, or both. A job runs when one of its paths changed or one of its Go
  packages is affected. A Go job's paths are its own configuration and
  scripts (a linter config, a test script), so when one of them selects it
  the job checks every package; `wide-jobs` lists those jobs. A change to any `shared` path (workflow files, CI
  scripts, the files that pin the toolchain) runs every job. Globs are
  repository-relative: `**` as a whole segment spans directories, `*` and `?`
  stay within a segment, dot files match, everything else is literal. In a
  job's `paths`, `shared` and `go-ignore`, a glob starting with `!` excludes:
  a file matches the list when it matches one of its globs and none of its
  `!` globs, wherever they appear (dorny/paths-filter's `some-with-excludes`),
  for example `["app/**", "!app/web/**", "!**/*.md"]`. A list of only
  `!` globs fails the step.
- **Go packages.** When a job names Go package patterns (`./...`, `./dir/...`,
  `./dir`, `.`, relative to `go-directory`), the scope loads the package graph
  of every module in the workspace with `go list -e -test` (with `go-tags`),
  once per `go-builds` configuration, unioned, and computes the affected
  packages: each package that holds a changed file,
  plus every package whose build or tests depend on one, across modules. A
  file belongs to the package of its directory, or else of the nearest
  ancestor whose `testdata` tree holds it, and to every package whose
  `//go:embed` patterns cover it, its tests' patterns included, wherever
  that package lives: a file two packages embed selects both, and so does a
  file one package embeds from another's directory. A file that is there
  belongs to the packages `go list` reports as embedding it. A removed file is
  matched against the patterns themselves, as `go build` read them before:
  each segment as Go's `path.Match` matches it, a directory's tree without
  names that start with `.` or `_` (kept by `all:`), never a `.git`, `.hg`,
  `.bzr` or `.svn` directory, and never below a directory that holds a
  go.mod. Deleting an embedded file so selects its embedders. A package that
  fails to load is
  always affected; one whose files the tags exclude is not broken. A test
  that reads a file outside its package at run time (`../../docs/*.md`)
  declares it in `go-owners`, which maps a glob to the package directories
  that read it; a change to such a file affects them too. Every package is
  affected when a module's go.mod or go.sum, go.work or go.work.sum changes,
  when a removed Go file leaves no package behind, when `go list` fails, or
  when a changed file outside `go-ignore` belongs to no package and no
  `go-owners` entry: list documentation and other files no Go code reads in
  `go-ignore`, never code inputs. Grep the tests for `ReadFile`, `Open` and
  `Glob` of relative paths before narrowing either list.
- **Binaries.** A job that tests built binaries (a compliance suite, a soak,
  a release snapshot) names them in `go-binaries` (`["./cmd/appd"]`,
  relative to `go-directory`) instead of `go`. It runs when a file the
  binaries' build reads changed: the Go, cgo, C, C++, Objective-C, Fortran,
  assembly, SWIG and `.syso` sources and the embedded files of every package
  in their `go list -deps` closure that lives in the checkout, the
  `default.pgo` beside each main package (the profile `-pgo=auto` builds
  with, added, changed or removed), their modules'
  go.mod and go.sum, and go.work. A source file beside such a package's
  sources counts whether or not the build reads it now, so one that was
  removed, or that a build constraint the change added excludes, still
  selects the job. A removed file counts too when one of the package's embed
  patterns covered it. A change to a test file or testdata does not select it;
  its own harness goes in its `paths`. So does a file a C, cgo or assembly
  source includes that `go list` names in no field: one of another extension
  (`#include "table.inc"`) or outside the package's directory. `go build`
  does not rebuild for a change to such a file either. Every changed file
  counts, `go-ignore`d ones
  too, since a binary can embed a document. A full Go scope (a manifest, an
  unowned file, `go list` failing) or a closure that does not load selects it.
  Its selection is `"all"`: it checks the binaries whole. A job names `go` or
  `go-binaries`, not both.
- **Build configurations.** A repository that builds for several platforms or
  tag sets lists them, and the scope loads one graph per `go-builds` line and
  `go-tags` line, every pair, and unions them. `go-builds` lines are
  `KEY=VALUE` pairs from GOOS, GOARCH, GOARM, GOAMD64, GOARM64, CGO_ENABLED,
  GOEXPERIMENT and `tags=a,b` (added to every tag set), for example
  `GOOS=linux GOARCH=amd64` and `GOOS=darwin GOARCH=arm64`; none is the
  runner's own platform. `go-tags` lines are tag sets (`unit,integration`;
  `-` is the empty set); one line is one set, and none is no tags. List each
  set a constraint can tell apart: a superset does not cover a file behind
  `!integration`. In the union a package that builds only for one platform or
  tag set is owned and its dependents found, and an error only some
  configurations hit (build constraints excluding every file) does not make
  it broken. Each configuration is one `go list` over the workspace, about a
  second on a dozen-module workspace once modules are in the cache.

The job IDs in `jobs` are the workflow's job IDs, and the jobs gate on the
scope job's output with `contains(needs.scope.outputs.jobs, '"<id>"')` (a
string test, so a skipped scope job selects nothing rather than failing the
expression). A job that runs only on its paths or packages of a larger group,
such as a matrix or a chain, gates on the ID of the job that aggregates it, so
push acceptance (below) can match it against the pull request's results.

```yaml
jobs:
  scope:
    runs-on: <runner>
    permissions: {contents: read, actions: read, id-token: write}
    env:
      CI_ARTIFACT_ENDPOINT: ${{ secrets.CI_ARTIFACT_ENDPOINT }}
    outputs:
      jobs: ${{ steps.accepted.outputs.remaining || steps.scope.outputs.jobs }}
      selections: ${{ steps.scope.outputs.selections }}
      wide-jobs: ${{ steps.scope.outputs.wide-jobs }}
      go-packages: ${{ steps.scope.outputs.go-packages }}
    steps:
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - uses: ashtonian/go-ci-actions@FULL_COMMIT_SHA # Go for the package graph
      - id: scope
        uses: ashtonian/go-ci-actions/scope@FULL_COMMIT_SHA
        with:
          jobs: |
            {
              "test": {"go": ["./..."]},
              "image": {"paths": ["Dockerfile", ".dockerignore"], "go": ["./cmd/app"]},
              "docs": ["docs/**", "**/*.md"]
            }
          shared: |
            .github/workflows/ci.yml
            scripts/ci/**
          go-ignore: |
            docs/**
            CHANGELOG.md
      - id: accepted
        if: github.event_name == 'push'
        uses: ashtonian/go-ci-actions/acceptance@FULL_COMMIT_SHA
        with:
          mode: verify
          scope: ${{ steps.scope.outputs.outputs-file }}
          variables: ${{ toJSON(vars) }}
  test:
    needs: scope
    if: contains(needs.scope.outputs.jobs, '"test"')
    steps:
      - env:
          # {"<module dir>": ["./pkg", "."]}: go test each module's list, or
          # every package when the job is in wide-jobs.
          PACKAGES: ${{ contains(needs.scope.outputs.wide-jobs, '"test"') && 'all' || needs.scope.outputs.go-packages }}
        run: ...
```

Inputs: `jobs` (required), `shared`, `full` (`false`), `full-label`
(`full-ci`), `workflow` (the workflow file whose green runs are a push's base;
default the running workflow, which in a reusable workflow is its caller),
`jobs-workflow` (the workflow file that defines the job IDs in `jobs`;
default `workflow`. A reusable workflow that scopes its own jobs while its
caller's runs are the trunk history leaves `workflow` empty and names itself
here; one whose own runs are the history, called by a release, sets
`workflow` to itself instead),
`history-jobs` (job IDs of `workflow`, one per line, whose jobs decide
whether its run is green; default empty, the run's conclusion; an ID
`workflow` does not define fails the step. It lists the newest `lookback`
completed runs instead of successful ones and adds one jobs listing per run
that qualifies, `GET actions/runs/<id>/jobs?filter=latest`, newest first
until one is green; a listing that fails runs everything with a warning, as
a run-history error does), `lookback` (20, 1-100), `path`
(`.`: the checkout's directory under the
workspace, as actions/checkout's `path`; git runs there and the workflow
files, every glob, `files` and `go-directory` are relative to it, so a
repository whose go.mod replaces siblings such as `../lib` can be checked out
at `app/` beside them), `go-directory` (`.`), `go-tags` (tag sets, one
per line), `go-builds`,
`go-ignore`, `go-owners` (JSON, glob to package directories) and `token`
(`github.token`; needs `actions: read` for a push and `contents: read`).
Outputs: `full` (`true` when every job and package is in scope), `jobs` (JSON
array of the selected job IDs, in `jobs` order), `wide-jobs` (the selected
jobs that check every package), `selections` (JSON object of each selected
job to what it checks: the affected Go packages its patterns match, as import
paths, or `"all"` for a job that checks everything or has no Go patterns), `parent-selections` and `parent-files` (on a
push of a merge commit, the same measured from the merge's first parent, as
the pull request's run measured them; empty otherwise or when that
measurement fails), `tested`, `tested-selections`, `tested-parent-selections`,
`tested-files` and `tested-parent-files` (on a push of a merge whose pull
request run checked the head merged into an older trunk commit, because
another merge landed first: that run, commit and merge tree as JSON
`{"run", "base", "tree"}`, the selections and changed paths from that tree to
this one, and the same from that commit over this tree; see [Push
acceptance](#push-acceptance)), `base`, `files` (a file listing the changed paths, one
per line; empty for a full run), `reason`,
`go-packages` (JSON object of module directory, relative to `go-directory`, to
the package directories to check relative to the module, `"./..."` for all;
modules with nothing affected are absent), `go-args` (the affected packages'
import paths, space-separated, or each module's `path/...` when every package
is in scope), `go-reason` and `outputs-file` (the path of a JSON file holding
every other output by name, for acceptance verify's `scope` input in the same
job). `go-args` runs from `go-directory` as one `go
test` across a workspace's modules. Both forms name packages, which puts `go
test` in package list mode: it caches test results, so with the remote cache
an affected package whose test inputs did not change replays from cache
rather than running (flags such as `-count=1` turn that off). The lists hold
every affected package of the graph loaded with `go-tags`, including packages
that exist only under a tag or hold only test files. `go test` and `go vet
-tags ...` take them all; a command that names packages without the tags, or
`go build`, refuses those two kinds by name, so leave them out first (`go list
-e` reports a tag-only package's error, and a test-only one has no `GoFiles`).
golangci-lint reads its arguments as directories, not import paths: give it
`go-packages`' directories, or map `go-args` through `go list -f '{{.Dir}}'`. The log lists the
changed files, each job's decision and why, and the Go packages; the job
summary repeats the decision. Invalid `jobs`, globs or patterns fail the step,
and so does a job ID `jobs-workflow` does not define (a typo would otherwise
leave that job never selected).

When a job ran that should not have, or the other way round, read the scope
step's log: each job line names the file or package that selected it, and
`reason` and `go-reason` say what the change was measured from and why the Go
scope widened. A push that runs everything with `no green run of this workflow`
has no successful run within `lookback`, or with `history-jobs` none whose
named jobs all passed; one with `diff against <sha> is
unavailable` could not fetch that commit (force-pushed away, or a token without
`contents: read`).

## Push acceptance

`ashtonian/go-ci-actions/acceptance@FULL_COMMIT_SHA` lets the push that merges
a pull request skip the checks the pull request already passed on the same
tree. A pull request run tests GitHub's merge commit of the head into the base;
when the merge button then pushes a merge commit with that tree, running the
same workflow file over it again repeats work whose result is known. The same
holds for a merge staged on a branch of its own and validated there before it
lands, as `release-merge.mjs` stages a release ([Release
Please](#release-please)): the push to the default branch lands the very commit
the staging push's run checked.

- **record** runs in the pull request, in a job that needs every validation
  job. It refuses unless the event is a pull request from this repository and
  the checkout is the event's merge commit (`GITHUB_SHA`, second parent the
  head), the event is a `workflow_dispatch` on a branch and the checkout is
  that branch's head, or the event is a push to a branch other than the
  default branch and the checkout is the pushed commit, and no job in
  `results` failed or was cancelled. A
  dispatched run is how a pull request whose own run cannot start (a bot's,
  under an owner-only actor policy) gets validated; its receipt serves the
  merge when the merge has the head's tree, as it does when the branch
  contains the default branch. A staged push's receipt serves the push of
  that same commit to the default branch. It stores a receipt, `acceptance.json`, as the
  run's `acceptance` artifact in SeaweedFS (seven-day retention): the
  repository, workflow file, run ID and attempt, the event, the commit the run
  checked out, and a SHA-256 of the repository variables. Nothing else: which
  jobs passed and what each checked are read from GitHub and the push's own
  scope.
- **verify** runs first in the push. It reuses a required job only when all
  of these hold:
  1. the push is the first attempt of a push to the default branch, and the
     pushed commit is a merge whose first parent is the previous head
     (`before`);
  2. `base` (the scope's base) has a successful push or schedule run on the
     default branch of the same workflow file, or of `history-workflow` when
     set (`green_base`); with `history-jobs`, a completed one whose named
     jobs passed, as scope judges it;
  3. the latest validation run of that workflow completed successfully and was
     last updated within `max-age-hours` (168, the receipts' retention): of
     the staged runs, a push of the pushed commit itself to another branch of
     this repository, when there are any; otherwise of the pull_request and
     workflow_dispatch runs, from this repository, for the merge's second
     parent;
  4. that run's final attempt stored a receipt for the same repository,
     workflow file, event, run ID, attempt and variables digest;
  5. GitHub's copy of the commit the receipt names is this merge as the run
     checked it: for a pull request run, a commit whose parents are exactly
     `before` and the head, with the push's tree, committed no later than the
     run was created, or, when another merge landed first, the merge the
     scope rebuilt for this run (`tested`: parents its `base` and the head,
     its `tree`, committed no later than the run was created); for a
     dispatched run, the head itself, with the push's
     tree, in a workflow whose `workflow_dispatch` declares no inputs; for a
     staged run, the pushed commit itself;
  6. the run's jobs, as GitHub's jobs API shows their latest attempt, include
     the job, every one shown for it succeeded or was skipped and at least one
     succeeded;
  7. the pull request checked at least what the push needs: its
     `parent-selections` entry covers its `selections` entry. Without
     `parent-selections`, only when `base` is the merge's parent, so both
     were measured from the same commit. When the run checked the merge into
     an older commit, what the push needs of the job must also read nothing
     that differs between the tree the run checked and the push's: the job is
     absent from `tested-selections`, or its entry there names packages, none
     of them in its `selections` entry. Its `tested-parent-selections` entry,
     measured from the commit the run merged into, takes the place of
     `parent-selections`. A dispatched run selected every job
     in full and covers anything. So does a staged run: its scope measured
     from the newest green run on its own branch, or ran in full without one,
     so by the induction the default branch's own pushes rest on, a job it
     passed left nothing of the commit unchecked.

  `required` and `selections` are the push's own scope (the scope action's
  `jobs` and `selections` outputs, which `scope` supplies). Reuse is per job: `remaining` lists the
  required jobs the push still runs (a job the pull request skipped, such as a
  heavy suite it runs only with `full-ci`, failed, or checked less), so the
  rest are skipped even when some must run; `reused` is true when none
  remain. When conditions 1 to 5 fail, `remaining` is every required job.
  With `required` empty, every job the run shows must have succeeded, none
  only skipped, and `remaining` is empty. Anything else, an API or storage
  error included, gives `reused=false` with the reason in `reason`, the log
  and the job summary, and the push's jobs run. Only invalid inputs fail the
  step.

**Why the receipt is only a pointer.** The gateway scopes an artifact write to
the run (repository, run ID, attempt), not to a job: any job of the pull
request's run with `id-token: write` can write the run's receipt, and a pull
request's tests run the pull request's code. Up to v1.12.0 verify trusted the
receipt's lists of passed jobs and selections, so code under review could
have the merge push skip a job that failed. Now the receipt names one commit
and everything else comes from GitHub: the commit's parents, tree and date
(`GET git/commits/<sha>`), the jobs' conclusions (`GET
actions/runs/<id>/jobs`), and the pull request's selections, recomputed by
the push's scope over the same tree. A forged receipt can name only a commit
that passes condition 5, and the jobs it gets credit for are the ones GitHub
shows passed.

One binding stays indirect: GitHub does not report which merge commit a pull
request run checked out, so condition 5 ties it by parents, tree and time.
If the base moved, the run checked the head merged into the older base; a
forged receipt could name a merge into the newer base only if GitHub created
that commit before the run was created, a window of seconds between the
event and the run.

**Why the selections are compared.** The push runs only `required` because
every other job's inputs are unchanged since `base`, the last green run of the
workflow, so `base` must be green. A required job the pull request passed on
this tree is reused only if the pull request checked at least what the push
needs: a job narrowed to the affected packages (or apps, or checks) checks a
set measured from the pull request's base, the merge's first parent, while
the push's set is measured from `base`, and when a red commit sits between
them the push's set is larger. Push X breaks package `state` and its run
fails, so `base` stays before X; a pull request on X touches only `media` and
its `go` job tests `media`; the push needs `state` and `media`, the parent's
scope selects only `media`, and `go` runs. A selection covers another when it
is `"all"` or a superset; a job the parent's scope did not select (one a pull
request runs in a reduced mode, lint only, say) covers only an empty
selection. With `base` the parent, both sets are the same diff and every
passed job is reused; with an older `base`, a job is reused only when the
extra commits touched nothing the pull request did not check.

**When another merge landed first.** With several merges in flight, the pull
request's run often checked the head merged into an older trunk commit than
the one the push lands on: the tree differs, so condition 5 alone reruns
every job. The scope rebuilds what the run checked: the head's latest
`pull_request` run of `jobs-workflow`, the newest commit on the default
branch's first-parent line committed no later than that run was created (a
merge button's commit carries the time it landed), and that commit merged
with the head by `git merge-tree` from the merge base GitHub reports. It
measures the change from that tree to the push's (`tested-selections`) and
from that commit over the push's tree (`tested-parent-selections`). verify
reuses a job only when the receipt names a merge GitHub shows with the same
parents and tree, what the push needs of the job reads nothing that differs
between the two trees, and what the run checked of it covers what the push
needs. The run's result transfers because those inputs are identical in both
trees: over them, the change since the commit the run merged into is the
change it measured. A Go job is judged by package: a merge that landed first
in `state` leaves a push that needs `media` and `app` reusable, while one in
`media` reruns it. An entry of `"all"`, or an empty list (a job selected
through its binaries), reruns the job.
A rebuilt tree that differs from GitHub's (a merge with several bases, which
GitHub merges recursively) reuses nothing; so does a run whose merge GitHub
made before the trunk moved again and the run was created later. The rebuild
costs the run lookup, one `git/commits` read per trunk commit back to the
run's (at most 100, within 60 seconds), one compare and three single-commit
fetches, on pushes of merges only.

**Pass the scope action's `outputs-file` as `scope`.** That one input gives
verify `required` (the scope's `jobs`), `base`, `selections`,
`parent-selections` and the three `tested` values. It is a file because an
input travels in one environment string, which Linux caps at 128 KiB, and the
selections of a workspace with hundreds of packages outgrow that; the file is
written to the runner's temporary directory, so verify runs in the scope
step's job. On a push of a merge, the scope action measures
the change twice over the same checkout: from `base` (`selections`, `files`)
and from the merge's first parent, as the pull request's run did
(`parent-selections`, `parent-files`), and, when another merge landed first,
from the tree the run checked and the commit it merged into (`tested-*`),
loading the Go package graph once. A
job that narrows its work some other way (a step that runs only some checks,
a render of only the affected apps) derives `selections` from `files`,
`parent-selections` from `parent-files`, `tested-selections` from
`tested-files` and `tested-parent-selections` from `tested-parent-files` with
the same code. Such a workflow leaves `scope` unset and passes `base`,
`tested` and its four selections as the inputs of those names: they are one
measurement, and verify fails the step when one of them is set beside
`scope`, because its own selection compared with the scope's wider one would
reuse a job that checked less. `required` alone may be set beside `scope`,
and then takes the place of the scope's `jobs`. Without
`selections`, verify ignores `base` and requires the merge's parent to have a
green run. With `base` empty, as when the scope had no commit to measure from
(no green run on the branch, or a full run was requested), each selection is
`"all"` and needs an `"all"` from the parent, and verify looks for no green
run: `required` then leaves no job out for a base to vouch for.
A workflow that derives `required` names every job whenever the scope's
`full` is `true`. A failure with no
input change (a flaky test, a new vulnerability advisory) is in no scope; the
nightly full run catches it.

**Dispatched validation runs every job in full.** The scope action selects
every job on `workflow_dispatch`; a workflow whose `workflow_dispatch`
declares inputs is never reused from a dispatch, because an input can narrow
a dispatched run's jobs (an `if:` on it, a reduced matrix) in ways nothing
outside the run shows. A caller with its own selector must select every job
on a dispatch as well.

**Job names.** verify maps the run's jobs to job IDs by the names GitHub
shows, read from the workflow file in the push's checkout (the same tree):
a job's `name`, or its ID when unset, with matrix values appended,
`name (a, b)`, and the jobs a reusable-workflow call runs, `name / job`. A
`name` holding an expression matches by its literal prefix. A shown name two
job IDs could both have is evidence for neither, so give each job a distinct
literal prefix. A job key may be quoted, and an anchor or a tag on the key's
line leaves the job readable.

A job whose name is not read could show as any name, so a name the run shows
for another job of the workflow is evidence for neither of the two. Write the
jobs verify reuses as block mappings with a one-line `name`. A name is not
read when:

- the `name` is empty or only an expression;
- the `name`, or the ID of a job without one, is written without quotes and
  YAML may read it as something other than text: a null (`~`, `null`), a
  boolean (`true`, `yes`, `on`, `off`), a number (`1.10`, `0x1F`) or a date.
  Quoted (`name: "1.10"`, `"yes":`), it is the text it quotes;
- the `name` runs past its line, sits on the line below its key, sits behind
  an anchor or a tag, or is written twice in the job;
- the job is written on its key's line (`build: {runs-on: x}`,
  `deploy: *build`), or an anchor or a tag stands alone on a line directly
  under it;
- the job has no `name` and holds a merge key (`<<:`), which may give it one;
- a key of the job holds an escape the reader does not decode (`"\x41"`).

The file must read whole, as one document whose `jobs` is a block mapping. A
value takes the lines indented under its key, and a closing bracket alone at
the key's indent. A file is not read whole when:

- `jobs` or a job's ID is written twice, a merge key (`<<:`) sits among the
  jobs' keys, or a key at the top level or among them holds an escape the
  reader does not decode;
- a line anywhere is one the reader cannot place: an explicit entry
  (`? key`, `: value`), a key that is an alias or a flow collection
  (`*a : x`, `[a, b]: x`), or text after an anchor or a tag that stands alone
  on its line;
- a scalar or a flow collection starts on a line below its key or dash after
  a comment in the first column, which one parser reads as taking the lines
  after it;
- a value starts with a `-`, `?` or `:` indicator or holds an entry
  (`needs: - build`, `env: A: 1`), which YAML refuses or reads as a
  collection;
- a quote or a bracket is still open over a line indented no deeper than its
  key, which YAML parsers read as the rest of the value or refuse;
- it holds what some parsers read as a line break and others as text: a
  carriage return that no line feed follows, or U+0085, U+2028 or U+2029;
- it is more than one plain document: a second `---` or `...`, a directive,
  or anything but a comment after the `---`.

It may then hold jobs the reader does not list, so no shown name is evidence
for any of its jobs and verify reuses nothing. `scope` reads `history-jobs`
names by the same rules, takes no run of such a file as green, and warns that
the file `is not read whole`. Neither refuses a job ID such a file does not
list as one it does not define. A `jobs` written as a flow mapping
(`jobs: {build: {…}}`) or as an alias lists no job, so none of its jobs is
reused.

Tree equality covers the workflow file and everything else in the repository.
Repository variables are compared through their digest; secrets, the runner
image and time-dependent inputs (a vulnerability database, a `1.27.x` toolchain
resolving to a newer patch) are not, which is what the age limit bounds and
the nightly full run catches. A squash or rebase merge, a direct push, a push
of several commits and an explicit rerun all run their scoped checks.

The record job needs every validation job and runs when none failed or was
cancelled:

```yaml
  accepted:
    needs: [scope, test, image, docs]
    # Explicit: with the default success(), a job the scope skipped would
    # skip this one too.
    if: ${{ (github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch') && !cancelled() && needs.scope.result == 'success' && !contains(needs.*.result, 'failure') && !contains(needs.*.result, 'cancelled') }}
    runs-on: <runner>
    permissions: {contents: read, id-token: write}
    env:
      CI_ARTIFACT_ENDPOINT: ${{ secrets.CI_ARTIFACT_ENDPOINT }}
    steps:
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - uses: ashtonian/go-ci-actions/acceptance@FULL_COMMIT_SHA
        with: {mode: record, results: "${{ toJSON(needs) }}", variables: "${{ toJSON(vars) }}"}
```

The verify step sits in the scope job (above), whose token needs `contents:
read` and `actions: read`. A workflow without a scope job runs verify in a
first job of its own, without `required`, and gates every other job on
`needs.<job>.outputs.reused != 'true'` with `!cancelled()` so they still run
when that job is skipped on pull requests.

**A validation workflow that runs only on pull requests.** Its runs hold the
receipts, but it has no trunk runs, so on its own no `base` is ever green and
verify never reuses anything. When another workflow runs on every push to
the default branch and calls it (`push.yml` calling `ci.yml`), the push
workflow's runs are the trunk history: the scope in `ci.yml` takes
`workflow: push.yml` and `jobs-workflow: ci.yml`, and verify takes
`workflow: ci.yml` and `history-workflow: push.yml`, so `base` is green when
a `push.yml` run, and the `ci.yml` it called, passed on it. When `push.yml`
also tags or publishes, a failure there (a registry outage, a replaced job
in a concurrency group) makes its run red although every check passed: both
steps then set `history-jobs: ci`, the ID of the job that calls `ci.yml`, so
only its jobs decide.

Inputs: `mode` (`record` or `verify`, required), `results` (record:
`toJSON(needs)`), `path` (`.`, the checkout's directory, as for scope),
`scope` (verify: the scope's `outputs-file` output, which supplies the next
seven; only `required` may be set beside it), `required` (verify: a JSON array or one job ID per line), `base` (verify: the
scope's `base` output), `selections`, `parent-selections`, `tested`,
`tested-selections` and `tested-parent-selections` (verify: the scope's
outputs of those names; `tested` needs the other two), `variables` (`toJSON(vars)`, default `{}`;
pass the same in both modes), `workflow` (the workflow file holding the
receipts, default the running workflow; a workflow called with
`workflow_call` sees its caller's file, so it names its own, for example
`ci.yml`), `history-workflow` (verify: the workflow file whose successful
push or schedule runs on the default branch show `base` green; default
`workflow`), `history-jobs` (verify: job IDs of the history workflow, one per
line, whose jobs decide whether its run is green, as for scope; an ID it
does not define fails the step), `name` (`acceptance`), `max-age-hours` (`168`, at most the
receipts' retention), `token` (`github.token`; verify needs `actions: read`
and `contents: read`) and `endpoint` (default `CI_ARTIFACT_ENDPOINT`). Both
modes need the commit checked out (a shallow clone is enough), `id-token:
write` for the artifact gateway and `CI_ARTIFACT_ENDPOINT` (a repository
secret). Outputs (verify): `reused`, `remaining` (JSON array of the required
jobs to run; the scope job's `jobs` output is `remaining || scope.jobs`,
since verify does not run on pull requests), `reason` and `green_base`
(`true`, `false`, or empty when unscoped, when the scope gave no base, or when
verify stopped before asking).

**Upgrading from v1.12.0.** Receipts are version 2: a v1.13.0 verify does not
reuse a pull request run recorded by an older record, so the first merge of
each open pull request after the upgrade runs its scoped checks. Drop
record's `selections` input, pass verify `parent-selections`, and give the
verify job `contents: read`. A caller that derives its own selections
computes `parent-selections` from the scope's `parent-files`.

GitHub API lookups share a 100-second deadline, with 10-second timeouts, a
4 MiB document limit and at most 1,000 jobs per run. The receipt, at most
128 KiB, is read from the artifact store under that client's own
[retries and timeout](docs/artifacts.md).
`history-jobs` changes the green-base lookup from successful runs to
completed ones and adds one jobs listing per run on `base` (`GET
actions/runs/<id>/jobs?filter=latest`, 100 a page), newest first until one
is green; a jobs listing that fails reuses nothing. When
reuse unexpectedly stops, read `reason` in the push run's acceptance step:

- `no push of <sha> to another branch, and no pull request or dispatched run of <head>, validated it`:
  the merge was neither staged and validated on a branch of its own nor a
  merge commit of a tested head. For a release, the CI workflow did not run
  on the push to `release-merge/**`.
- `the staged run checked <sha>, not the pushed commit <sha>`: a staged run's
  receipt names another commit than the one this push lands.
- `checked the merge of <head> into <sha>, not into this push's parent`: the
  base moved after the pull request's last run (another pull request merged
  first), so its run did not check this tree's base, and verify had no
  `tested` for it: the caller passes neither `scope` nor the scope's `tested` outputs, or
  the scope's log says why it rebuilt nothing (`Tested merge: <reason>`, or
  the notice `No tested merge`). With
  `, and the scope rebuilt the merge into <sha> for run <id>` the scope
  picked another run or base than the receipt names, as when GitHub made the
  run's merge before the trunk moved again and created the run later.
- `is not the merge of <head> into <sha> the scope rebuilt`: GitHub's merge
  has another tree than `git merge-tree` made, as for a merge with several
  merge bases.
- `which checked the merge into <sha>; the push runs <jobs>`: another merge
  landed first and touched what those jobs read (`tested-selections`), or
  the run checked less of them than the push needs.
- `created after its run started`: the receipt names a merge GitHub made
  after the run began, not the one the run checked out.
- `has another tree than this push`: on a dispatched receipt, the branch was
  behind the default branch, so the merge's tree differs.
- `older than max-age-hours`: the pull request sat longer than
  `max-age-hours`.
- `has no receipt, or one that has expired`: the run's acceptance job did not
  record (it did not run, or record refused a failed job), or the receipt is
  past its seven days.
- `the push runs <jobs>`: GitHub shows those jobs did not pass in the run
  (skipped, failed, absent) or the parent's scope selected less for them
  than the push needs; `job names the run cannot tell apart` adds that two
  jobs' shown names collide.
- `workflow_dispatch takes inputs`: a dispatched run is not reused in this
  workflow.
- `is not read whole`: the workflow file, or with `history-jobs` the history
  workflow's, is one the job-name reader does not read whole, for a reason
  listed under Job names above, so no job a run shows is known to be one of
  its jobs. verify says so before it asks GitHub anything. Write that part as
  plain block entries.
- `has no green run of <file>`: the scope's base did not pass that workflow
  (re-run its trunk run, or wait for the next push). If `<file>` runs only on
  pull requests, it never has one: set `history-workflow` to the workflow
  that runs it on every push. `that passed <ids>` adds that `history-jobs`
  judged the runs: one of those IDs' jobs failed, was cancelled or skipped,
  or the run had not completed.
- `the receipt does not match this push (<fields>)`: a receipt from another
  workflow, variables digest or attempt, or an older receipt version.
- `acceptance evidence unavailable`: names the API or gateway error.

## Unchanged scheduled runs

`ashtonian/go-ci-actions/already-passed@FULL_COMMIT_SHA` tells a scheduled
workflow whether named jobs already passed on this commit, so a nightly can
skip a soak or a long suite that has nothing new to check while its other jobs
still run (model tests with new seeds, say).

It lists up to `lookback` (10) earlier completed runs of the running workflow
file for the same `event` (default the current one) and `branch` (default the
current ref), newest first, excluding the running run, and decides each
named job on its own. The first run on another commit ends the search: the
jobs not yet decided have something new to check. A run that skipped a job is
passed over for it. Otherwise the newest run that ran a job decides it: it
passed only when every matching job succeeded, so a failure on this commit
runs it again the next time. A run that ran some of the named jobs vouches for
those only. `passed=true` when every named job passed so; `passed-jobs` lists
the ones that did, so one call can gate several jobs. A name covers the job of
that name, its matrix variants, `name (variant)`, and, for a job that calls a
reusable workflow, every job it calls, `name / job`. An API error gives
`passed=false` with a notice: missing evidence never skips work. After
`lookback` runs that all skipped a job, it runs again, which bounds how long
an unchanged commit goes without it.

```yaml
jobs:
  history:
    runs-on: <runner>
    permissions: {actions: read}
    outputs:
      passed: ${{ steps.soak.outputs.passed }}
    steps:
      - id: soak
        if: github.event_name == 'schedule'
        uses: ashtonian/go-ci-actions/already-passed@FULL_COMMIT_SHA
        with:
          jobs: soak
  soak:
    needs: history
    if: ${{ !cancelled() && needs.history.outputs.passed != 'true' }}
    ...
```

Inputs: `jobs` (required, one per line), `event`, `branch`, `lookback` (1-50)
and `token` (`github.token`; needs `actions: read`). Outputs: `passed`,
`passed-jobs` (JSON array of the named jobs that passed) and `reason` (each
job's decision), which the log repeats. A job that gates on one of several
names reads `contains(fromJSON(needs.history.outputs.passed-jobs), 'soak')`. It makes at most `lookback + 1` API calls,
each with a 10-second timeout. A call that fails in transit, times out or is
answered 429, 500, 502, 503 or 504 is made up to three times, 1 s and then
2 s apart, or after the server's `Retry-After` when that is longer and at
most 10 s; each retry logs a line. `scope` reads the run history through the
same client.

## Go's next release

`ashtonian/go-ci-actions/next-go@FULL_COMMIT_SHA` names the newest beta or
release candidate of Go's next release, so a scheduled workflow can run a
repository's Go jobs on it. Jobs on `stable` move to a release once it is
out; its candidates, published in the weeks before, show first what it
changes: what vet reports, what the compiler and the standard library do, and
what a tool pinned to an older Go can still read. The setup action installs a
candidate it is given but has no selector for one: its aliases are `stable`
and `oldstable`, and a version range names the release by hand.

`version` is the newest pre-release of a Go 1.N later than the newest stable
release's, a release's betas before its candidates and each by number:
`go1.28rc1` while `go1.27.5` is the newest release. It is written as go.dev
names it, which `go-version` takes as given. It is empty from the day that
release is out until the next one's first pre-release, and the caller runs
nothing.

The list is go.dev's, `https://go.dev/dl/?mode=json&include=all`, or the one
at `releases-url` in the same format. It has to hold the pre-releases: go.dev's
default listing, without `include=all`, holds the stable releases alone and so
never names a candidate. Each request waits up to 30 seconds to connect and for
each read, and takes an answer of up to 32 MiB; a failed one is made again
after 10 seconds, three requests in all.

| Case | Result |
|---|---|
| A later release has a pre-release | `version` names the newest; the step summary repeats it |
| No later release has one | `version` is empty; the summary says there is none |
| The list cannot be read in three requests, is not a release list, or names no stable release | the step fails and writes no `version` |
| `releases-url` is not one HTTP(S) URL, or carries credentials or a fragment | the step fails and makes no request |

A release list is a JSON array whose entries each name a `version` and say
whether it is `stable`, as `true` or `false`. Failing rather than answering
empty keeps an outage from reading as no candidate: an empty `version` means a
list was read and names none.

```yaml
on:
  schedule:
    - cron: "17 11 * * *"
  workflow_dispatch:

jobs:
  candidate:
    runs-on: <runner>
    outputs:
      version: ${{ steps.next.outputs.version }}
    steps:
      - id: next
        uses: ashtonian/go-ci-actions/next-go@FULL_COMMIT_SHA
  ci:
    needs: candidate
    if: needs.candidate.outputs.version != ''
    uses: ./.github/workflows/ci.yml
    with:
      go-version: ${{ needs.candidate.outputs.version }}
```

The called workflow takes the version as an input, sets up Go from it where
it names one of its own (`go-version: ${{ inputs.go-version || 'stable' }}`)
and leaves out the jobs whose tools are pinned to a released Go. Where its
scope skips a scheduled run on a commit an earlier one passed, a later
candidate is checked once the trunk moves, and a dispatched run checks it at
once.

Input: `releases-url`. Output: `version`. Permissions: none; it needs no
checkout and sends no token. Python 3.9+.

## Runner labels

`ashtonian/go-ci-actions/runner-labels@FULL_COMMIT_SHA` fails a workflow that
names a self-hosted runner label no runner of the repository carries. GitHub
never assigns such a job: it waits until it is cancelled, and its run holds
its concurrency group the whole time, so one stale label can stop a branch's
CI for a day. Runner metrics cannot show it, because no runner ever takes the
job. A static allowlist in each repository drifts as runner sets come and go;
this asks the site's runner label service, which serves the labels of the
runner sets that exist now for one repository: its own and its
organization's.

It reads every workflow in `workflows` (`.github/workflows`), and fails when
that directory is missing or holds no `*.yml` or `*.yaml` file, so a wrong
path cannot pass as a check:

- `runs-on` as a label, a list of labels, or `labels:` beside a `group:` (a
  runner group alone names no label to check);
- in an expression, each string literal and matrix property the expression
  may evaluate to. The expression is parsed as GitHub parses it: `a || b`
  gives either, `a && b` gives `b`, `case(c, x, d, y, z)` gives `x`, `y` or
  `z`, and a comparison, a negation or any other function gives a value of
  its own, so its operands and arguments name nothing.
  `matrix.arm && 'arc-arm64' || vars.RUNNER || 'arc-amd64'` names `arc-arm64`
  and `arc-amd64`; `matrix.os == 'linux' && 'arc-x' || matrix.runner` names
  `arc-x` and the matrix's runners. `fromJSON` gives what its argument does,
  read as the JSON it holds (`fromJSON('["arc-a","macos-latest"]')`,
  `fromJSON(vars.RUNNER || '"arc-a"')`, `fromJSON(matrix.runner)`). Outside
  `fromJSON` a string is one label, as GitHub takes it:
  `vars.RUNNER || '["arc-a"]'` names the label `["arc-a"]`;
- through `matrix.KEY` or `matrix['KEY']`, the matrix's values for `KEY` and
  its `include` entries', each a label, a list or a `labels:` mapping;
  through `matrix.KEY.PROPERTY` that property of each, and through
  `matrix.KEY[0]` that item of each list. A property matches its key
  whatever the case, as GitHub's expressions do. A matrix, an axis or an
  `include` made by an expression is read by the JSON list or object
  `fromJSON` is given in its text
  (`runner: ${{ fromJSON('["arc-a","arc-b"]') }}`);
- the inputs named `runner` or `*-runner` of a reusable workflow call, and the
  defaults of such inputs in `workflow_call`. An input is a string, so a list
  of labels is passed as JSON (`runner: '["self-hosted","arc-a"]'`) and read
  as that, also where the string is a literal of an expression or a matrix
  value; `runs-on` itself is not.

Each is read in whichever YAML style it is written: block or flow, on its
key's line, below it or over several lines, quoted, or as a block scalar
(`>-`). A value behind an anchor (`runs-on: &pool arc-x`) is read without it,
and an alias (`runs-on: *pool`) as what the nearest anchor of that name above
it holds.

A label passes when the list holds it, when it is a GitHub-hosted image
(`ubuntu-*`, `windows-*`, `macos-*`), or when it matches an `allow` pattern.
Anything else is an error annotated at its line. These name no label in the
workflow's text, and nothing is checked for them:

- an empty string (`default: ''`);
- a context other than the matrix (`${{ inputs.runner }}`,
  `${{ vars.RUNNER }}`). An input is checked where a workflow in `workflows`
  passes it or declares its default; a variable is in no workflow file;
- a label built around an expression (`arc-${{ matrix.size }}`) or by a
  function (`format('arc-{0}', matrix.size)`);
- what an index or a property takes from a `fromJSON` result
  (`fromJSON(vars.RUNNERS)[0]`), and a matrix property whose key is itself an
  expression (`matrix[inputs.key]`) or every property (`matrix.*`);
- a matrix made when the workflow runs: a `strategy` or an `include` entry
  that is an expression, and a matrix, an axis or an `include` whose
  expression gives `fromJSON` no literal
  (`matrix: ${{ fromJSON(needs.plan.outputs.matrix) }}`).

An expression is read by its syntax alone, and nothing is evaluated:
`'arc-a' || 'arc-b'` names both labels, a value that `exclude` removes still
counts, and a context or function GitHub does not know (`matrx.runner`)
names nothing.

A place the check does not read gets a warning annotated at its line, naming
the job or input, or `jobs` or the workflow where none of it is read, and the
labels named there are not checked; the step still fails on any label it does
read. Not read are:

- a value behind a tag (`!!str arc-x`);
- a mapping that holds a merge key (`<<: *defaults`), a key written twice, or
  an anchor or a tag alone on a line;
- an alias with no anchor of its name above it, or whose nearest one may be in
  text that is itself not read;
- an anchor or alias name with a character other than a letter, a digit, `-`
  or `_`, where YAML versions end the name differently;
- a flow collection holding an expression without quotes
  (`[self-hosted, ${{ matrix.arch }}]`): quote it;
- a plain or quoted scalar with a blank line inside it, a plain scalar with
  text after a comment, a block scalar that keeps its last line break (`|`,
  `>`, `|+`) and ends the file without one, which parsers read differently,
  and a double-quoted escape that JSON lacks (`"\x41"`);
- a value with an expression GitHub reads as none, alone or inside a label:
  one that is no expression (`matrix.os = 'linux'`), is empty (`${{ }}`) or
  does not end. GitHub refuses the workflow for it;
- a matrix property an expression reads that two keys spell, differing by
  case alone; what `fromJSON` is given, a literal or a matrix value, when it
  is no JSON; and a `runner` input that starts as JSON (`[`, `{`, `"`) and is
  none;
- the jobs of a file that is not read whole, by the rules under Job names in
  [Push acceptance](#push-acceptance), and all of the file unless the doubt
  is among the jobs' keys alone. A file or a `jobs` written as a flow mapping
  is read here.

The list comes from `labels-file` when given, else from the runner label
service: `endpoint`, else the runner's `CI_RUNNER_LABELS_URL`, else
`runnerLabelsURL` in the runner bundle (`$RUNNER_TOOL_CACHE/go-ci-cache/v1/config.json`,
which a job container sees as well). It sends
`GET <endpoint>/v1/labels?repository=<owner>/<name>` and expects `200` with
`{"labels": [...]}`, with a 3-second connect and a 10-second read timeout and
a 1 MiB answer limit, and follows no redirect. Each URL must be HTTP(S)
without credentials or a fragment, as for the other runner services.

Failure modes, and what each does:

| Case | Result |
|---|---|
| A workflow names a label the list lacks | an error annotation at its line; the step fails |
| A workflow holds YAML or an expression the check does not read where a label may be named | `::warning file=…,line=…::<place> holds YAML or an expression this does not read, so the runner labels named there are not checked`; the step's result is that of the labels it read |
| The service refuses, times out, redirects, answers non-`200`, oversized or malformed | `::warning::runner label check skipped: <why>`, `checked=false`, the step passes |
| No source: no input, variable or bundle entry (a GitHub-hosted runner, a host outside the cluster) | the same warning, naming what is missing |
| The runner's own URL is malformed | the same warning: it is the runner's to fix, not the change's |
| The `endpoint` input is malformed | the step fails |

Skipping rather than failing keeps the service from becoming a hard
dependency of every repository's CI; the site's alerting on queued jobs is
the backstop, and the warning says the check did not run.

```yaml
jobs:
  lint:
    runs-on: <runner>
    steps:
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - uses: ashtonian/go-ci-actions/runner-labels@FULL_COMMIT_SHA
```

Inputs: `endpoint`, `labels-file` (a list, `{"labels": [...]}`, or
`{scope: [...]}` keyed by owner and `owner/name`, as the site's
`runner-labels.py labels` prints for a dev host), `repository`
(`github.repository`), `workflows` and `allow` (fnmatch patterns, one per
line). Output: `checked`. Permissions: none beyond the checkout's `contents:
read`; it sends no token, and the service needs none. Python 3.9+.

## Ownership and validation

This repository owns toolchain/cache policy. Consumers own build/test commands.
Infrastructure owns runner admission, storage, limits and credentials.

Run npm test with Node 24+ and actionlint. CI validates the packaged action on
the in-cluster `arc-go-ci-actions` runners. Hosted macOS is opt-in through the
repository variable `MACOS_CI=on`; it is excluded by default. The contracts cover
successful cross-job save/restore, matrix isolation, failed-job
save suppression, restore-only and disabled modes, and the remote backend's
plugin environment (GOLANGCI_LINT_CACHEPROG included) and modules-only archive, a ready module proxy's GOPROXY and
build-only archive, and the fallback when the proxy does not answer. A real
job-container check uses a pinned Playwright runtime image to verify remote
object reuse from fresh local directories, and that a module proxy the runner
bundle declares is the one in use. The remote contract also checks that the
module archive key hashes only the manifests under go-version-file's
directory, and the disabled contract that off mode has no key. Policy tests
cover reruns, invalid inputs, safe pruning, long-running jobs, backend
selection, manifest scoping and patterns, skipping the digest and the post-step
walk when nothing is archived, and the npm registry cache's selection,
precedence and health paths. The test-input-mtimes tests stamp real Git
checkouts: two checkouts of a commit get identical times, a same-size edit
changes only the edited file's time, a file changed after checkout is stamped
from its new content and Git still reports it, the refreshed index reads
clean, and untracked files, submodules, symbolic link targets, off mode,
workspaces without Git and work trees outside the workspace are left alone.
The test-results contract runs `go test` on a fixture that reads `testdata`:
the result recorded in one checkout replays as `(cached)` in a fresh checkout
of the same content, misses with checkout times, and re-executes and fails
after a same-size fixture edit. The root package has no npm dependencies;
`release-please/` installs release-please from its own lockfile.
`test/acceptance_test.py`
(`python3 -m unittest discover -s test -p acceptance_test.py`) checks that a
receipt is recorded only for a same-repository pull request merge commit with
no failed or cancelled job and names nothing but that commit, and that verify
reuses a job only when GitHub's copy of that commit is this merge as the run
checked it, GitHub's jobs API shows the job passed (display names, matrices
and called workflows mapped; colliding names refused) and the parent's
selection covers the push's, against a real Git merge fixture and a stub
API; forged receipt fields change nothing. When the trunk moved, it reuses
only jobs whose needed packages `tested-selections` leaves out and whose
`tested-parent-selections` cover the push's, and only for a receipt naming
the merge the scope rebuilt for that run; a scenario runs the real scope
action over a Go module whose trunk moved during the run. `test/scope.test.cjs` rebuilds such a merge over a real
repository whose main moved after the run started. A scenario runs the real scope
action for the pull request and the push and checks that the push's
`parent-selections` equal the pull request's `selections`, then passes the
push's `outputs-file` to verify as `scope`. `test/fixtures/job-names.json`
states the job-name rules once (workflow texts with the names each job shows
as, and job lists with the IDs that passed); this suite and
`test/scope.test.cjs` both load it, so a case added for one reader binds the
other. The smoke job runs
it.
`test/runner_labels_test.py` covers every place a workflow names a runner, the
scoped and per-scope label files, and that a missing, failing or malformed
service passes with a warning while a definitive list fails; the smoke job
runs it too. `test/next_go_test.py` covers which pre-release is the candidate, when there
is none, a list that is no release list, each kind of failed request made again,
the answer limit, which `releases-url` is taken and the script's exit; the smoke
job runs it and the packaged action over a stub list.
`test/private_references_test.py` covers case-insensitive
extended patterns over tracked text, a path reported by its position and
never its name, binary and untracked files skipped, and every way to run
without patterns failing closed; the smoke job runs it and the packaged action
over this repository. The release-please job installs `release-please/` from
its lockfile and runs its tests (`npm test` there), then the packaged action's
`check-config` over a recorded Go workspace. The history tests cover already-passed's decision over earlier runs and the
packaged action against a stub API. The buildx-cache tests cover the tag per
ref and platform, the GitHub-cache fallback, input validation, and the
packaged action refusing a multi-platform cache on a two-node builder; the
history tests also cover the API client's retries against a local server
that drops the connection, answers 429, 500, 502, 503 and 504 with and
without `Retry-After`, redirects, and refuses with 403 and 404. The scope tests cover globs, Go package
patterns, configuration errors, each event's base, job selection, and the
packaged action over real shallow clones (a pull request merge whose base it
fetches, a push against a stubbed green run, every fallback to a full run,
Go jobs narrowed to affected packages, and history runs judged by
`history-jobs`: a run failed outside the named jobs, a named job failed,
cancelled or skipped, a rerun that passed, and an undefined ID). The affected-package tests run real
`go list` over a three-module workspace: reverse dependencies across modules
and through external tests, testdata, files embedded by one package or two
from any directory, removed files matched against embed patterns (the
pattern table is also put to Go's own `path.Match`), a binary's
removed sources and embeds and its profile, build tags, packages
that fail to load, and every case that affects every package. They need Go on
PATH, so the smoke job runs them after setup; outside Actions they skip without
Go.

The Action contract dogfoods both: its scope job selects smoke (code and
tests), verify (the cache contract jobs it aggregates), npm-registry and
release-please from the changed paths, a change to ci.yml runs everything, and documentation-only
changes run nothing. Pull requests record a receipt; the merge push reuses it.
workflow_dispatch runs everything.

Release signed commits with immutable version tags, and note each release in
[CHANGELOG.md](CHANGELOG.md). Upgrade consumers through
reviewed SHA changes and roll back to the previous SHA. Measure cold, warm,
source-change, dependency-change and matrix behavior before cache policy
changes; do not infer a speedup from unrelated repositories.

The fresh job-isolated cache approach is described in
[CloudX's article](https://www.cloudx.ai/posts/setup-go).

## Private references

`ashtonian/go-ci-actions/private-references@FULL_COMMIT_SHA` fails when a
tracked file of a public repository names private code, in its text or its
path. The patterns name what they guard, so they live in an Actions secret,
never in the repository, and the check never prints them or the text they
matched: a matching line is reported as `path:line`, and a matching path by
its position in `git ls-files` (`tracked path #N`, or `tracked path #N:line`
for a line in it).

```yaml
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - uses: ashtonian/go-ci-actions/private-references@FULL_COMMIT_SHA
        with:
          patterns: ${{ secrets.PRIVATE_REFERENCE_PATTERNS }}
```

Inputs: `patterns` (required), one POSIX extended regular expression per line
(`git grep -E`), matched case-insensitively, with blank lines and lines
starting with `#` ignored; `path` (`.`), the checkout whose repository's
tracked files are checked. Binary files (`git grep -I`) and untracked files
are not read. Permissions: the checkout's `contents: read`. Python 3.9+ and
git.

| Exit | Meaning | What to do |
|---|---|---|
| 0 | No tracked line or path matches | Nothing |
| 1 | Each match is listed as `path:line` or `tracked path #N` | Describe the code generically ("a downstream consumer"). Find `tracked path #N` with `git ls-files -z \| tr '\0' '\n' \| sed -n Np` |
| 2 | No patterns (the secret is unset or empty, or holds only comments), a pattern git rejects, or the directory is not in a repository | Set the secret; git's own message is withheld because it can quote a pattern, so test a new pattern locally |

A pull request from a fork gets no secrets, so the step fails there; run it
only where the secret is available. Locally, pass a file of the same patterns
from the repository's directory:
`python3 <go-ci-actions checkout>/lib/private_references.py patterns-file`.
Replace the secret to change the patterns
(`gh secret set PRIVATE_REFERENCE_PATTERNS -R owner/name < patterns-file`).

## Release Please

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
`refusals`. [docs/release-please.md](docs/release-please.md) describes the
commands, the release and release PR workflows a repository runs them from,
the configuration they need, the local release PR check and merge, and the
operations entries for each failure.

The local merge, `release-merge.mjs`, stages the release PR's signed merge on
`release-merge/<N>`, waits there for CI to pass on that very commit (the CI
workflow's run and every status check the default branch requires), then moves
the default branch to it in one leased atomic push that deletes the staging
branch. A default branch that requires status checks takes that push with no
bypass actor, since the commit carries them. The consumer's CI workflow runs on
`push: branches: ['release-merge/**']`, and its acceptance job records there so
the release's push reuses the run ([Push acceptance](#push-acceptance)).

## Workflow artifacts

The shared [SeaweedFS artifact actions](docs/artifacts.md) provide upload, download
and receipt-consumer tooling with native GitHub OIDC and per-run write scope.
