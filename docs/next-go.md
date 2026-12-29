# Go's next release

`ashtonian/go-ci-actions/next-go@FULL_COMMIT_SHA` names the newest beta or
release candidate of Go's next release, so a scheduled workflow can run a
repository's Go jobs on it. Jobs on `stable` move to a release once it is
out; its candidates, published in the weeks before, show first what it
changes: what vet reports, what the compiler and the standard library do, and
what a tool pinned to an older Go can still read. The setup action installs a
candidate it is given but has no selector for one: its aliases are `stable`
and `oldstable`, and a version range names the release by hand.

## Which release is the candidate

`version` is the newest pre-release of a Go 1.N later than the newest stable
release's, a release's betas before its candidates and each by number:
`go1.28rc1` while `go1.27.5` is the newest release. It is written as go.dev
names it, which `go-version` takes as given. It is empty from the day that
release is out until the next one's first pre-release, and the caller runs
nothing.

## The release list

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

## Using the version

The called workflow takes the version as an input, sets up Go from it where
it names one of its own (`go-version: ${{ inputs.go-version || 'stable' }}`)
and leaves out the jobs whose tools are pinned to a released Go. Where its
scope skips a scheduled run on a commit an earlier one passed, a later
candidate is checked once the trunk moves, and a dispatched run checks it at
once.

## Inputs and outputs

Input: `releases-url`. Output: `version`. Permissions: none; it needs no
checkout and sends no token. Python 3.9+.
