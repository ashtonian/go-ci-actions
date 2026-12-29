# Unchanged scheduled runs

`ashtonian/go-ci-actions/already-passed@FULL_COMMIT_SHA` tells a scheduled
workflow whether named jobs already passed on this commit, so a nightly can
skip a soak or a long suite that has nothing new to check while its other jobs
still run (model tests with new seeds, say).

## How a job is decided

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

## Inputs and outputs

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
