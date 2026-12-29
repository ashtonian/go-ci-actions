# Contributing

How to change this repository: run its tests, add to it, and release it.
[docs/validation.md](docs/validation.md) says what each suite covers.

## Run the tests

You need Node.js 24 or later, Python 3, git, and Go on `PATH` for the
affected-package tests (they skip without it). The release-please tests also
need `ssh-keygen`. Nothing is installed for the root package.

```bash
npm test                                                          # node --test test/*.test.cjs
python3 -m unittest discover -s test -p acceptance_test.py        # one Python suite; CI runs each file as a step
(cd release-please && npm ci --ignore-scripts --no-audit --no-fund && npm test)
(cd expressions && npm ci --ignore-scripts --no-audit --no-fund && npm test)
python3 -m unittest discover -s test -p expressions_test.py       # needs the install in expressions/
go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12         # the workflows' syntax
```

The suites need no runner: scratch Git repositories and local stub servers
stand in for GitHub and the runner's services. The artifact suites are the
exception, and [docs/artifacts.md](docs/artifacts.md#build-run-and-test)
covers them.

## How CI selects jobs

`.github/workflows/ci.yml` uses this repository's own `scope` action: its
first job maps each contract job to the paths that select it, and a change to
`ci.yml` runs them all. Pull requests record an acceptance receipt, and the
merge's push reuses it. CI runs for the owner's pull requests only, on the
repository's self-hosted runners; hosted macOS is opt-in
([docs/validation.md](docs/validation.md#what-ci-validates)).

When you add a test file, give it a place in that workflow: a
`test/*.test.cjs` file runs with `npm test` in the smoke job, a Python suite
is a named step there, and a suite that installs dependencies is a job of its
own with an entry in the scope job's table and in the `accepted` job's
`needs`.

## Add or change an action

- **Directory.** An action is a top-level directory with an `action.yml`. One
  that no consumer calls starts with `_`; another action here calls it as
  `$/_name`, so it runs at the commit the caller pinned.
- **Code.** Code that actions share lives in `lib/`. JavaScript runs on the
  runner's Node.js (`using: node24`) and Python on the standard library,
  neither with a dependency to install; `release-please/` and `expressions/`
  are the two packages with a lockfile.
- **Dependabot.** List the directory in `.github/dependabot.yml`;
  `test/dependabot.test.cjs` fails until it is.
- **Documentation.** Give the action a page under `docs/`, a line in
  [README.md](README.md) and one in [docs/README.md](docs/README.md), in the
  same pull request as the code. `test/docs.test.cjs` fails on a link that
  reaches no file or heading, a page the index does not list, an action the
  README does not name beside a link to a page that names it, a page that
  code names and that is not there, and a `docsUrl` call whose page has no
  such heading. A message that sends a reader to a page names its path
  (`docs/acceptance.md`), so that test holds the page; the heading it quotes
  is held only where the link is built by `docsUrl`.

## Commits and pull requests

Subjects follow [Conventional Commits](https://www.conventionalcommits.org)
with the action as scope, such as `fix(scope): …` or `feat(next-go): …`. Keep
each unit of work its own commit, signed, and batch related units in one pull
request, since each push runs the contract on shared runners.

## Release

1. **Changelog.** The pull request's last commit, `docs(changelog): vX.Y.Z`,
   adds the release's section to [CHANGELOG.md](CHANGELOG.md). Each entry
   names the action, says what changed against the previous release, and ends
   with what **Consumers** change, or that they change nothing.
2. **Merge.** Merge the pull request with a merge commit once the contract
   passes.
3. **Tag.** Tag that merge commit on `main` with a signed annotated tag,
   `git tag -s vX.Y.Z -m "vX.Y.Z: <one-line summary>" <merge commit>`, and
   push the tag. A ruleset makes `v*` tags immutable: a tag can be neither
   moved nor deleted, so check the commit before pushing.

Consumers pin the tagged commit's SHA
([Pinning and upgrading](README.md#pinning-and-upgrading)).
