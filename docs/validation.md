# Ownership and validation

## Who owns what

This repository owns toolchain and cache policy. Consumers own build and test
commands. Infrastructure owns runner admission, storage, limits and
credentials.

## What CI validates

CI validates the packaged action on the in-cluster `arc-go-ci-actions`
runners. Hosted macOS is opt-in through the repository variable
`MACOS_CI=on`; it is excluded by default.

- **The cache contract** covers successful cross-job save and restore, matrix
  isolation, failed-job save suppression, restore-only and disabled modes,
  the remote backend's plugin environment (GOLANGCI_LINT_CACHEPROG included)
  and modules-only archive, a ready module proxy's GOPROXY and build-only
  archive, and the fallback when the proxy does not answer. The remote
  contract also checks that the module archive key hashes only the manifests
  under go-version-file's directory, and the disabled contract that off mode
  has no key.
- **A real job-container check** uses a pinned Playwright runtime image to
  verify remote object reuse from fresh local directories, and that a module
  proxy the runner bundle declares is the one in use.
- **The test-results contract** runs `go test` on a fixture that reads
  `testdata`: the result recorded in one checkout replays as `(cached)` in a
  fresh checkout of the same content, misses with checkout times, and
  re-executes and fails after a same-size fixture edit.
- **The release-please job** installs `release-please/` from its lockfile and
  runs its tests (`npm test` there), then the packaged action's `check-config`
  over a recorded Go workspace.
- **The expressions job** installs `expressions/` from its lockfile and runs
  its tests, then the Python client's against the installed evaluator.
- **The docs job** runs `test/docs.test.cjs` for a change to a page or a
  release-please module, neither of which selects smoke. Smoke runs the same
  test with the rest of `npm test`.

The Action contract dogfoods scope and acceptance: its scope job selects smoke
(code and tests), verify (the cache contract jobs it aggregates),
npm-registry, release-please, expressions, test-results and docs from the
changed paths, and a change to `ci.yml` runs everything. Pull requests record
a receipt; the merge push reuses it. `workflow_dispatch` runs everything.

## What each suite covers

The root package has no npm dependencies; `release-please/` and `expressions/`
each install from their own lockfile. The smoke job runs every suite below
unless its entry names another job.

- **Policy tests** cover reruns, invalid inputs, safe pruning, long-running
  jobs, backend selection, manifest scoping and patterns, skipping the digest
  and the post-step walk when nothing is archived, and the npm registry
  cache's selection, precedence and health paths.
- **The test-input-mtimes tests** stamp real Git checkouts: two checkouts of a
  commit get identical times, a same-size edit changes only the edited file's
  time, a file changed after checkout is stamped from its new content and Git
  still reports it, the refreshed index reads clean, and untracked files,
  submodules, symbolic link targets, off mode, workspaces without Git and
  work trees outside the workspace are left alone.
- **`test/acceptance_test.py`**
  (`python3 -m unittest discover -s test -p acceptance_test.py`) checks that a
  receipt is recorded only for a same-repository pull request merge commit
  with no failed or cancelled job and names nothing but that commit, and that
  verify reuses a job only when GitHub's copy of that commit is this merge as
  the run checked it, GitHub's jobs API shows the job passed (display names,
  matrices and called workflows mapped; colliding names refused) and the
  parent's selection covers the push's, against a real Git merge fixture and
  a stub API; forged receipt fields change nothing. When the trunk moved, it
  reuses only jobs whose needed packages `tested-selections` leaves out and
  whose `tested-parent-selections` cover the push's, and only for a receipt
  naming the merge the scope rebuilt for that run; a scenario runs the real
  scope action over a Go module whose trunk moved during the run. Another
  runs the real scope action for the pull request and the push and checks
  that the push's `parent-selections` equal the pull request's `selections`,
  then passes the push's `outputs-file` to verify as `scope`.
- **`test/fixtures/job-names.json`** states the job-name rules once (workflow
  texts with the names each job shows as, and job lists with the IDs that
  passed); the acceptance suite and `test/scope.test.cjs` both load it, so a
  case added for one reader binds the other.
- **The scope tests** cover globs, Go package patterns, configuration errors,
  each event's base, job selection, and the packaged action over real shallow
  clones (a pull request merge whose base it fetches, a push against a
  stubbed green run, every fallback to a full run, Go jobs narrowed to
  affected packages, and history runs judged by `history-jobs`: a run failed
  outside the named jobs, a named job failed, cancelled or skipped, a rerun
  that passed, and an undefined ID). `test/scope.test.cjs` also rebuilds the
  merge a run checked over a real repository whose main moved after the run
  started.
- **The affected-package tests** run real `go list` over a three-module
  workspace: reverse dependencies across modules and through external tests,
  testdata, files embedded by one package or two from any directory, removed
  files matched against embed patterns (the pattern table is also put to Go's
  own `path.Match`), a binary's removed sources and embeds and its profile,
  build tags, packages that fail to load, and every case that affects every
  package. They need Go on PATH, so the smoke job runs them after setup;
  outside Actions they skip without Go.
- **`test/runner_labels_test.py`** covers every place a workflow names a
  runner, the scoped and per-scope label files, and that a missing, failing
  or malformed service passes with a warning while a definitive list fails.
  `test/workflow_values_test.py` and `test/expression_syntax_test.py` cover
  the value reader and the expression parser it reads labels through.
- **`test/next_go_test.py`** covers which pre-release is the candidate, when
  there is none, a list that is no release list, each kind of failed request
  made again, the answer limit, which `releases-url` is taken and the
  script's exit; the smoke job also runs the packaged action over a stub
  list.
- **`test/private_references_test.py`** covers case-insensitive extended
  patterns over tracked text, a path reported by its position and never its
  name, binary and untracked files skipped, and every way to run without
  patterns failing closed; the smoke job also runs the packaged action over
  this repository.
- **The history tests** cover already-passed's decision over earlier runs and
  the packaged action against a stub API, and the API client's retries
  against a local server that drops the connection, answers 429, 500, 502,
  503 and 504 with and without `Retry-After`, redirects, and refuses with 403
  and 404.
- **The buildx-cache tests** cover the tag per ref and platform, the
  GitHub-cache fallback, input validation, and the packaged action refusing a
  multi-platform cache on a two-node builder.
- **The private-modules tests** cover the `repositories` input, `GOPRIVATE`
  read as the go command reads it, the plan from each combination of
  credentials, the configuration exported after what the job holds, and the
  packaged step's outputs, exports and masks. One runs real `git` against a
  local server and checks which requests carry the token: the listed
  repositories', beside a credential a checkout persisted, and no other. The
  smoke job runs the packaged action over a token that reads nothing and
  checks git's configuration.
- **The installer tests** install from a local repository: a commit placed
  whole under its name with each lockfile's dependencies, not fetched twice,
  a failed fetch leaving nothing, two installs racing for one name, pruning by
  last use with a day's grace, settings from the environment, and git's
  variables that name a caller's repository left out of its git commands.
- **`test/pins_test.py`** covers each pin listed with how far behind it is, a
  checkout without a pin, one that is not read, and a repository without a
  release list.
- **`test/workflow_jobs_test.py`** covers jobs in file order, a job's text,
  `if` and `needs` in each YAML style, the jobs upstream of one, every `if` of
  a workflow or a composite action, and each thing not read raised as an
  error.
- **The expressions suites** both run in the expressions job. `expressions/test`
  holds the evaluator's answers to the values Actions gives, the status
  functions, what Actions refuses, and the service's protocol.
  `test/expressions_test.py` covers the Python client over it: values, a job
  that runs as Actions decides from its `if` and what it needs, and an
  evaluator that does not start or leaves early.
- **`test/dependabot.test.cjs`** fails when an action's directory or a
  lockfile's is missing from `.github/dependabot.yml`.
- **`test/docs.test.cjs`** fails on a link between pages that reaches no file
  or no heading, a page under `docs/` the index does not list, an action the
  README does not name beside a link to a page that names it, a page that
  code names and that does not exist, and a `docsUrl` call whose page has no
  such heading.
- **The artifact suites** run in the SeaweedFS artifact contract
  ([Build, run and test](artifacts.md#build-run-and-test)).

## Changing cache policy

Measure cold, warm, source-change, dependency-change and matrix behavior
before cache policy changes; do not infer a speedup from unrelated
repositories.

The fresh job-isolated cache approach is described in
[CloudX's article](https://www.cloudx.ai/posts/setup-go).
