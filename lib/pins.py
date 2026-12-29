#!/usr/bin/env python3
"""Print each go-ci-actions pin in the given checkouts and how many releases behind it is.

    python3 lib/pins.py <checkout>...

A pin is a commit or a release tag on a tracked line that names this
repository: an action reference (`uses: owner/go-ci-actions/scope@<commit> #
v1.2.3`), an installer call, a variable holding the commit. Releases are the
`vX.Y.Z` tags of GO_CI_ACTIONS_REPOSITORY, by default this repository on
GitHub. The exit status is 0 when every checkout was read, whatever it pins.
"""

import os
import re
import subprocess
import sys

DEFAULT_REPOSITORY = "https://github.com/ashtonian/go-ci-actions"
GIT_TIMEOUT_SECONDS = 120
# A line that names this repository, as a path (go-ci-actions) or a variable (GO_CI_ACTIONS).
NAMED = "go[-_]ci[-_]actions"
COMMIT = re.compile(r"(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])")
TAGGED = re.compile(r"@(v\d+\.\d+\.\d+)(?![\w.-])")
# The release a pinned commit's comment claims: `@<commit> # v1.2.3`.
CLAIMED = re.compile(r"#\s*(v\d+\.\d+\.\d+)(?![\w.-])")
RELEASE = re.compile(r"refs/tags/(v(\d+)\.(\d+)\.(\d+))(\^\{\})?")
SHOWN = 3


class PinError(Exception):
    """A checkout or the release list could not be read; the message says which."""


def git(args, cwd=None, accept=(0,)):
    try:
        ran = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, errors="replace",
                             timeout=GIT_TIMEOUT_SECONDS, check=False)
    except (OSError, subprocess.TimeoutExpired) as err:
        raise PinError(f"git {args[0]} in {cwd or os.getcwd()}: {err}") from err
    if ran.returncode not in accept:
        raise PinError(f"git {args[0]} in {cwd or os.getcwd()} exited {ran.returncode}: {ran.stderr.strip()}")
    return ran.stdout


def releases(repository):
    """[(version, commit)] of the repository's vX.Y.Z tags, oldest first."""
    tagged = {}
    for line in git(["ls-remote", "--tags", repository]).split("\n"):
        sha, _, ref = line.partition("\t")
        match = RELEASE.fullmatch(ref)
        if match is None:
            continue
        version = match.group(1)
        order = tuple(int(part) for part in match.group(2, 3, 4))
        # An annotated tag is listed twice: the tag object, then `^{}` with the commit it names.
        if match.group(5) or version not in tagged:
            tagged[version] = (order, sha)
    if not tagged:
        raise PinError(f"{repository} has no vX.Y.Z tag")
    ordered = sorted(tagged.items(), key=lambda item: item[1][0])
    return [(version, sha) for version, (_, sha) in ordered]


def pins(checkout):
    """{pin: [(path, line, claimed release or None)]} over the checkout's tracked lines that name this repository."""
    if not os.path.isdir(checkout):
        raise PinError(f"{checkout} is not a directory")
    # Outside a repository git grep searches every file: only a checkout has tracked lines.
    inside = git(["rev-parse", "--is-inside-work-tree"], cwd=checkout, accept=(0, 128)).strip()
    if inside != "true":
        raise PinError(f"{checkout} is not a git checkout")
    # git grep exits 1 when no line matches.
    found = git(["grep", "-n", "-I", "-i", "-E", "--no-color", "-z", "-e", NAMED], cwd=checkout, accept=(0, 1))
    held = {}
    for entry in filter(None, found.split("\n")):
        path, _, rest = entry.partition("\0")
        number, _, text = rest.partition("\0")
        claimed = CLAIMED.search(text)
        for pin in COMMIT.findall(text) + TAGGED.findall(text):
            held.setdefault(pin, []).append((path, int(number), claimed.group(1) if claimed else None))
    return held


class Releases:
    """The repository's releases, oldest first, and the commit each is tagged at."""

    def __init__(self, listed):
        self.versions = [version for version, _ in listed]
        self._by_commit = {sha: version for version, sha in listed}

    def of(self, pin):
        """The release a pin is: itself when it is a tag, the one tagged at it when a commit, else None."""
        if pin in self.versions:
            return pin
        return self._by_commit.get(pin)

    def behind(self, release):
        return len(self.versions) - 1 - self.versions.index(release)


def describe(pin, places, known):
    """One line for a pin: its release, how far behind it is, and where it is written."""
    release = known.of(pin)
    if release is None:
        state = "no release is tagged at it"
    elif known.behind(release) == 0:
        state = "current"
    else:
        state = f"{known.behind(release)} behind"
    name = release if release == pin else f"{pin[:12]} {release or ''}".rstrip()
    where = ", ".join(f"{path}:{line}" for path, line, _ in places[:SHOWN])
    more = f" and {len(places) - SHOWN} more" if len(places) > SHOWN else ""
    count = f"{len(places)} reference{'s' if len(places) != 1 else ''}"
    # A commit pinned beside a comment that names another release than the one tagged there.
    miscalled = sorted({f"{path}:{line} calls it {claimed}" for path, line, claimed in places
                        if claimed is not None and len(pin) == 40 and claimed != release})
    note = "; " + ", ".join(miscalled) if miscalled else ""
    return f"  {name}: {state}, {count} ({where}{more}){note}"


def report(checkouts, repository):
    """The lines to print, and whether every checkout was read."""
    known = Releases(releases(repository))
    lines = [f"newest release: {known.versions[-1]}"]
    complete = True
    for checkout in checkouts:
        lines.append(checkout)
        try:
            held = pins(checkout)
        except PinError as err:
            lines.append(f"  not read: {err}")
            complete = False
            continue
        if not held:
            lines.append("  no pin")
            continue

        def oldest_first(pin):
            release = known.of(pin)
            if release is None:
                return (0, 0, pin)
            return (1, known.versions.index(release), pin)

        for pin in sorted(held, key=oldest_first):
            lines.append(describe(pin, held[pin], known))
    return lines, complete


def main(argv, env):
    if len(argv) < 2 or argv[1] in ("-h", "--help"):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    repository = env.get("GO_CI_ACTIONS_REPOSITORY") or DEFAULT_REPOSITORY
    try:
        lines, complete = report(argv[1:], repository)
    except PinError as err:
        print(f"pins: {err}", file=sys.stderr)
        return 1
    print("\n".join(lines))
    return 0 if complete else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv, os.environ))
