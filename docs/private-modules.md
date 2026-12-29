# Private modules

`ashtonian/go-ci-actions/private-modules@FULL_COMMIT_SHA` gives the rest of a
job read access to private Go module repositories on GitHub, so `go mod
download`, `go build` and `go test` fetch them. It mints a GitHub App
installation token that reads the listed repositories' contents and nothing
else, and has git send it to those repositories alone. Nothing is written to
the runner's git configuration, and the token is revoked when the job ends.

```yaml
env:
  GOPRIVATE: github.com/example/*
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<sha>
        with: {persist-credentials: false}
      - uses: ashtonian/go-ci-actions/private-modules@FULL_COMMIT_SHA
        with:
          owner: example
          repositories: core, tools
          app-client-id: ${{ vars.MODULES_APP_CLIENT_ID }}
          app-private-key: ${{ secrets.MODULES_APP_PRIVATE_KEY }}
      - uses: ashtonian/go-ci-actions@FULL_COMMIT_SHA
      - run: go mod download
```

The App is installed on `owner` with read access to the repositories'
contents. Run the action before the first step that fetches a module; it
downloads nothing itself.

## GOPRIVATE must cover the repositories

The step fails, and exports nothing, when the job's `GOPRIVATE` does not match
`<server host>/<owner>/<repository>` for every repository listed, read as the
go command reads it (a comma-separated list of globs matched against a module
path's leading elements). Without it the go command asks the public module
proxy and checksum database for the module, which tells them its path. Set
`GOPRIVATE` in the workflow's top-level `env`, so every job has it.

## What the rest of the job gets

The step exports git configuration through the job's environment
(`GIT_CONFIG_COUNT` with its `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`),
after any entries the job already holds there:

- **The token, for each repository's URL.** `http.<server>/<owner>/<repository>.extraheader`
  carries it as `actions/checkout` authenticates. git matches the key to a
  request by host and whole path segments, so `core` is not sent to
  `core-other`, and no other repository of the owner gets it. An empty value
  goes first: it drops a header a checkout persisted for the server, since
  GitHub refuses a request that carries two.
- **`maintenance.auto=false` and `gc.auto=0`.** The go command fetches a module
  repository one version at a time into one directory, and the maintenance git
  starts detached after a fetch rewrites that directory's shallow file under
  the next fetch, which then fails (`shallow file has changed since we read
  it`).
- **`GIT_TERMINAL_PROMPT=0`**, so a repository the token does not read fails at
  once instead of waiting for a prompt.

The token and its encoded form are masked in the log. Every later step of the
job reads the configuration, in a job container too, and so does each process
a step starts.

A step whose own `env` sets `GIT_CONFIG_COUNT`, or a command that sets it for
one process, replaces these entries there: git reads as many entries as the
count it is given says and none after them, so that step or process has no
token. Download the modules before it (`go mod download`), or have it number
its entries from the job's `GIT_CONFIG_COUNT` in a script, after the exported
ones.

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `owner` | required | The account that owns the module repositories |
| `repositories` | required | The repositories' names, separated by commas, spaces or line breaks. The token reads these and no other |
| `app-client-id` | empty | The client ID of a GitHub App installed on the owner with read access to the repositories' contents |
| `app-private-key` | empty | The App's private key, from a secret |
| `token` | empty | A token that reads the repositories' contents, used when `app-private-key` is empty |

A name is letters, digits, `.`, `_` and `-`, is written once, and does not end
in `.git`. The action has no outputs.

**A run Dependabot starts** sees Dependabot's secrets and none of the
repository's, so `app-private-key` is empty there. Give `token` a token from a
Dependabot secret for those runs; with the App's key present the App is used
and `token` is ignored. A token given this way is not revoked when the job
ends, so keep it read-only and limited to these repositories.

## Dependencies and limits

- **`actions/create-github-app-token` v3.5.0**, pinned by commit, mints the
  installation token with `permission-contents: read` for the listed
  repositories and revokes it in its post step.
- **GitHub over HTTPS.** The server is `GITHUB_SERVER_URL`, which must be an
  `https` URL; modules fetched over SSH are not covered.
- **git 2.31 or later**, the first that reads configuration from the
  environment.
- **Runner 2.338.0 or later**, as for the root action.

## Failure modes

The action's own refusals fail the step with an error annotation titled
`private-modules`:

- **`GOPRIVATE (<value>) does not cover <modules>`**: set `GOPRIVATE` in the
  workflow's top-level `env` to a pattern that matches them, such as
  `github.com/<owner>/*`.
- **`give app-client-id and app-private-key, or token`**: the job has neither
  credential. On a Dependabot run, the Dependabot secret behind `token` is
  missing.
- **`app-private-key is set and app-client-id is empty`**: the variable or
  secret holding the client ID is not set for this repository.
- **`repository "<name>" is not a name`**, **`ends in .git`**, **`names <name>
  twice`**, **`names no repository`**: correct the `repositories` input. An
  `owner` that is no name is refused the same way.
- **`GITHUB_SERVER_URL is <url>, not an https URL`**: the server does not
  serve git over HTTPS, which the action requires.
- **`no token was minted or given`**, **`the token holds a line break`**: the
  token step gave nothing, or the `token` input holds more than the token.
- **`GIT_CONFIG_COUNT is "<value>", not a count`**: an earlier step exported
  git configuration through the environment and left the count malformed.

Two failures come from other steps, with their own messages:

- **The token step fails** (`actions/create-github-app-token`): the App is not
  installed on `owner`, or its installation does not include a listed
  repository. Its own message names which.
- **A later `go` command fails with `terminal prompts disabled`**: git had no
  token for the module's repository. Either it is not in `repositories`, or the
  step or command set `GIT_CONFIG_COUNT` itself and so replaced the exported
  entries ([What the rest of the job gets](#what-the-rest-of-the-job-gets)).
