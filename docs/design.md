# Shared action design

The first release consolidates duplicate cache policy into one commit-pinned
action. Generic source is public so public and private consumers need no extra
cross-repository credential. Site values and runner policies stay private.

Official actions own compiler installation and cache transport. Our code owns
compiler resolution, cache identities, input validation and working-set pruning.
It does not implement a cache service or choose consumer test commands.

With the GitHub backend, module/build paths remain in one archive for existing
warm-cache compatibility. Compatible cross-workload seeding can be disabled
per consumer.

The remote backend exists because of measured eviction, as this document
requires for a new backend. On 2026-10-21 the three largest consumers each
held about 10 GiB, GitHub's per-repository limit. In one, BuildKit layer
blobs (7.8 GiB) had evicted every Go entry. The other two kept one to two
days of 390-550 MiB archives, which every job downloaded whole and every
successful job saved again. A runner that provides a GOCACHEPROG plugin
serves build objects per action instead: a job fetches only what it
compiles, and nothing per job is archived. The runner, not this action, owns
the plugin, its endpoint and the write authorization; the action only
detects them and exports the plugin variables. Modules stay in the GitHub
cache, saved once per workload and manifest set.

The module proxy mode exists because the remote backend's module archives
became the eviction. On 2026-11-09 a consumer's cache held 13.6 GB against the
10 GB limit, 11.3 GB of it in eleven per-workload module archives of about
1 GB, each restored whole by every Go job in 17-35 seconds. Archive sharing
cannot be fixed in keys alone (#6): a partial first writer seeds every later
job, and container and host archives extract to different roots. Modules are
immutable and content-addressed, which is what a module proxy serves: a job
fetches only the modules it uses, from the runner's network, and nothing is
archived. The runner owns the proxy, its upstream and its trust; the action
only detects it, checks that it answers, and puts it in front of the job's own
GOPROXY so that any failure falls through.

The npm registry action applies the same contract to pnpm and npm. Lockfiles
pin package integrity, not the registry, so a pull-through registry changes
only where tarballs come from. The runner owns the registry and publishes its
URL; the action checks `/-/ping`, and exports the registry variables only when
the cache answers and the job sets no registry of its own. A cache outage
leaves installs on the registry the job configures.

Container jobs discover a versioned runner-owned bundle through their tool-cache
mount. It contains the executable and endpoints, which otherwise remain outside
the container's filesystem/environment. Discovery does not install software,
copy credentials or change cache authorization. A missing helper retains the
existing archive fallback; invalid published configuration fails explicitly.

Setup does no work for an archive that does not exist. With the remote
backend and a ready module proxy nothing is archived. Measured on 2026-11-22,
hashing every manifest in the workspace took 6.8-7.3 s in a consumer's jobs,
which check out two sibling repositories beside it, and walking the plugin
directory and module cache after the job covered 9.8 GB on its build job, for
a key and sizes nothing uses. So the identity step computes the digest only
when an archive needs a key, over the module go-version-file names rather than
the whole workspace, and the post step walks only archived directories.

Test results are reused across checkouts by making file modification times a
function of content. go test keys the files a test reads by path, size, mode
and mtime, and a checkout stamps everything with the time it was written, so
with the remote backend every compiled object hit across runners while every
package reading `testdata` re-executed, and consumers passed `-count=1`
everywhere. Hashing content into the key would need a change to the go
command; deriving the mtime from the bytes gives the same key from outside it.
The derivation reads the bytes on disk rather than the index's blob IDs, so a
file a step changed, or one a Git filter (LFS, eol, ident) renders differently
from its blob, still gets the time of what Go reads. That read costs about a
third of the stamping time on the largest checkout; the rest is Git's index
refresh, which rehashes every re-timed file and cannot be skipped without
writing Git's index format here. It is on by default because consumers own
which lanes keep `-count=1`, and the cost of a stale cached result is bounded
by the files Go can see; the make hazard is the reason it has an opt-out.

BuildKit layer caches move to a registry because the GitHub cache is the
eviction this document already records: on 2026-10-21 BuildKit blobs (7.8 GiB)
filled one repository's 10 GiB and evicted every Go entry. A registry cache
lives in the project the job already pushes to, under that project's robot,
so no new credential exists. What GitHub's cache gave for free, scoping by
branch, is carried in the tag: only the default branch writes the tag every
other ref reads. The action computes references and checks the builder; it
does not log in, push, or choose a registry. A multi-platform build on a
multi-node builder is refused rather than cached, because each node exports to
the same reference and all but the last node's platform would be lost
silently.

The lifecycle hook is declared after actions/cache, so reverse post ordering
prunes before upload. Its cutoff is relative to setup start, preserving objects
used early in long jobs. Failed/cancelled jobs do not publish state; read-only
mode does not prune or publish; off touches neither cache. Inputs are data to
Node, never interpolated shell commands.

Restore and save registration use separate official steps. The restore action
exposes the actual matched key for both cache modes. The combined cache action
registers a successful post-save with lookup-only and no fallback keys, avoiding
a second download. The read-write warm-cache contract also verifies the published
key output and the existence of its new saved entry.

Change scope lives here rather than in each consumer because every repository
needs the same three decisions and they are easy to get subtly wrong: what a
change is measured from, which files a job depends on, and what to do when
that cannot be known. A push is measured from the last green run of its
workflow, not from `before`: a cancelled or failed predecessor would otherwise
drop its changes from every later run. A push reuses a pull request's run
only for the jobs GitHub's jobs API shows that run passed, and only where the
run's selection covers the push's, because the two runs measure from
different bases. Where the scope measured from a base, that base must have a
green run: the jobs left out of `required` are trusted because that base
passed them. A scope with no base selects every job and leaves none out. The receipt
names the run and the commit it checked and nothing about its jobs. For
Go, a file maps to a package and the affected set follows the test-inclusive
reverse dependency graph from `go list -e -test`, which sees cross-module
imports in a workspace and test-only imports. Every unresolved case (a
manifest, a file no package owns, an unloadable graph) widens to every
package, and the nightly or dispatched full run is the backstop for inputs no
static graph sees, such as a test reading a file from another package's
directory at run time.

Rollout: local policy/lifecycle tests, packaged Linux/macOS smoke and native
cache lifecycle probes, small consumer canaries, then remaining repositories.
Consumers pin only an exact action commit that passed. Existing commands,
security gates and unrelated failures remain visible.
