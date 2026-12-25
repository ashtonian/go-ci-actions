#!/usr/bin/env python3
"""Name the newest pre-release of Go's next release.

go.dev lists every Go release, each marked stable or not. The candidate is the
newest one that is not stable and belongs to a later Go 1.N than the newest
stable release: go1.28rc1 while go1.27.5 is the newest release, and none from
the day go1.28 is out until go1.29's first. It is written as go.dev names it,
which the Go setup action installs as given.

Only a list that was read decides. When it cannot be read, or names no stable
release, the step fails, so an empty version means a list was read and names
no candidate.
"""

import http.client
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request

# Every release: the default listing holds the stable ones alone.
RELEASES = "https://go.dev/dl/?mode=json&include=all"
VERSION = re.compile(r"go(\d+)\.(\d+)(?:\.(\d+)|(beta|rc)(\d+))?")
# A release's betas come before its candidates.
PRE_RELEASES = {"beta": 0, "rc": 1}
ATTEMPTS = 3
# Of connecting and of each read; the job's own timeout bounds the whole.
TIMEOUT_SECONDS = 30
RETRY_SECONDS = 10
# go.dev's list, which names every file of every release, is under 3 MiB.
MAX_RESPONSE = 32 * 1024 * 1024


class Unreadable(Exception):
    """The release list could not be read."""


def candidate(releases):
    """The newest pre-release of a Go 1.N later than the newest stable
    release's, as the list names it, or "" when there is none. A name that is
    not a Go release's, which go.dev's oldest entries hold, is passed over."""
    if not isinstance(releases, list):
        raise ValueError("the release list is not a JSON array")
    stable = []
    pre_releases = []
    for release in releases:
        if not isinstance(release, dict) or not isinstance(release.get("version"), str):
            raise ValueError("the release list holds an entry without a version")
        if not isinstance(release.get("stable"), bool):
            raise ValueError(f"the release list does not say whether {release['version']!r} is stable")
        match = VERSION.fullmatch(release["version"])
        if match is None:
            continue
        line = (int(match[1]), int(match[2]))
        if release["stable"]:
            stable.append(line)
        elif match[4]:
            pre_releases.append((line, PRE_RELEASES[match[4]], int(match[5]), release["version"]))
    if not stable:
        raise ValueError("the release list names no stable Go release")
    newest = max(stable)
    later = [pre_release for pre_release in pre_releases if pre_release[0] > newest]
    if not later:
        return ""
    return max(later)[3]


def releases_url(value):
    """value as the HTTP(S) URL of a release list, or go.dev's when it is empty."""
    value = value.strip()
    if not value:
        return RELEASES
    refusal = ValueError("releases-url must be one HTTP(S) URL without credentials or a fragment")
    if re.search(r"[\s\x00-\x1f\x7f]", value):
        raise refusal
    try:
        url = urllib.parse.urlsplit(value)
        url.port  # Raises for a port that is not a number.
    except ValueError:
        raise refusal from None
    # A URL with credentials has a user name, if an empty one.
    if url.scheme not in ("http", "https") or not url.hostname or url.username is not None or url.fragment:
        raise refusal
    return value


def fetched(url):
    """What url answers one request with, decoded."""
    with urllib.request.urlopen(url, timeout=TIMEOUT_SECONDS) as response:
        body = response.read(MAX_RESPONSE + 1)
    if len(body) > MAX_RESPONSE:
        raise ValueError(f"the answer is over {MAX_RESPONSE} bytes")
    try:
        return json.loads(body)
    except RecursionError:
        raise ValueError("the answer nests too deeply to be a release list") from None


def listed(url, fetch=fetched, wait=time.sleep):
    """The release list at url. A request that fails is made again, ATTEMPTS
    in all; the last one's failure is raised as Unreadable, naming the URL."""
    for attempt in range(1, ATTEMPTS + 1):
        try:
            return fetch(url)
        except (OSError, ValueError, http.client.HTTPException) as error:
            if attempt == ATTEMPTS:
                raise Unreadable(f"reading {url}: {error}") from error
            print(f"reading {url}: {error}; trying again", file=sys.stderr)
            wait(RETRY_SECONDS)


def output(name, value):
    if target := os.environ.get("GITHUB_OUTPUT"):
        with open(target, "a", encoding="utf-8") as stream:
            stream.write(f"{name}={value}\n")


def summary(text):
    if target := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(target, "a", encoding="utf-8") as stream:
            stream.write(text + "\n")


def main(env=os.environ, fetch=fetched, wait=time.sleep):
    url = releases_url(env.get("INPUT_RELEASES_URL", ""))
    version = candidate(listed(url, fetch, wait))
    message = "Go's next release candidate: " + (version or "none")
    print(message)
    output("version", version)
    summary(message)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (Unreadable, ValueError, OSError) as error:
        print(f"next-go failed: {error}", file=sys.stderr)
        sys.exit(1)
