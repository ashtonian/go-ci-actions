"""Go's next release candidate, as next-go names it: the newest pre-release of
a Go 1.N later than the newest stable release's, and none once that release
is out."""
import contextlib
import http.client
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

LIB = Path(__file__).parents[1] / "lib"
spec = importlib.util.spec_from_file_location("next_go", LIB / "next_go.py")
next_go = importlib.util.module_from_spec(spec)
spec.loader.exec_module(next_go)


def releases(*versions):
    """go.dev's list of the versions: a pre-release is the unstable kind."""
    return [{"version": version, "stable": "rc" not in version and "beta" not in version, "files": []} for version in versions]


class Candidate(unittest.TestCase):
    def test_it_is_the_newest_pre_release_of_the_next_go(self):
        for case, listed, want in (
            ("a first candidate", ("go1.28rc1", "go1.27.5", "go1.27.4", "go1.26.12"), "go1.28rc1"),
            ("a later candidate, listed in any order", ("go1.28rc1", "go1.28rc3", "go1.28rc2", "go1.27.5"), "go1.28rc3"),
            ("a candidate number of two digits", ("go1.28rc9", "go1.28rc10", "go1.27.5"), "go1.28rc10"),
            ("a release number of more digits", ("go1.100rc1", "go1.99.2"), "go1.100rc1"),
            ("a candidate after a beta", ("go1.28beta2", "go1.28rc1", "go1.27.5"), "go1.28rc1"),
            ("a beta alone", ("go1.28beta1", "go1.27.5"), "go1.28beta1"),
            ("a release without a patch number", ("go1.28rc1", "go1.27"), "go1.28rc1"),
            ("an older stable release listed first", ("go1.26.12", "go1.27.5", "go1.28rc1"), "go1.28rc1"),
        ):
            with self.subTest(case):
                self.assertEqual(next_go.candidate(releases(*listed)), want)

    def test_there_is_none_once_its_release_is_out(self):
        for case, listed in (
            ("the release", ("go1.28", "go1.28rc1", "go1.27.5")),
            ("a patch of it", ("go1.28.1", "go1.28rc2", "go1.28rc1", "go1.27.6")),
            ("an older release's candidates", ("go1.27.5", "go1.27rc3", "go1.26rc1")),
            ("the newest stable release listed last", ("go1.27rc3", "go1.26.12", "go1.27.5")),
            ("no pre-release", ("go1.27.5", "go1.26.12")),
        ):
            with self.subTest(case):
                self.assertEqual(next_go.candidate(releases(*listed)), "")

    def test_a_name_that_is_no_go_releases_is_passed_over(self):
        # go.dev's oldest entries hold Go 1's name and a candidate of a patch.
        # Read as a release's, each of these would be the answer.
        for name in ("go1.29.1rc1", "go1.29rc1 ", "go1.29rc1\n", "go1.29rc", "1.29rc1", "go1.29alpha1"):
            with self.subTest(name=name):
                listed = releases("go1.28rc1", "go1.27.5", "go1") + [{"version": name, "stable": False}]
                self.assertEqual(next_go.candidate(listed), "go1.28rc1")

    def test_a_list_without_a_stable_release_is_an_error(self):
        for listed in ((), ("go1.28rc1",)):
            with self.subTest(listed=listed), self.assertRaisesRegex(ValueError, "no stable Go release"):
                next_go.candidate(releases(*listed))

    def test_an_answer_that_is_no_release_list_is_an_error(self):
        stable = {"version": "go1.27.5", "stable": True}
        for case, answer, message in (
            ("an object", {"version": "go1.27.5"}, "not a JSON array"),
            ("an entry that is no object", ["go1.27.5"], "an entry without a version"),
            ("an entry without a version", [{"stable": True}], "an entry without a version"),
            ("a version that is no text", [{"version": 1.27, "stable": True}], "an entry without a version"),
            ("an entry that does not say it is stable", [stable, {"version": "go1.28rc1"}], "whether 'go1.28rc1' is stable"),
            ("a stable flag that is text", [stable, {"version": "go1.28", "stable": "true"}], "whether 'go1.28' is stable"),
            ("a stable flag that is a number", [stable, {"version": "go1.28rc1", "stable": 0}], "whether 'go1.28rc1' is stable"),
        ):
            with self.subTest(case), self.assertRaisesRegex(ValueError, message):
                next_go.candidate(answer)


class Listed(unittest.TestCase):
    """A failed request is made again, without waiting in a test."""

    URL = "https://example.com/releases"

    def reads(self, failures, failure=OSError("connection reset")):
        """What listed returns when the first requests fail, the requests it
        made, the waits between them and what it reported."""
        requests, waits = [], []

        def fetch(url):
            requests.append(url)
            if len(requests) <= failures:
                raise failure
            return releases("go1.27.5")

        with contextlib.redirect_stderr(io.StringIO()) as reported:
            listed = next_go.listed(self.URL, fetch, waits.append)
        return listed, requests, waits, reported.getvalue().splitlines()

    def test_a_failed_request_is_made_again(self):
        for failures in range(next_go.ATTEMPTS):
            with self.subTest(failures=failures):
                listed, requests, waits, reported = self.reads(failures)
                self.assertEqual(listed, releases("go1.27.5"))
                self.assertEqual(requests, [self.URL] * (failures + 1))
                self.assertEqual(waits, [next_go.RETRY_SECONDS] * failures)
                self.assertEqual(reported, [f"reading {self.URL}: connection reset; trying again"] * failures)

    def test_every_kind_of_failed_request_is_made_again(self):
        for failure in (TimeoutError("timed out"), ValueError("the answer is over 8 bytes"),
                        json.JSONDecodeError("Expecting value", "<html>", 0),
                        http.client.IncompleteRead(b"[", 10), http.client.BadStatusLine("garbage")):
            with self.subTest(failure=type(failure).__name__):
                listed, requests, *_ = self.reads(1, failure)
                self.assertEqual(listed, releases("go1.27.5"))
                self.assertEqual(len(requests), 2)

    def test_the_last_failure_names_the_list(self):
        with self.assertRaisesRegex(next_go.Unreadable, f"^reading {self.URL}: connection reset$"):
            self.reads(next_go.ATTEMPTS)
        with self.assertRaisesRegex(next_go.Unreadable, f"^reading {self.URL}: "):
            self.reads(next_go.ATTEMPTS, http.client.BadStatusLine("garbage"))


class Answer:
    """A response that records how much of it was asked for."""

    def __init__(self, body):
        self.body = body
        self.asked = []

    def __enter__(self):
        return self

    def __exit__(self, *exception):
        return False

    def read(self, amount):
        self.asked.append(amount)
        return self.body[:amount]


class Fetched(unittest.TestCase):
    """One request's answer: URL in, decoded JSON out."""

    URL = "https://example.com/releases"
    BODY = json.dumps(releases("go1.27.5")).encode()

    def fetched(self, body, limit):
        """What fetched returns for an answer under a limit, and the answer."""
        answer = Answer(body)
        with patch.object(next_go, "MAX_RESPONSE", limit), patch.object(next_go.urllib.request, "urlopen", return_value=answer) as urlopen:
            try:
                return next_go.fetched(self.URL), answer
            finally:
                urlopen.assert_called_once_with(self.URL, timeout=next_go.TIMEOUT_SECONDS)

    def test_an_answer_up_to_the_limit_is_decoded(self):
        decoded, answer = self.fetched(self.BODY, len(self.BODY))
        self.assertEqual(decoded, releases("go1.27.5"))
        # One byte past the limit shows an answer over it, and no more is read.
        self.assertEqual(answer.asked, [len(self.BODY) + 1])

    def test_an_answer_over_the_limit_is_refused(self):
        with self.assertRaisesRegex(ValueError, f"over {len(self.BODY) - 1} bytes"):
            self.fetched(self.BODY, len(self.BODY) - 1)

    def test_an_answer_that_is_not_json_is_an_error(self):
        for body in (b"<html>", b"\xff", b"[" * 200_000):
            with self.subTest(body=body[:8]), self.assertRaises(ValueError):
                self.fetched(body, next_go.MAX_RESPONSE)


class ReleasesURL(unittest.TestCase):
    def test_it_defaults_to_every_release_go_dev_lists(self):
        # The default listing holds the stable releases alone.
        self.assertEqual(next_go.releases_url(" "), next_go.RELEASES)
        self.assertTrue(next_go.RELEASES.endswith("&include=all"))

    def test_another_list_is_an_http_url(self):
        self.assertEqual(next_go.releases_url(" http://127.0.0.1:8080/all.json "), "http://127.0.0.1:8080/all.json")
        self.assertEqual(next_go.releases_url("https://example.com/dl/?mode=json&include=all"), "https://example.com/dl/?mode=json&include=all")
        for refused in ("file:///etc/passwd", "ftp://example.com/all.json", "https://user:secret@example.com/",
                        "https://user@example.com/", "https://:secret@example.com/", "https://example.com/all.json#part",
                        "example.com/all.json", "https:///all.json", "http://example.com:port/", "http://example.com/a b",
                        "http://example.com/\x7f", "http://[::1/all.json"):
            with self.subTest(refused), self.assertRaisesRegex(ValueError, "releases-url must be one HTTP"):
                next_go.releases_url(refused)


class Main(unittest.TestCase):
    """The step's output and summary, with the list handed in."""

    def run_main(self, listed, url=""):
        """What main returns and prints, what it adds to the step's output
        and summary, and the URLs it asked."""
        asked = []

        def fetch(requested):
            asked.append(requested)
            return listed

        with tempfile.TemporaryDirectory() as directory:
            output, summary = Path(directory, "output"), Path(directory, "summary")
            # An earlier step's lines, which this one leaves in place.
            output.write_text("earlier=1\n")
            summary.write_text("Earlier.\n")
            environment = {"GITHUB_OUTPUT": str(output), "GITHUB_STEP_SUMMARY": str(summary)}
            with patch.dict(os.environ, environment), contextlib.redirect_stdout(io.StringIO()) as printed:
                status = next_go.main({"INPUT_RELEASES_URL": url}, fetch, lambda seconds: None)
            return status, printed.getvalue(), output.read_text(), summary.read_text(), asked

    def test_it_outputs_the_candidate(self):
        status, printed, output, summary, asked = self.run_main(releases("go1.28rc1", "go1.27.5"))
        self.assertEqual(status, 0)
        self.assertEqual(output, "earlier=1\nversion=go1.28rc1\n")
        self.assertEqual(printed, "Go's next release candidate: go1.28rc1\n")
        self.assertEqual(summary, "Earlier.\n" + printed)
        self.assertEqual(asked, [next_go.RELEASES])

    def test_no_candidate_is_an_empty_version(self):
        status, printed, output, summary, _ = self.run_main(releases("go1.28", "go1.28rc1", "go1.27.5"))
        self.assertEqual(status, 0)
        self.assertEqual(output, "earlier=1\nversion=\n")
        self.assertEqual(printed, "Go's next release candidate: none\n")
        self.assertEqual(summary, "Earlier.\n" + printed)

    def test_it_reads_the_list_the_caller_names(self):
        *_, asked = self.run_main(releases("go1.27.5"), "http://127.0.0.1:8080/all.json")
        self.assertEqual(asked, ["http://127.0.0.1:8080/all.json"])

    def test_a_list_without_a_stable_release_is_the_callers_error(self):
        with self.assertRaisesRegex(ValueError, "no stable Go release"):
            self.run_main(releases("go1.28rc1"))


class Script(unittest.TestCase):
    """The script as the action runs it, stopped before any request."""

    def test_a_failure_ends_the_step_without_a_version(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory, "output")
            environment = {**os.environ, "INPUT_RELEASES_URL": "file:///etc/hosts", "GITHUB_OUTPUT": str(output)}
            environment.pop("GITHUB_STEP_SUMMARY", None)
            ended = subprocess.run([sys.executable, "-B", str(LIB / "next_go.py")], env=environment,
                                   capture_output=True, text=True, timeout=30, check=False)
            self.assertEqual(ended.returncode, 1)
            self.assertEqual(ended.stderr, "next-go failed: releases-url must be one HTTP(S) URL without credentials or a fragment\n")
            self.assertEqual(ended.stdout, "")
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
