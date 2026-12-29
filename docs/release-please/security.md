# Security

- **Tokens and secrets.** The action step gives each tool the token its command
  needs, as `GITHUB_TOKEN`: `token` to `release`, `release-pr`'s release-please
  run and `select-publication`, `check-token` to `release-pr`'s build check, and
  none to the others. Every process it starts, `npm ci` included, gets only
  the variables of the job's environment the action step names exactly ([The
  action step](README.md#the-action-step)), so the action's inputs, `GH_TOKEN`, the
  run's OIDC and Actions service credentials, credentials set under `GITHUB_`,
  `RUNNER_` or `GIT_` names (`GITHUB_PAT`, `RUNNER_TOKEN`,
  `GIT_CONFIG_PARAMETERS`) and any secret in the job's `env` never reach
  release-please's dependency tree or a tool, even in a job with
  `id-token: write`. `run.mjs` hands the
  token to release-please, to its own wait's reads of the pulls API and to its
  git fetch, and never logs it; `github-api.mjs` sends a token only to
  `GITHUB_API_URL` and never logs it; `git-auth.mjs` gives one to git for
  `GITHUB_SERVER_URL`'s origin alone.
- **Inputs never reach a shell.** The step runs each tool with an argument
  array. The pull request's description reaches `check-commits` through the
  event payload or an environment variable and a file under `RUNNER_TEMP`, never
  a script's text.
- **Install.** `npm ci --ignore-scripts` installs release-please and every
  package below it from `package-lock.json` alone, at the versions and integrity
  hashes it records, and runs no dependency's install scripts. The runner's npm
  registry cache serves the same bytes or fails the integrity check.
- **Workflow permissions.** The `release-please` job and the release PR
  workflow's job hold `contents: write` and `pull-requests: write`; the release
  PR workflow runs from the default branch's copy of its file alone
  (`workflow_run`), and only for a release workflow run of a push.
  `release-sums`, `unpublished` and `published` hold `contents: read` alone, and
  `published` reads tags and the registry without credentials; `sdk-release`
  holds `contents: read` and `actions: read`, and its selection step alone gets
  the job's token, which `runs.mjs` sends only to `GITHUB_API_URL`. The pull
  request check holds `contents: read` alone. Every checkout keeps no
  credentials (`persist-credentials: false`), and the history read runs `git`
  against that checkout only. The commands that install release-please refuse a
  checkout that keeps them ([The action step](README.md#the-action-step)), since its
  dependency tree could read a token there that its environment withholds; the
  fetches of `release-pr` get theirs in the environment of the git process that
  makes them, never in its arguments or the clone's configuration.
- **Release PR provenance.** The release PR checks rest on GitHub's signature
  verification of each commit, since GitHub reports the author and committer
  accounts by the emails git recorded, so a commit pushed onto the release PR's
  branch fails them whatever identities it records. One gap remains: GitHub
  commits and signs a web edit as `web-flow` too, so an edit through GitHub's
  web interface by the account `RELEASE_PLEASE_AUTHOR` names passes. With the
  job's `GITHUB_TOKEN`, that account is `github-actions[bot]`, which no one
  signs in as. A token of release-please's own moves the gap to that token's
  account. A GitHub App's account (`<app-slug>[bot]`) is no one's to sign in as
  either, and GitHub's commit signature verification docs describe its signing
  of API requests authenticated as a GitHub App or bot ("Signature verification
  for bots"); they say nothing of API commits made with a user's token. A user's
  personal access token leaves the gap open to that user. Whatever the token,
  the `release-pr` run that first builds the release PR with it checks that
  build, so a token whose commits GitHub does not commit as `web-flow` and
  verify fails that run.
- **The local merge.** `release-merge.mjs` pushes to `release-merge/<N>` and to
  main with the merger's own git credentials and signs the merge with the
  merger's own key, neither of
  which it reads or logs. It reads GitHub's API with `GITHUB_TOKEN`
  (`gh auth token`'s through make), and with that token alone opens a release PR
  in place of one GitHub closed unmerged and moves its labels, never logging it.
- **Publication.** The release workflow's `publish` job is the consumer's; it
  alone needs `id-token: write` for npm trusted publishing, and it publishes the
  release checked out at the tag whose commit the run's provenance attests.
