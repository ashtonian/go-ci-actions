# Private references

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
