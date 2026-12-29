# npm registry cache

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
