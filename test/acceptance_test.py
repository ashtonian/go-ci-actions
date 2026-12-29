import http.client
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import urllib.error
import urllib.parse
import zipfile

LIB = Path(__file__).parents[1] / "lib"
sys.path.insert(0, str(LIB))
spec = importlib.util.spec_from_file_location("acceptance", LIB / "acceptance.py")
acceptance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acceptance)

REPOSITORY = "owner/repo"
WORKFLOW = ".github/workflows/ci.yml"
NOW = 1_800_000_000
CI = """on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:
jobs:
  scope:
  lint:
  test:
  image:
  go:
  check:
  accepted:
"""


def git(cwd, *args, env=None):
    # A throwaway fixture repository: no signing, a fixed identity.
    return subprocess.check_output(["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.com",
                                    "-c", "commit.gpgsign=false", *args], cwd=cwd, text=True,
                                   env={**os.environ, **(env or {})}).strip()


def iso(timestamp):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(timestamp))


def commit_document(cwd, sha, date):
    """GET git/commits/{sha} as GitHub answers it, with the committer date given."""
    tree, *parents = git(cwd, "show", "-s", "--format=%T %P", sha).split()
    return {"sha": sha, "tree": {"sha": tree}, "parents": [{"sha": parent} for parent in parents],
            "committer": {"name": "GitHub", "email": "noreply@github.com", "date": date}}


class Fixture:
    """A repository whose HEAD merges a branch into main, as a merge button would.

    pull_merge is GitHub's test merge the pull request's run checked: the same
    parents and tree as the merge the push lands, but another commit.
    """

    def __init__(self, root, workflow=CI):
        self.root = root
        git(root, "init", "-q", "-b", "main")
        (root / "a.txt").write_text("base\n")
        (root / ".github" / "workflows").mkdir(parents=True)
        (root / WORKFLOW).write_text(workflow)
        git(root, "add", ".")
        git(root, "commit", "-q", "-m", "base")
        self.base = git(root, "rev-parse", "HEAD")
        git(root, "checkout", "-q", "-b", "feature")
        (root / "b.txt").write_text("feature\n")
        git(root, "add", ".")
        git(root, "commit", "-q", "-m", "feature")
        self.head = git(root, "rev-parse", "HEAD")
        git(root, "checkout", "-q", "main")
        git(root, "merge", "-q", "--no-ff", "-m", "merge", "feature")
        self.merge = git(root, "rev-parse", "HEAD")
        self.tree = git(root, "rev-parse", "HEAD^{tree}")
        self.pull_merge = git(root, "commit-tree", self.tree, "-p", self.base, "-p", self.head,
                              "-m", f"Merge {self.head} into {self.base}",
                              env={"GIT_COMMITTER_DATE": "@1700000000 +0000", "GIT_AUTHOR_DATE": "@1700000000 +0000"})


def job(name, conclusion):
    return {"name": name, "conclusion": conclusion}


class FakeAPI:
    """GitHub's answers: validation and trunk runs, commits, and each run's jobs.

    trunk answers every green-run lookup, or is a dict of the answers by the
    lookup's workflow path.
    """

    def __init__(self, runs, trunk, commits, jobs):
        self.runs = runs
        self.trunk = trunk
        self.commits = commits
        self.jobs = jobs
        self.calls = []

    def get(self, path, **query):
        self.calls.append((path, query))
        if path.startswith("git/commits/"):
            sha = path.rsplit("/", 1)[1]
            if sha not in self.commits:
                raise urllib.error.HTTPError(path, 404, "Not Found", {}, io.BytesIO(b'{"message": "Not Found"}'))
            return self.commits[sha]
        if path.startswith("actions/runs/"):
            jobs = self.jobs.get(int(path.split("/")[2]), [])
            page, size = query.get("page", 1), query.get("per_page", 100)
            return {"total_count": len(jobs), "jobs": jobs[(page - 1) * size:page * size]}
        # The green-run lookups ask for successful runs, or completed ones
        # under history-jobs; the validation lookup asks for neither.
        if query.get("status") in ("success", "completed"):
            return {"workflow_runs": self.trunk.get(path, []) if isinstance(self.trunk, dict) else self.trunk}
        return {"workflow_runs": self.runs}


class Harness(unittest.TestCase):
    """A pull request run (41) that validated the merge a push (42) lands, as GitHub shows them."""

    workflow = CI

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.fixture = Fixture(self.repo, self.workflow)
        cwd = os.getcwd()
        os.chdir(self.repo)
        self.addCleanup(os.chdir, cwd)
        # Every input the action passes, an unset one as empty, so every test
        # below runs with history-workflow unset unless it sets it.
        self.inputs = {"INPUT_VARIABLES": json.dumps({"MACOS_CI": "off"}), "INPUT_WORKFLOW": "", "INPUT_NAME": "",
                       "INPUT_MAX_AGE_HOURS": "", "INPUT_HISTORY_WORKFLOW": "", "INPUT_HISTORY_JOBS": "",
                       "INPUT_RESULTS": json.dumps({"lint": {"result": "success"}, "test": {"result": "success"}})}
        # A scoped caller: the push requires lint and test, measured from the
        # merge's parent (the last green run), and both check everything.
        self.inputs.update({"INPUT_BASE": self.fixture.base, "INPUT_REQUIRED": '["lint", "test"]',
                            "INPUT_SELECTIONS": json.dumps({"lint": "all", "test": "all"}), "INPUT_PARENT_SELECTIONS": ""})
        patcher = patch.dict(os.environ, self.inputs)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.jobs = {41: [job("scope", "success"), job("lint", "success"), job("test", "success"),
                          job("image", "skipped"), job("accepted", "success")]}
        self.commits = {self.fixture.pull_merge: commit_document(self.repo, self.fixture.pull_merge, iso(NOW - 700)),
                        self.fixture.head: commit_document(self.repo, self.fixture.head, iso(NOW - 800))}

    def env(self, event_name, payload, **extra):
        path = self.root / "event.json"
        path.write_text(json.dumps(payload))
        return {"GITHUB_EVENT_NAME": event_name, "GITHUB_EVENT_PATH": str(path), "GITHUB_REPOSITORY": REPOSITORY,
                "GITHUB_WORKFLOW_REF": f"{REPOSITORY}/{WORKFLOW}@refs/heads/main", "GITHUB_SHA": self.fixture.merge,
                "GITHUB_RUN_ID": "41", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_REF": "refs/heads/main",
                "RUNNER_TEMP": str(self.root), **extra}

    def pull_env(self, head_repo=REPOSITORY, head_sha=None):
        payload = {"pull_request": {"head": {"repo": {"full_name": head_repo}, "sha": head_sha or self.fixture.head},
                                    "base": {"repo": {"full_name": REPOSITORY}}}}
        return self.env("pull_request", payload, GITHUB_REF="refs/pull/7/merge", GITHUB_SHA=self.fixture.pull_merge)

    def push_env(self, before=None, **extra):
        payload = {"before": before or self.fixture.base, "repository": {"default_branch": "main"}}
        return self.env("push", payload, GITHUB_RUN_ID="42", **extra)

    def checked_out(self, sha, build):
        git(self.repo, "checkout", "-q", sha)
        try:
            return build()
        finally:
            git(self.repo, "checkout", "-q", "main")

    def receipt(self):
        return self.checked_out(self.fixture.pull_merge, lambda: acceptance.build_receipt(self.pull_env()))

    def run_record(self, **fields):
        run = {"id": 41, "run_attempt": 1, "head_sha": self.fixture.head, "event": "pull_request",
               "status": "completed", "conclusion": "success", "created_at": iso(NOW - 690), "updated_at": iso(NOW - 600),
               "html_url": "https://github.com/owner/repo/actions/runs/41",
               "repository": {"full_name": REPOSITORY}, "head_repository": {"full_name": REPOSITORY}}
        run.update(fields)
        return run

    def trunk_run(self, **fields):
        run = {"id": 30, "head_sha": self.fixture.base, "head_branch": "main", "event": "push", "status": "completed",
               "conclusion": "success", "repository": {"full_name": REPOSITORY}}
        run.update(fields)
        return run

    def through_scope(self, **outputs):
        """The inputs in force, with those the scope action measures given as its outputs in the one scope input."""
        measured = {name: os.environ.get("INPUT_" + name.replace("-", "_").upper(), "")
                    for name in acceptance.SCOPE_OUTPUTS}
        scope = {"full": "false", "reason": "measured", **{acceptance.SCOPE_OUTPUTS[name]: value for name, value in measured.items()},
                 **outputs}
        return {**{"INPUT_" + name.replace("-", "_").upper(): "" for name in measured}, "INPUT_SCOPE": self.scope_file(scope)}

    def scope_file(self, document):
        """A file as the scope action's outputs-file output names, holding the document."""
        path = Path(tempfile.mkdtemp(dir=self.root)) / "outputs.json"
        path.write_text(document if isinstance(document, str) else json.dumps(document))
        return str(path)

    def verify(self, env=None, runs=None, receipt=None, trunk=None, jobs=None, commits=None):
        receipt = self.receipt() if receipt is None else receipt
        api = FakeAPI([self.run_record()] if runs is None else runs, [self.trunk_run()] if trunk is None else trunk,
                      self.commits if commits is None else commits, self.jobs if jobs is None else jobs)
        self.verdict = acceptance.verify(env or self.push_env(), api=api,
                                         receipts=lambda run, name: receipt if receipt != "missing" else None,
                                         now=lambda: NOW)
        return (self.verdict.reused, self.verdict.reason), api


class AcceptanceTests(Harness):
    def test_receipt_names_only_the_commit_the_run_checked(self):
        receipt = self.receipt()
        self.assertEqual(receipt["source"], {"sha": self.fixture.pull_merge, "parents": [self.fixture.base, self.fixture.head],
                                             "tree": self.fixture.tree})
        self.assertEqual((receipt["version"], receipt["workflow"], receipt["run_id"]), (2, WORKFLOW, 41))
        # Which jobs passed and what they selected come from GitHub and the push's scope.
        self.assertFalse({"passed", "skipped", "selections"} & receipt.keys())

    def test_record_refuses_unproven_validation(self):
        cases = {
            "push event": lambda: acceptance.build_receipt(self.push_env()),
            "fork pull request": lambda: self.checked_out(self.fixture.pull_merge,
                                                          lambda: acceptance.build_receipt(self.pull_env(head_repo="someone/repo"))),
            "checkout of another head": lambda: self.checked_out(self.fixture.pull_merge,
                                                                 lambda: acceptance.build_receipt(self.pull_env(head_sha="0" * 40))),
            "checkout of another commit than the event's": lambda: acceptance.build_receipt(self.pull_env()),
        }
        for name, build in cases.items():
            with self.subTest(name), self.assertRaises(ValueError):
                build()
        for results in ({"lint": {"result": "success"}, "test": {"result": "failure"}},
                        {"lint": {"result": "success"}, "test": {"result": "cancelled"}},
                        {"lint": "success"}, {}):
            with self.subTest(results=results), patch.dict(os.environ, {"INPUT_RESULTS": json.dumps(results)}), \
                    self.assertRaises(ValueError):
                self.receipt()

    def test_record_uploads_one_receipt_file(self):
        uploaded = {}

        def upload(store, name, patterns, retention, missing):
            uploaded.update(name=name, body=json.loads(Path(patterns).read_text()), retention=retention, missing=missing)

        with patch.object(acceptance.artifact, "upload", upload):
            self.checked_out(self.fixture.pull_merge, lambda: acceptance.record(self.pull_env(), store=object()))
        self.assertEqual(uploaded["name"], "acceptance")
        self.assertEqual(uploaded["body"]["source"]["sha"], self.fixture.pull_merge)
        self.assertEqual((uploaded["retention"], uploaded["missing"]), (7, "error"))

    def test_recording_and_reading_a_receipt_leave_the_jobs_later_steps_unconfigured(self):
        buckets = []

        class Store:
            def __init__(self):
                buckets.append(os.environ["CI_ARTIFACT_BUCKET"])

            def manifest(self, *_):
                return None

        step = {"INPUT_ENDPOINT": "https://artifacts.example.test", "INPUT_BUCKET": "step-bucket",
                "GITHUB_ENV": str(self.root / "github-env")}
        (self.root / "github-env").write_text("")
        with patch.dict(os.environ, step), patch.object(acceptance.artifact, "Store", Store), \
                patch.object(acceptance.artifact, "upload", lambda *_args, **_kwargs: None):
            self.checked_out(self.fixture.pull_merge, lambda: acceptance.record(self.pull_env()))
            self.assertIsNone(acceptance.fetch_receipt({"id": 41, "run_attempt": 1}, "acceptance"))
        self.assertEqual(buckets, ["step-bucket", "step-bucket"])
        self.assertEqual((self.root / "github-env").read_text(), "")

    def test_the_pull_requests_validation_of_this_merge_is_reused(self):
        (reused, reason), api = self.verify()
        self.assertTrue(reused, reason)
        self.assertIn(self.fixture.tree, reason)
        self.assertTrue(self.verdict.green_base)
        self.assertEqual(api.calls, [
            ("actions/workflows/ci.yml/runs",
             {"head_sha": self.fixture.base, "branch": "main", "status": "success", "per_page": 100}),
            ("actions/workflows/ci.yml/runs", {"head_sha": self.fixture.merge, "event": "push", "per_page": 100}),
            ("actions/workflows/ci.yml/runs", {"head_sha": self.fixture.head, "per_page": 100}),
            ("git/commits/" + self.fixture.pull_merge, {}),
            ("actions/runs/41/jobs", {"filter": "latest", "per_page": 100, "page": 1})])

    def test_called_workflow_names_its_own_file(self):
        with patch.dict(os.environ, {"INPUT_WORKFLOW": "ci.yml"}):
            receipt = self.receipt()
            caller = f"{REPOSITORY}/.github/workflows/release.yml@refs/heads/main"
            (reused, reason), api = self.verify(env=self.push_env(GITHUB_WORKFLOW_REF=caller), receipt=receipt)
        self.assertTrue(reused, reason)
        self.assertEqual({call[0] for call in api.calls if "workflows" in call[0]}, {"actions/workflows/ci.yml/runs"})

    def test_anything_short_of_githubs_evidence_runs_every_check(self):
        receipt = self.receipt()
        cases = {
            "pull request event": {"env": self.pull_env()},
            "push to another branch": {"env": self.push_env(GITHUB_REF="refs/heads/release")},
            "rerun": {"env": self.push_env(GITHUB_RUN_ATTEMPT="2")},
            "previous head moved": {"env": self.push_env(before="1" * 40)},
            "no pull request run": {"runs": []},
            "fork run": {"runs": [self.run_record(head_repository={"full_name": "someone/repo"})]},
            "latest run failed": {"runs": [self.run_record(),
                                           self.run_record(id=43, conclusion="failure", updated_at=iso(NOW - 60))]},
            "run in progress": {"runs": [self.run_record(status="in_progress", conclusion=None)]},
            "run older than the receipts' retention": {"runs": [self.run_record(updated_at=iso(NOW - 169 * 3600))]},
            "no receipt": {"receipt": "missing"},
            "a version 1 receipt": {"receipt": {**receipt, "version": 1}},
            "other variables": {"receipt": {**receipt, "variables": "4" * 64}},
            "other workflow": {"receipt": {**receipt, "workflow": ".github/workflows/other.yml"}},
            "other run attempt": {"receipt": {**receipt, "run_attempt": 2}},
            "other run": {"receipt": {**receipt, "run_id": 40}},
            "other event": {"receipt": {**receipt, "event": "workflow_dispatch"}},
            "no commit": {"receipt": {**receipt, "source": {}}},
            "a commit GitHub does not have": {"receipt": {**receipt, "source": {"sha": "5" * 40}}},
        }
        for name, case in cases.items():
            with self.subTest(name):
                (reused, reason), _ = self.verify(**case)
                self.assertFalse(reused, reason)
                self.assertIsNone(self.verdict.remaining, "every required job runs")

    def test_a_receipt_the_store_cuts_short_is_evidence_unavailable(self):
        def cut_short(run, name):
            raise http.client.IncompleteRead(b"")

        api = FakeAPI([self.run_record()], [self.trunk_run()], self.commits, self.jobs)
        verdict = acceptance.verify(self.push_env(), api=api, receipts=cut_short, now=lambda: NOW)
        self.assertFalse(verdict.reused, verdict.reason)
        self.assertIn("acceptance evidence unavailable (IncompleteRead", verdict.reason)
        self.assertIsNone(verdict.remaining, "every required job runs")

    def test_recording_a_receipt_the_store_cuts_short_ends_the_step_with_one_line(self):
        with patch.object(acceptance, "main", side_effect=http.client.IncompleteRead(b"", 30)), \
                patch("sys.stderr", io.StringIO()) as stderr, self.assertRaises(SystemExit) as stopped:
            acceptance.cli()
        self.assertEqual(stopped.exception.code, 1)
        self.assertEqual(stderr.getvalue(), "acceptance failed: IncompleteRead(0 bytes read, 30 more expected)\n")

    def test_a_receipt_names_a_commit_github_shows_as_this_merge_checked_before_the_run(self):
        # The receipt is written by a job of the pull request run, so its
        # contents prove nothing: verify reads the commit it names from GitHub.
        doc = self.commits[self.fixture.pull_merge]
        stale_base = {**doc, "parents": [{"sha": "6" * 40}, {"sha": self.fixture.head}]}
        cases = {
            # The run checked the head merged into an older base.
            "merged into another base": (stale_base, "into 6666"),
            "another head": ({**doc, "parents": [{"sha": self.fixture.base}, {"sha": "7" * 40}]}, "not into this push's parent"),
            "another tree": ({**doc, "tree": {"sha": "8" * 40}}, "another tree"),
            # GitHub's merge for the push, or one created once the base moved: not what the run checked out.
            "created after the run started": ({**doc, "committer": {**doc["committer"], "date": iso(NOW - 680)}}, "after its run started"),
        }
        for name, (document, mentioned) in cases.items():
            with self.subTest(name):
                (reused, reason), _ = self.verify(commits={**self.commits, self.fixture.pull_merge: document})
                self.assertFalse(reused, reason)
                self.assertIn(mentioned, reason)
        # The receipt's own copy of parents and tree is not read.
        receipt = self.receipt()
        forged = {**receipt, "source": {**receipt["source"], "parents": ["9" * 40], "tree": "9" * 40}}
        (reused, reason), _ = self.verify(receipt=forged)
        self.assertTrue(reused, reason)

    def test_which_jobs_passed_comes_from_the_runs_jobs_not_the_receipt(self):
        # A forged receipt claims everything passed; GitHub shows test failed.
        receipt = {**self.receipt(), "passed": ["lint", "test"], "skipped": [], "selections": {"test": "all"}}
        jobs = {41: [job("scope", "success"), job("lint", "success"), job("test", "failure"), job("accepted", "success")]}
        (reused, reason), _ = self.verify(receipt=receipt, jobs=jobs)
        self.assertFalse(reused, reason)
        self.assertEqual(self.verdict.remaining, ["test"])
        self.assertIn("passed lint", reason)
        cases = {
            "a job the run skipped": [job("lint", "success"), job("test", "skipped")],
            "a job the run does not show": [job("lint", "success")],
            "a matrix leg that failed": [job("lint", "success"), job("test (linux)", "success"), job("test (macos)", "failure")],
            "a called workflow whose jobs all skipped": [job("lint", "success"), job("test / unit", "skipped")],
            "a cancelled job": [job("lint", "success"), job("test", "cancelled")],
        }
        for name, shown in cases.items():
            with self.subTest(name):
                (reused, reason), _ = self.verify(jobs={41: shown})
                self.assertEqual(self.verdict.remaining, ["test"], reason)
        for shown in ([job("lint", "success"), job("test (linux)", "success"), job("test (macos)", "skipped")],
                      [job("lint", "success"), job("test / unit", "success"), job("test / race", "skipped")]):
            with self.subTest(shown=shown):
                (reused, reason), _ = self.verify(jobs={41: shown})
                self.assertTrue(reused, reason)

    def test_jobs_are_read_across_pages(self):
        many = [job(f"test (shard {n})", "success") for n in range(150)] + [job("lint", "success")]
        (reused, reason), api = self.verify(jobs={41: many})
        self.assertTrue(reused, reason)
        self.assertEqual([call[1]["page"] for call in api.calls if call[0].endswith("/jobs")], [1, 2])
        (reused, reason), _ = self.verify(jobs={41: many[:100] + [job("test (shard x)", "failure")] + many[100:]})
        self.assertEqual(self.verdict.remaining, ["test"], reason)

    def test_reuse_needs_every_required_job_to_have_passed(self):
        cases = {
            "": (False, "image", None),
            '["lint"]': (True, "", []),
            "lint\nscope\n": (True, "", []),
            "[]": (True, "", []),
            '["lint", "image"]': (False, "runs image", ["image"]),
            '["go"]': (False, "runs go", ["go"]),
        }
        everything = json.dumps({"scope": "all", "lint": "all", "image": "all", "go": "all"})
        for required, (expected, mentioned, remaining) in cases.items():
            with self.subTest(required=required), patch.dict(os.environ, {"INPUT_REQUIRED": required, "INPUT_SELECTIONS": everything}):
                (reused, reason), _ = self.verify()
                self.assertEqual(reused, expected, reason)
                self.assertIn(mentioned, reason)
                self.assertEqual(self.verdict.remaining, remaining)

    def test_the_scope_input_supplies_what_scope_measured(self):
        everything = json.dumps({"scope": "all", "lint": "all", "image": "all", "go": "all"})
        for required, expected in [('["lint"]', []), ('["lint", "image"]', ["image"]), ("[]", [])]:
            with self.subTest(required=required), patch.dict(os.environ, {"INPUT_REQUIRED": required, "INPUT_SELECTIONS": everything}):
                separate, _ = self.verify()
                with patch.dict(os.environ, self.through_scope()):
                    self.assertEqual(os.environ["INPUT_REQUIRED"], "")
                    together, _ = self.verify()
                self.assertEqual(together, separate)
                self.assertEqual(self.verdict.remaining, expected)

    def test_required_beside_scope_takes_the_place_of_its_jobs(self):
        everything = json.dumps({"scope": "all", "lint": "all", "image": "all", "go": "all"})
        with patch.dict(os.environ, {"INPUT_REQUIRED": '["lint", "image"]', "INPUT_SELECTIONS": everything}):
            with patch.dict(os.environ, {**self.through_scope(), "INPUT_REQUIRED": "lint"}):
                (reused, reason), _ = self.verify()
        self.assertTrue(reused, reason)
        self.assertEqual(self.verdict.remaining, [])

    def test_a_measured_input_beside_scope_fails_the_step(self):
        # The pull request run checked one package of two. The caller's own
        # selections beside the scope's parent-selections ("all") would reuse it.
        narrowed = json.dumps({"lint": ["example.test/a", "example.test/b"]})
        values = {"base": self.fixture.base, "selections": narrowed, "parent-selections": narrowed, "tested": "{}",
                  "tested-selections": "{}", "tested-parent-selections": "{}"}
        self.assertEqual(sorted(values), sorted(acceptance.MEASURED))
        with patch.dict(os.environ, {"INPUT_REQUIRED": '["lint"]', "INPUT_SELECTIONS": json.dumps({"lint": "all"}),
                                     "INPUT_PARENT_SELECTIONS": json.dumps({"lint": "all"})}):
            scope = self.through_scope()
        for name, value in values.items():
            with self.subTest(name=name), patch.dict(os.environ, {**scope, "INPUT_" + name.replace("-", "_").upper(): value}), \
                    self.assertRaisesRegex(ValueError, f"so {name} cannot be set beside it"):
                self.verify()

    def test_a_scope_input_that_is_not_a_scope_steps_outputs_file_fails_the_step(self):
        cases = ["null", "{}", "[]", '"jobs"', "{not json", json.dumps({"jobs": ["lint"]}), json.dumps({"jobs": ""}),
                 json.dumps({"jobs": '["lint"]', "base": 1}), json.dumps({"base": self.fixture.base})]
        paths = [self.scope_file(document) for document in cases]
        # The outputs themselves, as toJSON(steps.scope.outputs) would pass them, are no path.
        paths += [str(self.root / "missing.json"), str(self.root), json.dumps({"jobs": '["lint"]'})]
        for path in paths:
            # Even when every measured input is given beside it.
            with self.subTest(path=path), patch.dict(os.environ, {"INPUT_SCOPE": path}), \
                    self.assertRaisesRegex(ValueError, "scope must be the outputs-file output"):
                self.verify()
        with patch.object(acceptance, "MAX_SCOPE_DOCUMENT", 8), patch.dict(os.environ, self.through_scope()), \
                self.assertRaisesRegex(ValueError, "oversized"):
            self.verify()

    def test_the_scope_file_carries_selections_no_step_input_could(self):
        # Linux refuses an environment string over 128 KiB, which is what an input is.
        packages = [f"example.com/m/internal/package{index:05d}" for index in range(20000)]
        selections = json.dumps({"lint": packages, "test": packages})
        self.assertGreater(len(selections), 8 * 128 * 1024)
        with patch.dict(os.environ, {"INPUT_SELECTIONS": selections, "INPUT_PARENT_SELECTIONS": selections}):
            with patch.dict(os.environ, self.through_scope()):
                (reused, reason), _ = self.verify()
        self.assertTrue(reused, reason)
        self.assertEqual(self.verdict.remaining, [])
        for name, value in [("jobs", '["lint", 2]'), ("selections", '["go"]'), ("base", "abc"), ("tested", '["run"]')]:
            with self.subTest(output=name), patch.dict(os.environ, self.through_scope(**{name: value})), \
                    self.assertRaises(ValueError):
                self.verify()

    def test_verify_outputs_the_jobs_the_push_still_runs(self):
        cases = [
            ('["lint", "image"]', acceptance.Verdict(False, "no receipt"), '["image", "lint"]'),
            ('["lint", "image"]', acceptance.Verdict(False, "partial", True, ["image"]), '["image"]'),
            ('["lint"]', acceptance.Verdict(True, "reused", True, []), "[]"),
            ("", acceptance.Verdict(False, "unscoped"), ""),
        ]
        for required, verdict, remaining in cases:
            for form in ("required", "scope"):
                if form == "scope" and not required:
                    continue
                with self.subTest(verdict.reason, form=form):
                    outputs = self.root / f"outputs-{form}-{verdict.reason}"
                    with patch.dict(os.environ, {"INPUT_REQUIRED": required}):
                        inputs = {"INPUT_REQUIRED": required} if form == "required" else self.through_scope()
                    with patch.dict(os.environ, {"INPUT_MODE": "verify", "GITHUB_OUTPUT": str(outputs), **inputs}), \
                            patch.object(acceptance, "verify", lambda env: verdict):
                        acceptance.main()
                    lines = dict(line.split("=", 1) for line in outputs.read_text().splitlines())
                    self.assertEqual(lines["remaining"], remaining)
                    self.assertEqual(lines["reused"], str(verdict.reused).lower())

    def test_invalid_inputs_fail_the_step(self):
        cases = [("INPUT_REQUIRED", value) for value in ('{"lint": 1}', '["lint", 2]', '[""]', "[not json")]
        cases += [(name, value) for name in ("INPUT_SELECTIONS", "INPUT_PARENT_SELECTIONS")
                  for value in ('["go"]', '{"go": "some"}', '{"go": [1]}', '{"bad id": "all"}', "{not json")]
        cases += [("INPUT_BASE", value) for value in ("abc", "G" * 40, "a" * 39)]
        sha = "a" * 40
        cases += [("INPUT_TESTED", value) for value in (
            "{not json", '["run"]', json.dumps({"run": "41", "base": sha, "tree": sha}),
            json.dumps({"run": True, "base": sha, "tree": sha}), json.dumps({"run": 41, "base": "abc", "tree": sha}),
            json.dumps({"run": 41, "base": sha}), json.dumps({"run": 41, "base": sha, "tree": sha, "extra": 1}))]
        cases += [("INPUT_MAX_AGE_HOURS", value) for value in ("0", "-1", "169", "x")]
        for name, value in cases:
            with self.subTest(name=name, value=value), patch.dict(os.environ, {name: value}), self.assertRaises(ValueError):
                self.verify()

    def test_max_age_bounds_the_validation_run(self):
        runs = [self.run_record(updated_at=iso(NOW - 7 * 3600))]
        (reused, reason), _ = self.verify(runs=runs)
        self.assertTrue(reused, "the default is the receipts' retention: " + reason)
        with patch.dict(os.environ, {"INPUT_MAX_AGE_HOURS": "6"}):
            (reused, reason), _ = self.verify(runs=runs)
        self.assertFalse(reused, reason)
        self.assertIn("older than max-age-hours", reason)

    def test_a_red_base_never_reuses(self):
        # The scope measured the push from base; if base did not pass, a job
        # the change does not touch may be the one failing, and reusing the
        # rest would make this push the next green base with it unchecked.
        cases = {
            "no trunk run": [],
            "failed trunk run": [self.trunk_run(conclusion="failure")],
            "trunk run of another commit": [self.trunk_run(head_sha="5" * 40)],
            "pull request run": [self.trunk_run(event="pull_request")],
            "run on another branch": [self.trunk_run(head_branch="release")],
            "run in a fork": [self.trunk_run(repository={"full_name": "someone/repo"})],
            "this run": [self.trunk_run(id=42)],
        }
        for name, trunk in cases.items():
            with self.subTest(name):
                (reused, reason), api = self.verify(trunk=trunk)
                self.assertFalse(reused, reason)
                self.assertIs(self.verdict.green_base, False)
                self.assertIn("has no green run of ci.yml", reason)
                self.assertEqual(len(api.calls), 1, "no pull request lookup on a red base")
        (reused, reason), _ = self.verify(trunk=[self.trunk_run(event="schedule")])
        self.assertTrue(reused, reason)
        # A dispatch can run a reduced subset through its inputs.
        for event in ("workflow_dispatch", "merge_group"):
            with self.subTest(event=event):
                (reused, reason), _ = self.verify(trunk=[self.trunk_run(event=event)])
                self.assertFalse(reused, reason)

    def test_a_green_base_older_than_the_parent_reuses_what_the_parents_scope_covers(self):
        green = "6" * 40
        everything = json.dumps({"lint": "all", "test": "all"})
        cases = {
            # A path-filtered workflow did not run on the parent at all.
            "path-filtered workflow": ({}, [self.trunk_run(head_sha=green)]),
            # The previous push's run had not finished when this one landed.
            "parent run in progress": ({}, [self.trunk_run(head_sha=self.fixture.base, status="in_progress", conclusion=None),
                                            self.trunk_run(id=31, head_sha=green)]),
            # A release workflow calls ci.yml; its green runs on main are nightly ones.
            "called workflow": ({"INPUT_WORKFLOW": "ci.yml"}, [self.trunk_run(head_sha=green, event="schedule")]),
        }
        for name, (inputs, trunk) in cases.items():
            with self.subTest(name), patch.dict(os.environ, {"INPUT_BASE": green, "INPUT_PARENT_SELECTIONS": everything, **inputs}):
                receipt = self.receipt()
                caller = f"{REPOSITORY}/.github/workflows/release.yml@refs/heads/main"
                env = self.push_env(GITHUB_WORKFLOW_REF=caller) if inputs else self.push_env()
                (reused, reason), api = self.verify(env=env, trunk=trunk, receipt=receipt)
                self.assertTrue(reused, reason)
                self.assertIs(self.verdict.green_base, True)
                self.assertEqual(api.calls[0], ("actions/workflows/ci.yml/runs",
                                                {"head_sha": green, "branch": "main", "status": "success", "per_page": 100}))
                self.assertIn("on green base " + green, reason)
        # Without the parent's selections nothing shows what the pull request checked.
        with patch.dict(os.environ, {"INPUT_BASE": green}):
            (reused, reason), _ = self.verify(trunk=[self.trunk_run(head_sha=green)])
        self.assertFalse(reused, reason)
        self.assertEqual(self.verdict.remaining, ["lint", "test"])

    def test_history_workflow_holds_the_green_runs_of_a_workflow_that_runs_only_on_pull_requests(self):
        # ci.yml runs on pull requests alone, so it has no trunk runs; trunk.yml
        # runs on every push to main and calls it, and its runs are main's
        # green history.
        trunk_ref = f"{REPOSITORY}/.github/workflows/trunk.yml@refs/heads/main"
        for name in ("trunk.yml", ".github/workflows/trunk.yml"):
            with self.subTest(name), patch.dict(os.environ, {"INPUT_WORKFLOW": "ci.yml", "INPUT_HISTORY_WORKFLOW": name}):
                receipt = self.receipt()
                (reused, reason), api = self.verify(env=self.push_env(GITHUB_WORKFLOW_REF=trunk_ref), receipt=receipt,
                                                    trunk={"actions/workflows/trunk.yml/runs": [self.trunk_run()]})
                self.assertTrue(reused, reason)
                self.assertIs(self.verdict.green_base, True)
                self.assertEqual([call for call in api.calls if call[0].startswith("actions/workflows/")], [
                    ("actions/workflows/trunk.yml/runs",
                     {"head_sha": self.fixture.base, "branch": "main", "status": "success", "per_page": 100}),
                    ("actions/workflows/ci.yml/runs", {"head_sha": self.fixture.merge, "event": "push", "per_page": 100}),
                    ("actions/workflows/ci.yml/runs", {"head_sha": self.fixture.head, "per_page": 100})])
        # Green runs of the receipts' workflow do not stand in for it.
        with patch.dict(os.environ, {"INPUT_WORKFLOW": "ci.yml", "INPUT_HISTORY_WORKFLOW": "trunk.yml"}):
            receipt = self.receipt()
            (reused, reason), api = self.verify(env=self.push_env(GITHUB_WORKFLOW_REF=trunk_ref), receipt=receipt,
                                                trunk={"actions/workflows/ci.yml/runs": [self.trunk_run()]})
        self.assertFalse(reused, reason)
        self.assertIs(self.verdict.green_base, False)
        self.assertIn(f"the scope's base {self.fixture.base} has no green run of trunk.yml", reason)
        self.assertEqual(len(api.calls), 1, "no pull request lookup on a red base")

    def test_without_history_workflow_the_receipts_workflow_holds_the_green_runs(self):
        for value in ("", " "):
            with self.subTest(value=value), patch.dict(os.environ, {"INPUT_HISTORY_WORKFLOW": value}):
                (reused, reason), _ = self.verify(trunk={"actions/workflows/ci.yml/runs": [self.trunk_run()]})
                self.assertTrue(reused, reason)
                (reused, reason), _ = self.verify(trunk={"actions/workflows/trunk.yml/runs": [self.trunk_run()]})
                self.assertFalse(reused, reason)
                self.assertIn("has no green run of ci.yml", reason)
        # A called workflow that names its own file: the green runs are its too.
        with patch.dict(os.environ, {"INPUT_WORKFLOW": "ci.yml"}):
            receipt = self.receipt()
            env = self.push_env(GITHUB_WORKFLOW_REF=f"{REPOSITORY}/.github/workflows/trunk.yml@refs/heads/main")
            (reused, reason), _ = self.verify(env=env, receipt=receipt,
                                              trunk={"actions/workflows/trunk.yml/runs": [self.trunk_run()]})
        self.assertFalse(reused, reason)
        self.assertIn("has no green run of ci.yml", reason)
        # No INPUT_HISTORY_WORKFLOW in the environment at all.
        with patch.dict(os.environ):
            del os.environ["INPUT_HISTORY_WORKFLOW"]
            (reused, reason), api = self.verify()
        self.assertTrue(reused, reason)
        self.assertEqual(api.calls[0][0], "actions/workflows/ci.yml/runs")

    def test_an_invalid_history_workflow_fails_the_step(self):
        for name in ("../trunk.yml", "trunk.txt", ".github/workflows/sub/trunk.yml", ".github/trunk.yml"):
            with self.subTest(name), patch.dict(os.environ, {"INPUT_HISTORY_WORKFLOW": name}), \
                    self.assertRaisesRegex(ValueError, "^history-workflow must be a file under .github/workflows: "):
                self.verify()

    def test_without_selections_the_parent_must_be_green(self):
        # A caller that passes no selections cannot show that the pull request
        # checked what a push measured from an older base needs, so base is
        # ignored and the merge's parent must be green.
        with patch.dict(os.environ, {"INPUT_SELECTIONS": "", "INPUT_BASE": "6" * 40}):
            (reused, reason), api = self.verify()
            self.assertTrue(reused, reason)
            self.assertIs(self.verdict.green_base, True)
            self.assertEqual(api.calls[0][1]["head_sha"], self.fixture.base, "the parent, not base")
            (reused, reason), _ = self.verify(trunk=[self.trunk_run(head_sha="6" * 40)])
            self.assertFalse(reused, reason)
            self.assertIn("(no selections given)", reason)

    def test_a_full_scope_needs_no_base(self):
        # The scope selected every job (no green run to measure from): each
        # job must have checked everything in the pull request too.
        with patch.dict(os.environ, {"INPUT_BASE": "", "INPUT_PARENT_SELECTIONS": json.dumps({"lint": "all", "test": "all"})}):
            (reused, reason), api = self.verify(trunk=[])
            self.assertTrue(reused, reason)
            self.assertIsNone(self.verdict.green_base)
            self.assertNotIn("success", [call[1].get("status") for call in api.calls], "no trunk lookup")
        with patch.dict(os.environ, {"INPUT_BASE": "", "INPUT_PARENT_SELECTIONS": json.dumps({"lint": "all", "test": ["a"]})}):
            (reused, reason), _ = self.verify(trunk=[])
            self.assertEqual(self.verdict.remaining, ["test"], reason)

    def test_unscoped_needs_every_job_of_the_run_to_pass(self):
        with patch.dict(os.environ, {"INPUT_REQUIRED": "", "INPUT_SELECTIONS": ""}):
            jobs = {41: [job("lint", "success"), job("test", "success"), job("accepted", "success")]}
            (reused, reason), api = self.verify(trunk=[], jobs=jobs)
            self.assertTrue(reused, reason)
            self.assertIsNone(self.verdict.green_base)
            self.assertNotIn("success", [call[1].get("status") for call in api.calls])
            (reused, reason), _ = self.verify(trunk=[])
            self.assertFalse(reused, reason)
            self.assertIn("image", reason)

    def test_a_job_is_reused_only_where_the_pull_request_checked_as_much(self):
        cases = {
            "same packages": ({"go": ["a", "b"]}, {"go": ["a", "b"]}, []),
            "fewer packages": ({"go": ["a", "b"]}, {"go": ["a"]}, []),
            "a package the pull request did not check": ({"go": ["b"]}, {"go": ["a", "b"]}, ["go"]),
            "the pull request checked everything": ({"go": "all"}, {"go": ["a", "c"]}, []),
            "the push needs everything": ({"go": ["a", "b"]}, {"go": "all"}, ["go"]),
            "the pull request's scope did not select it": ({}, {"go": ["a"]}, ["go"]),
            "no push selection for the job": ({"go": ["a"]}, {}, ["go"]),
        }
        jobs = {41: [job("go", "success")]}
        for name, (parent, needed, remaining) in cases.items():
            with self.subTest(name), patch.dict(os.environ, {"INPUT_REQUIRED": '["go"]', "INPUT_SELECTIONS": json.dumps(needed),
                                                             "INPUT_PARENT_SELECTIONS": json.dumps(parent)}):
                (reused, reason), _ = self.verify(jobs=jobs)
                self.assertEqual(self.verdict.remaining, remaining, reason)
                self.assertEqual(reused, not remaining)

    def test_a_reduced_run_the_scope_did_not_select_satisfies_nothing(self):
        # A workflow may run check lint-only on a pull request whose scope did
        # not select it: GitHub shows check passed, the parent's scope has no
        # selection for it.
        jobs = {41: [job("check", "success"), job("lint", "success")]}
        for needed in ("all", ["example.com/m/a"]):
            with self.subTest(needed=needed), patch.dict(os.environ, {
                    "INPUT_REQUIRED": '["check", "lint"]', "INPUT_SELECTIONS": json.dumps({"check": needed, "lint": "all"}),
                    "INPUT_PARENT_SELECTIONS": json.dumps({"lint": "all"})}):
                (reused, reason), _ = self.verify(jobs=jobs)
                self.assertFalse(reused, reason)
                self.assertEqual(self.verdict.remaining, ["check"])
        self.assertTrue(acceptance.covers(None, []), "an empty selection needs no evidence")

    def dispatch_receipt(self, ref="refs/heads/feature"):
        # A run dispatched on the pull request's branch checks out its head.
        return self.checked_out(self.fixture.head, lambda: acceptance.build_receipt(
            self.env("workflow_dispatch", {"ref": ref}, GITHUB_SHA=self.fixture.head, GITHUB_REF=ref)))

    def test_a_dispatched_validation_of_the_head_serves_its_merge(self):
        # A bot's pull request run cannot start, so the owner dispatches the
        # workflow on its branch; the branch contains main, so the merge has
        # the head's tree.
        self.assertEqual(git(self.repo, "rev-parse", self.fixture.head + "^{tree}"), self.fixture.tree)
        receipt = self.dispatch_receipt()
        self.assertEqual((receipt["event"], receipt["source"]["sha"]), ("workflow_dispatch", self.fixture.head))
        dispatched = self.run_record(event="workflow_dispatch", head_branch="feature", head_sha=self.fixture.head)
        # A dispatch runs every job in full: the push's selections need no comparison.
        with patch.dict(os.environ, {"INPUT_BASE": "6" * 40, "INPUT_SELECTIONS": json.dumps({"lint": ["a"], "test": "all"})}):
            (reused, reason), _ = self.verify(runs=[dispatched], receipt=receipt, trunk=[self.trunk_run(head_sha="6" * 40)])
        self.assertTrue(reused, reason)
        # The bot's pull request run ended in startup_failure before the dispatch.
        failed_start = self.run_record(id=40, conclusion="startup_failure", updated_at=iso(NOW - 1200), head_sha=self.fixture.head)
        (reused, reason), _ = self.verify(runs=[failed_start, dispatched], receipt=receipt)
        self.assertTrue(reused, reason)
        head_doc = self.commits[self.fixture.head]
        cases = {
            "the merge has another tree": ({**self.commits, self.fixture.head: {**head_doc, "tree": {"sha": "2" * 40}}},
                                           receipt, [dispatched]),
            "the dispatch names another commit": (self.commits, {**receipt, "source": {"sha": self.fixture.pull_merge}}, [dispatched]),
            "the receipt names another event": (self.commits, {**receipt, "event": "pull_request"}, [dispatched]),
            "a newer validation run failed": (self.commits, receipt, [dispatched, self.run_record(
                id=43, conclusion="failure", updated_at=iso(NOW - 60), head_sha=self.fixture.head)]),
        }
        for name, (commits, candidate, runs) in cases.items():
            with self.subTest(name):
                (reused, reason), _ = self.verify(runs=runs, receipt=candidate, commits=commits)
                self.assertFalse(reused, reason)

    def test_a_dispatch_records_only_a_branch_head(self):
        with self.assertRaises(ValueError):
            self.dispatch_receipt(ref="refs/tags/v1")
        with self.assertRaises(ValueError):
            # The checkout (the merge) is not the commit the run was dispatched on.
            acceptance.build_receipt(self.env("workflow_dispatch", {}, GITHUB_REF="refs/heads/feature",
                                              GITHUB_SHA=self.fixture.head))
        with self.assertRaises(ValueError):
            acceptance.build_receipt(self.env("schedule", {}))

    def staged_env(self, ref="refs/heads/release-merge/7", **extra):
        # The merge pushed to a branch of its own, where CI runs on it before it lands.
        payload = {"before": self.fixture.base, "repository": {"default_branch": "main"}}
        return self.env("push", payload, GITHUB_REF=ref, GITHUB_RUN_ID="40", **extra)

    def staged_run(self, **fields):
        return self.run_record(**{"id": 40, "event": "push", "head_branch": "release-merge/7", "head_sha": self.fixture.merge,
                                  "html_url": "https://github.com/owner/repo/actions/runs/40", **fields})

    def test_a_staged_push_of_the_merge_serves_its_landing(self):
        # main is checked out at the merge: the staged run checks out the very commit the push lands.
        receipt = acceptance.build_receipt(self.staged_env())
        self.assertEqual((receipt["event"], receipt["run_id"], receipt["source"]["sha"]), ("push", 40, self.fixture.merge))
        jobs = {**self.jobs, 40: [job("scope", "success"), job("lint", "success"), job("test", "success"), job("accepted", "success")]}
        commits = {**self.commits, self.fixture.merge: commit_document(self.repo, self.fixture.merge, iso(NOW - 750))}
        staged = self.staged_run()
        # Its scope measured from a green run on its own branch, or ran in full:
        # the push's selections need no comparison, as for a dispatch.
        with patch.dict(os.environ, {"INPUT_BASE": "6" * 40, "INPUT_SELECTIONS": json.dumps({"lint": ["a"], "test": "all"})}):
            (reused, reason), api = self.verify(runs=[staged], receipt=receipt, jobs=jobs, commits=commits,
                                                trunk=[self.trunk_run(head_sha="6" * 40)])
        self.assertTrue(reused, reason)
        self.assertIn("actions/runs/40", reason)
        self.assertEqual([call for call in api.calls if call[0] == "actions/workflows/ci.yml/runs" and "status" not in call[1]],
                         [("actions/workflows/ci.yml/runs", {"head_sha": self.fixture.merge, "event": "push", "per_page": 100})],
                         "no pull request lookup once the pushed commit has a staged run")
        # The same commit outranks a pull request run of its head, whatever that concluded.
        failed_pull = self.run_record(id=43, conclusion="failure", updated_at=iso(NOW - 60))
        (reused, reason), _ = self.verify(runs=[failed_pull, staged], receipt=receipt, jobs=jobs, commits=commits)
        self.assertTrue(reused, reason)
        unvalidated = f"no push of {self.fixture.merge} to another branch"
        cases = {
            "the staged run failed": ([self.staged_run(conclusion="failure")], receipt, "the latest validation run did not pass"),
            "a newer staged run failed": ([staged, self.staged_run(id=44, conclusion="failure", updated_at=iso(NOW - 60))], receipt,
                                          "the latest validation run did not pass"),
            "the receipt names another commit": ([staged], {**receipt, "source": {"sha": self.fixture.pull_merge}},
                                                 f"the staged run checked {self.fixture.pull_merge}"),
            "the receipt names another event": ([staged], {**receipt, "event": "pull_request"}, "(event)"),
            "the push's own run on the default branch": ([self.staged_run(head_branch="main")], receipt, unvalidated),
            "a run with no branch": ([self.staged_run(head_branch=None)], receipt, unvalidated),
            "a fork's push": ([self.staged_run(head_repository={"full_name": "someone/repo"})], receipt, unvalidated),
            "this run": ([self.staged_run(id=42)], receipt, unvalidated),
        }
        for name, (runs, candidate, why) in cases.items():
            with self.subTest(name):
                (reused, reason), _ = self.verify(runs=runs, receipt=candidate, jobs=jobs, commits=commits)
                self.assertFalse(reused, reason)
                self.assertIn(why, reason)
                self.assertIsNone(self.verdict.remaining, "every required job runs")

    def test_a_push_records_only_off_the_default_branch(self):
        cases = {
            "the default branch": self.push_env(),
            "a tag": self.staged_env(ref="refs/tags/v1"),
            # The checkout (the merge) is not the commit the run was pushed.
            "another commit than the event's": self.staged_env(GITHUB_SHA=self.fixture.head),
        }
        for name, env in cases.items():
            with self.subTest(name), self.assertRaises(ValueError):
                acceptance.build_receipt(env)

    def test_single_parent_push_runs_every_check(self):
        receipt = self.receipt()
        git(self.repo, "commit", "-q", "--allow-empty", "-m", "direct")
        sha = git(self.repo, "rev-parse", "HEAD")
        (reused, reason), _ = self.verify(env=self.push_env(GITHUB_SHA=sha, before=self.fixture.merge), receipt=receipt)
        self.assertFalse(reused)
        self.assertIn("single merge commit", reason)

    def test_lookup_errors_run_every_check(self):
        class Broken:
            def get(self, path, **query):
                raise OSError("connection refused")

        reused, reason, green_base, remaining = acceptance.verify(self.push_env(), api=Broken(),
                                                                    receipts=lambda run, name: None, now=lambda: NOW)
        self.assertIsNone(remaining, "every required job runs")
        self.assertFalse(reused)
        self.assertIsNone(green_base)
        self.assertIn("connection refused", reason)

    def test_receipt_archive_holds_exactly_the_receipt(self):
        asked = []

        class Store:
            def manifest(self, name, run_id, attempt):
                asked.append((name, run_id, attempt))
                return {"name": "acceptance", "key": "k", "size": 1, "sha256": "x"} if name == "acceptance" else None

        def fetch(files):
            def write(store, item, archive, max_bytes):
                buffer = io.BytesIO()
                with zipfile.ZipFile(buffer, "w") as bundle:
                    for name, content in files.items():
                        bundle.writestr(name, content)
                archive.write_bytes(buffer.getvalue())
            return write

        run = self.run_record()
        with patch.object(acceptance.artifact, "fetch", fetch({"acceptance.json": '{"version": 2}'})):
            self.assertEqual(acceptance.fetch_receipt(run, "acceptance", Store()), {"version": 2})
            self.assertIsNone(acceptance.fetch_receipt(run, "other", Store()))
        final = (str(run["id"]), str(run["run_attempt"]))
        self.assertEqual(asked, [("acceptance", *final), ("other", *final)], "the receipt of the run's final attempt, by name")
        with patch.object(acceptance.artifact, "fetch", fetch({"acceptance.json": "{}", "extra": "x"})), \
                self.assertRaises(ValueError):
            acceptance.fetch_receipt(run, "acceptance", Store())


class MovedBaseTests(Harness):
    """Another merge (c.txt) landed on main while the pull request's run checked the head merged into base.

    The push lands the head merged into that later commit, so its tree is not
    the one the run checked; the scope rebuilt the run's merge (tested).
    """

    def setUp(self):
        super().setUp()
        repo = self.repo
        git(repo, "checkout", "-q", "-b", "trunk", self.fixture.base)
        (repo / "c.txt").write_text("landed first\n")
        git(repo, "add", "c.txt")
        git(repo, "commit", "-q", "-m", "another merge")
        self.before = git(repo, "rev-parse", "HEAD")
        git(repo, "merge", "-q", "--no-ff", "-m", "merge", "feature")
        self.landed = git(repo, "rev-parse", "HEAD")
        git(repo, "checkout", "-q", "main")
        self.tested = {"run": 41, "base": self.fixture.base, "tree": self.fixture.tree}
        self.receipt_of_run = self.receipt()
        patcher = patch.dict(os.environ, {"INPUT_TESTED": json.dumps(self.tested), "INPUT_TESTED_SELECTIONS": "{}",
                                          "INPUT_TESTED_PARENT_SELECTIONS": json.dumps({"lint": "all", "test": "all"})})
        patcher.start()
        self.addCleanup(patcher.stop)

    def verify_landed(self, **case):
        env = self.push_env(before=self.before, GITHUB_SHA=self.landed)
        return self.checked_out(self.landed, lambda: self.verify(env=env, receipt=self.receipt_of_run, **case))

    def test_the_jobs_the_commits_since_left_alone_are_reused(self):
        (reused, reason), _ = self.verify_landed()
        self.assertTrue(reused, reason)
        self.assertIn("which checked the merge into " + self.fixture.base, reason)
        self.assertEqual(self.verdict.remaining, [])

    def test_the_scope_input_supplies_the_rebuilt_merge(self):
        separate, _ = self.verify_landed()
        with patch.dict(os.environ, self.through_scope()):
            self.assertEqual(os.environ["INPUT_TESTED"], "")
            together, _ = self.verify_landed()
        self.assertEqual(together, separate)
        self.assertTrue(together[0], together[1])
        self.assertIn("which checked the merge into " + self.fixture.base, together[1])
        with patch.dict(os.environ, self.through_scope(**{"tested-selections": ""})), self.assertRaises(ValueError):
            self.verify_landed()

    def test_a_job_whose_inputs_differ_runs(self):
        cases = {
            "the commits since reach it": ({"test": "all"}, {"lint": "all", "test": "all"}, ["test"]),
            "they reach a package the push needs": ({"test": ["example.com/m/a"]}, {"lint": "all", "test": "all"}, ["test"]),
            "they reach packages without saying which": ({"test": []}, {"lint": "all", "test": "all"}, ["test"]),
            "the run checked less than the push needs": ({}, {"lint": "all", "test": ["example.com/m/a"]}, ["test"]),
            "the run's scope did not select it": ({}, {"lint": "all"}, ["test"]),
        }
        for name, (differs, since_base, remaining) in cases.items():
            with self.subTest(name), patch.dict(os.environ, {"INPUT_TESTED_SELECTIONS": json.dumps(differs),
                                                             "INPUT_TESTED_PARENT_SELECTIONS": json.dumps(since_base)}):
                (reused, reason), _ = self.verify_landed()
                self.assertFalse(reused, reason)
                self.assertEqual(self.verdict.remaining, remaining, reason)

    def test_packages_the_commits_since_reached_need_not_have_been_rechecked(self):
        # The push needs a and b; the commits since touched only c.
        needed = {"lint": "all", "test": ["example.com/m/a", "example.com/m/b"]}
        cases = {
            "the run checked a and b": ({"lint": "all", "test": ["example.com/m/a", "example.com/m/b", "example.com/m/c"]}, []),
            "the run checked only a": ({"lint": "all", "test": ["example.com/m/a", "example.com/m/c"]}, ["test"]),
        }
        for name, (since_base, remaining) in cases.items():
            with self.subTest(name), patch.dict(os.environ, {"INPUT_SELECTIONS": json.dumps(needed),
                                                             "INPUT_TESTED_SELECTIONS": json.dumps({"test": ["example.com/m/c"]}),
                                                             "INPUT_TESTED_PARENT_SELECTIONS": json.dumps(since_base)}):
                (reused, reason), _ = self.verify_landed()
                self.assertEqual(self.verdict.remaining, remaining, reason)
                self.assertEqual(reused, not remaining)
        self.assertTrue(acceptance.untouched(None, "all"))
        self.assertFalse(acceptance.untouched(["example.com/m/c"], "all"), "a push needing every package needs c")

    def test_the_receipt_must_name_the_merge_the_scope_rebuilt(self):
        doc = self.commits[self.fixture.pull_merge]
        cases = {
            "no rebuild": ({"INPUT_TESTED": "", "INPUT_TESTED_SELECTIONS": "", "INPUT_TESTED_PARENT_SELECTIONS": ""}, None,
                           "not into this push's parent"),
            "a rebuild for another run": ({"INPUT_TESTED": json.dumps({**self.tested, "run": 40})}, None, "for run 40"),
            "a rebuild into another base": ({"INPUT_TESTED": json.dumps({**self.tested, "base": "6" * 40})}, None,
                                            "rebuilt the merge into 6666"),
            "another tree than the rebuild": ({}, {**doc, "tree": {"sha": "8" * 40}}, "is not the merge"),
            "created after the run started": ({}, {**doc, "committer": {**doc["committer"], "date": iso(NOW - 680)}},
                                              "after its run started"),
            "an unscoped caller": ({"INPUT_REQUIRED": "", "INPUT_SELECTIONS": ""}, None, "not into this push's parent"),
        }
        for name, (inputs, document, mentioned) in cases.items():
            commits = self.commits if document is None else {**self.commits, self.fixture.pull_merge: document}
            with self.subTest(name), patch.dict(os.environ, inputs):
                (reused, reason), _ = self.verify_landed(commits=commits)
                self.assertFalse(reused, reason)
                self.assertIn(mentioned, reason)
                self.assertIsNone(self.verdict.remaining, "every required job runs")

    def test_tested_needs_its_selections(self):
        for name in ("INPUT_TESTED_SELECTIONS", "INPUT_TESTED_PARENT_SELECTIONS"):
            with self.subTest(name), patch.dict(os.environ, {name: ""}), self.assertRaises(ValueError):
                self.verify_landed()


class NamedJobTests(Harness):
    """Jobs with display names and matrices: GitHub shows those names, not the job IDs."""

    workflow = CI.replace("  lint:\n", "  lint:\n    name: Lint\n").replace(
        "  test:\n", "  test:\n    name: \"test (go ${{ matrix.go }})\"\n")

    def setUp(self):
        super().setUp()
        self.jobs = {41: [job("scope", "success"), job("Lint", "success"), job("test (go 1.26)", "success"),
                          job("test (go 1.25)", "success"), job("image", "skipped"), job("accepted", "success")]}

    def test_display_names_map_to_their_jobs(self):
        (reused, reason), _ = self.verify()
        self.assertTrue(reused, reason)
        jobs = {41: [job("Lint", "success"), job("test (go 1.26)", "success"), job("test (go 1.25)", "failure")]}
        (reused, reason), _ = self.verify(jobs=jobs)
        self.assertEqual(self.verdict.remaining, ["test"], reason)
        # The job ID is not its display name.
        (reused, reason), _ = self.verify(jobs={41: [job("lint", "success"), job("test (go 1.26)", "success")]})
        self.assertEqual(self.verdict.remaining, ["lint"], reason)

    def test_names_two_jobs_could_show_are_evidence_for_neither(self):
        # A name the outline cannot read could be any job's.
        (self.repo / WORKFLOW).write_text(self.workflow.replace("  image:\n", "  image:\n    name: ${{ matrix.name }}\n"))
        (reused, reason), _ = self.verify()
        self.assertFalse(reused, reason)
        self.assertEqual(self.verdict.remaining, ["lint", "test"])
        self.assertIn("job names the run cannot tell apart", reason)

    def test_a_workflow_not_read_whole_is_evidence_for_none_of_its_jobs(self):
        hidden = "  ? hidden\n  : runs-on: ubuntu-latest\n"
        cases = {
            # A job behind an explicit key is one the outline does not list.
            "a job the outline does not list": self.workflow + hidden,
            "no job the outline lists": "on:\n  pull_request:\n  push:\njobs:\n" + hidden,
            "a second document": self.workflow + "---\njobs:\n  other:\n    runs-on: ubuntu-latest\n",
            "jobs a merge key may hold": self.workflow + "  <<: *more\n",
            # Read as a line break, it would leave a file of two more jobs that is read whole.
            "a carriage return alone, read as it is written": self.workflow + "  last: # a comment\r  hidden:\n    runs-on: ubuntu-latest\n",
        }
        for name, text in cases.items():
            with self.subTest(name):
                (self.repo / WORKFLOW).write_text(text)
                (reused, reason), api = self.verify()
                self.assertFalse(reused, reason)
                self.assertIsNone(self.verdict.remaining)
                self.assertEqual(reason, "ci.yml is not read whole (see Job names in docs/acceptance.md), so no run of it is "
                                         "evidence for its jobs: nothing is reused")
                self.assertEqual(api.calls, [], "decided from the checkout")


PIPELINE = """on: push
jobs:
  release:
    runs-on: ubuntu-latest
  ci:
    uses: ./.github/workflows/ci.yml
  publish:
    runs-on: ubuntu-latest
"""


class HistoryJobsTests(Harness):
    """trunk.yml runs on every push to main: it tags, calls ci.yml as ci, and publishes."""

    def setUp(self):
        super().setUp()
        (self.repo / ".github" / "workflows" / "trunk.yml").write_text(PIPELINE)
        patcher = patch.dict(os.environ, {"INPUT_HISTORY_WORKFLOW": "trunk.yml", "INPUT_HISTORY_JOBS": "ci\n"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def judge(self, run, jobs):
        trunk = {"actions/workflows/trunk.yml/runs": [self.trunk_run(**run)]}
        return self.verify(trunk=trunk, jobs={**self.jobs, 30: [job(name, conclusion) for name, conclusion in jobs]})

    def test_a_history_workflow_not_read_whole_has_no_green_run(self):
        (self.repo / ".github" / "workflows" / "trunk.yml").write_text(PIPELINE + "  ? hidden\n  : runs-on: ubuntu-latest\n")
        (reused, reason), api = self.judge({}, [("ci / lint", "success"), ("ci / test (go 1.25)", "success")])
        self.assertFalse(reused, reason)
        self.assertIsNone(self.verdict.green_base)
        self.assertEqual(reason, "trunk.yml is not read whole (see Job names in docs/acceptance.md), so no run of it is "
                                 "evidence for its jobs: nothing is reused")
        self.assertEqual(api.calls, [])
        # An ID the outline does not list may be the hidden job's: it is not refused.
        with patch.dict(os.environ, {"INPUT_HISTORY_JOBS": "ci\nhidden\n"}):
            (reused, unlisted), _ = self.judge({}, [])
        self.assertFalse(reused)
        self.assertEqual(unlisted, reason)
        # Nor is one refused that a carriage return alone, read as a line break, would leave undefined.
        (self.repo / ".github" / "workflows" / "trunk.yml").write_text(PIPELINE + "  last: # a comment\r  other:\n    runs-on: x\n")
        with patch.dict(os.environ, {"INPUT_HISTORY_JOBS": "ci\nmissing\n"}):
            (reused, unlisted), _ = self.judge({}, [])
        self.assertFalse(reused)
        self.assertEqual(unlisted, reason)
        (self.repo / ".github" / "workflows" / "trunk.yml").write_text(PIPELINE + "  ? hidden\n  : runs-on: ubuntu-latest\n")
        # Without history-jobs a run of it is green by its conclusion, whatever the file holds.
        with patch.dict(os.environ, {"INPUT_HISTORY_JOBS": ""}):
            (reused, reason), _ = self.judge({}, [])
        self.assertTrue(reused, reason)

    def test_a_history_run_is_green_by_its_named_jobs(self):
        cases = [
            ("a run failed or cancelled by a job outside the named IDs while they passed", {"conclusion": "cancelled"},
             [("release", "success"), ("ci / lint", "success"), ("ci / test (go 1.26)", "success"),
              ("ci / test (go 1.25)", "success"), ("ci / image", "skipped"), ("publish", "failure")], True),
            ("a named job that failed", {"conclusion": "failure"},
             [("release", "success"), ("ci / lint", "success"), ("ci / test (go 1.25)", "failure")], False),
            ("a named job that was cancelled", {"conclusion": "cancelled"},
             [("ci / lint", "success"), ("ci / test (go 1.25)", "cancelled")], False),
            ("a named caller job that was skipped, so none of its called jobs ran", {},
             [("release", "success"), ("ci", "skipped"), ("publish", "success")], False),
            ("a rerun attempt that passed, the run still failed by its publish", {"conclusion": "failure", "run_attempt": 2},
             [("ci / lint", "success"), ("ci / test (go 1.25)", "success"), ("publish", "failure")], True),
            ("a run still in progress", {"status": "in_progress", "conclusion": None}, [("ci / lint", "success")], False),
        ]
        for name, run, jobs, green in cases:
            with self.subTest(name):
                (reused, reason), api = self.judge(run, jobs)
                self.assertIs(self.verdict.green_base, green, reason)
                self.assertEqual(reused, green, reason)
                self.assertEqual(api.calls[0], ("actions/workflows/trunk.yml/runs",
                                                {"head_sha": self.fixture.base, "branch": "main", "status": "completed",
                                                 "per_page": 100}))
                listed = [call for call in api.calls if call[0] == "actions/runs/30/jobs"]
                expected = [] if run.get("status") == "in_progress" else \
                    [("actions/runs/30/jobs", {"filter": "latest", "per_page": 100, "page": 1})]
                self.assertEqual(listed, expected)
                if not green:
                    self.assertIn("has no green run of trunk.yml that passed ci", reason)

    def test_an_id_the_history_workflow_does_not_define_fails_the_step(self):
        for event in ("push", "pull_request"):
            with self.subTest(event), patch.dict(os.environ, {"INPUT_HISTORY_JOBS": "ci\ntest\n"}), \
                    self.assertRaisesRegex(ValueError, "^history-jobs names IDs trunk.yml does not define: test$"):
                self.verify(env=self.push_env() if event == "push" else self.pull_env())
        # Without history-workflow the IDs are the receipts' workflow's.
        with patch.dict(os.environ, {"INPUT_HISTORY_WORKFLOW": "", "INPUT_HISTORY_JOBS": "release"}), \
                self.assertRaisesRegex(ValueError, "^history-jobs names IDs ci.yml does not define: release$"):
            self.verify()
        with patch.dict(os.environ, {"INPUT_HISTORY_JOBS": "ci, publish"}), \
                self.assertRaisesRegex(ValueError, "^history-jobs must name job IDs, one per line: ci, publish$"):
            self.verify()

    def test_a_jobs_listing_github_does_not_answer_reuses_nothing(self):
        class NoJobs(FakeAPI):
            def get(self, path, **query):
                if path == "actions/runs/30/jobs":
                    self.calls.append((path, query))
                    raise urllib.error.HTTPError(path, 502, "Bad Gateway", {}, io.BytesIO(b""))
                return super().get(path, **query)

        api = NoJobs([self.run_record()], {"actions/workflows/trunk.yml/runs": [self.trunk_run(conclusion="failure")]},
                     self.commits, self.jobs)
        verdict = acceptance.verify(self.push_env(), api=api, receipts=lambda run, name: self.receipt(), now=lambda: NOW)
        self.assertFalse(verdict.reused, verdict.reason)
        self.assertIn("acceptance evidence unavailable (HTTPError: HTTP Error 502: Bad Gateway)", verdict.reason)


class ActionTests(unittest.TestCase):
    def test_the_step_receives_every_input(self):
        text = (Path(__file__).parents[1] / "acceptance" / "action.yml").read_text()
        inputs = re.findall(r"^  ([a-z-]+):\n    description:", text.split("\ninputs:\n", 1)[1].split("\noutputs:\n", 1)[0], re.M)
        self.assertIn("history-workflow", inputs)
        # path is the step's directory and token its GITHUB_TOKEN; every other
        # input reaches lib/acceptance.py as the INPUT_ variable it reads.
        self.assertIn("      working-directory: ${{ inputs.path }}\n", text)
        self.assertIn("        GITHUB_TOKEN: ${{ inputs.token }}\n", text)
        for name in inputs:
            if name not in ("path", "token"):
                with self.subTest(name):
                    self.assertIn(f"        INPUT_{name.replace('-', '_').upper()}: ${{{{ inputs.{name} }}}}\n", text)


class WorkflowOutlineTests(unittest.TestCase):
    # test/fixtures/job-names.json states the job-name rules once, for these
    # readers and for lib/scope.cjs and lib/history.cjs.
    JOB_NAMES = json.loads((Path(__file__).parent / "fixtures" / "job-names.json").read_text(encoding="utf-8"))

    @staticmethod
    def pattern(document):
        import workflow_outline
        return workflow_outline.NamePattern(**document)

    @staticmethod
    def document(pattern):
        if pattern.unknown:
            return {"unknown": True}
        return {"literal": pattern.literal} if pattern.literal is not None else {"prefix": pattern.prefix}

    def test_job_names(self):
        import workflow_outline
        for case in self.JOB_NAMES["workflows"]:
            for ending in ("\n", "\r\n"):
                with self.subTest(case["name"], ending=ending):
                    patterns = workflow_outline.job_name_patterns(ending.join(case["workflow"]) + ending)
                    read = {job: self.document(p) for job, p in patterns.items()}
                    self.assertEqual(read, case["patterns"])
                    self.assertEqual(list(read), list(case["patterns"]), "in the workflow's order")

    def test_shown_names(self):
        for case in self.JOB_NAMES["shows"]:
            pattern = self.pattern(case["pattern"])
            with self.subTest(case["pattern"]):
                self.assertEqual([name for name in case["shown"] if not pattern.matches(name)], [])
                self.assertEqual([name for name in case["other"] if pattern.matches(name)], [])

    def test_job_results(self):
        for case in self.JOB_NAMES["results"]:
            with self.subTest(case["name"]):
                patterns = {job: self.pattern(document) for job, document in case["patterns"].items()}
                passed, ambiguous = acceptance.job_results(case["jobs"], patterns)
                self.assertEqual(passed, case["passed"])
                self.assertEqual(sorted(ambiguous), case["ambiguous"])


if __name__ == "__main__":
    unittest.main()


def tool(name):
    try:
        subprocess.run([name, "version" if name == "go" else "--version"], check=True, capture_output=True, timeout=30)
        return True
    except (OSError, subprocess.SubprocessError):
        return False


@unittest.skipUnless((tool("go") and tool("node")) or os.environ.get("GITHUB_ACTIONS"), "needs go and node")
class ScopeAcceptanceScenario(unittest.TestCase):
    """The scope action and verify together over real history.

    Push X fails, so the last green run G stays before it. A pull request
    based on X merges as M. Its scoped run checked what X..M touches; the
    push of M is measured from G, so it needs what G..M touches, and the
    push's scope measures X..M again for comparison.
    """

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.repo = self.root / "repo"
        self.repo.mkdir()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), self.handler())
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.api = f"http://127.0.0.1:{server.server_address[1]}"

    def handler(self):
        scenario = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                url = urllib.parse.urlsplit(self.path)
                route = getattr(scenario, "routes", {}).get(url.path)
                if callable(route):
                    route = route(dict(urllib.parse.parse_qsl(url.query)))
                body = json.dumps(route if route is not None else {"workflow_runs": [{
                    "id": 30, "conclusion": "success", "head_branch": "main", "event": "push", "head_sha": scenario.green,
                    "head_repository": {"full_name": REPOSITORY}, "html_url": "https://github.com/owner/repo/actions/runs/30"}]})
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body.encode())

            def log_message(self, *args):
                pass

        return Handler

    def write(self, files):
        for name, content in files.items():
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        git(self.repo, "add", ".")

    def history(self, x_change):
        git(self.repo, "init", "-q", "-b", "main")
        self.write({"go.mod": "module example.com/m\n\ngo 1.22\n", "state/state.go": "package state\n",
                    "media/media.go": "package media\n", "app/app.go": 'package app\n\nimport _ "example.com/m/media"\n',
                    ".github/workflows/ci.yml": "on: push\njobs:\n  scope:\n  go:\n"})
        git(self.repo, "commit", "-q", "-m", "G")
        self.green = git(self.repo, "rev-parse", "HEAD")
        self.write(x_change)
        git(self.repo, "commit", "-q", "-m", "X, whose push run failed")
        self.x = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", "-q", "-b", "feature")
        self.write({"media/media.go": "package media\n\nconst Y = 1\n"})
        git(self.repo, "commit", "-q", "-m", "Y")
        self.y = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", "-q", "main")
        git(self.repo, "merge", "-q", "--no-ff", "-m", "merge", "feature")
        self.merge = git(self.repo, "rev-parse", "HEAD")

    def scope(self, event, payload):
        event_path = self.root / (event + ".json")
        event_path.write_text(json.dumps(payload))
        output = self.root / (event + ".out")
        env = {"PATH": os.environ["PATH"], "HOME": os.environ.get("HOME", str(self.root)), "GOFLAGS": "", "GOPROXY": "off",
               "GOTOOLCHAIN": "local", "GOCACHE": os.environ.get("GOCACHE") or str(self.root / "gocache"),
               "GOPATH": os.environ.get("GOPATH") or str(self.root / "gopath"),
               "GITHUB_API_URL": self.api, "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_WORKFLOW_REF": f"{REPOSITORY}/{WORKFLOW}@refs/heads/main",
               "GITHUB_RUN_ID": "42", "GITHUB_EVENT_NAME": event, "GITHUB_EVENT_PATH": str(event_path),
               "GITHUB_REF": "refs/heads/main", "GITHUB_WORKSPACE": str(self.repo), "GITHUB_OUTPUT": str(output),
               "RUNNER_TEMP": str(self.root), "INPUT_JOBS": json.dumps({"go": {"go": ["./..."]}}), "INPUT_SHARED": "",
               "INPUT_FULL": "false", "INPUT_FULL-LABEL": "full-ci", "INPUT_LOOKBACK": "20", "INPUT_GO-DIRECTORY": ".",
               "INPUT_GO-IGNORE": ".github/**", "INPUT_TOKEN": "tok"}
        subprocess.run(["node", str(LIB.parent / "scope" / "index.cjs")], cwd=self.repo, env=env, check=True,
                       capture_output=True, timeout=120)
        lines = output.read_text().split("\n")
        outputs, index = {}, 0
        while index < len(lines):
            if "<<" in lines[index]:
                name, delimiter = lines[index].split("<<", 1)
                end = lines.index(delimiter, index + 1)
                outputs[name] = "\n".join(lines[index + 1:end])
                index = end
            index += 1
        # The file holds every other output, as the step wrote it.
        self.assertEqual(json.loads(Path(outputs["outputs-file"]).read_text()),
                         {name: value for name, value in outputs.items() if name != "outputs-file"})
        return outputs

    def verdict(self):
        pull = self.scope("pull_request", {"pull_request": {"head": {"sha": self.y}, "base": {"sha": self.x}, "labels": []}})
        push = self.scope("push", {})
        self.assertEqual((pull["base"], push["base"]), (self.x, self.green))
        # The push's scope measures the pull request's change itself.
        self.assertEqual(json.loads(push["parent-selections"]), json.loads(pull["selections"]))
        self.assertEqual(Path(push["parent-files"]).read_text(), Path(pull["files"]).read_text())
        common = {"GITHUB_REPOSITORY": REPOSITORY, "GITHUB_WORKFLOW_REF": f"{REPOSITORY}/{WORKFLOW}@refs/heads/main",
                  "GITHUB_SHA": self.merge, "GITHUB_RUN_ATTEMPT": "1", "RUNNER_TEMP": str(self.root)}
        pull_event = self.root / "pull.json"
        pull_event.write_text(json.dumps({"pull_request": {"head": {"repo": {"full_name": REPOSITORY}, "sha": self.y},
                                                           "base": {"repo": {"full_name": REPOSITORY}}}}))
        push_event = self.root / "push.json"
        push_event.write_text(json.dumps({"before": self.x, "repository": {"default_branch": "main"}}))
        cwd = os.getcwd()
        os.chdir(self.repo)
        self.addCleanup(os.chdir, cwd)
        with patch.dict(os.environ, {"INPUT_RESULTS": json.dumps({"go": {"result": "success"}}), "INPUT_WORKFLOW": "",
                                     "INPUT_NAME": "", "INPUT_VARIABLES": "{}"}):
            receipt = acceptance.build_receipt({**common, "GITHUB_EVENT_NAME": "pull_request", "GITHUB_EVENT_PATH": str(pull_event),
                                                "GITHUB_RUN_ID": "41", "GITHUB_REF": "refs/pull/7/merge"})
        run = {"id": 41, "run_attempt": 1, "head_sha": self.y, "event": "pull_request", "status": "completed",
               "conclusion": "success", "created_at": iso(NOW - 690), "updated_at": iso(NOW - 600),
               "repository": {"full_name": REPOSITORY}, "head_repository": {"full_name": REPOSITORY}}
        trunk = [{"id": 30, "head_sha": self.green, "head_branch": "main", "event": "push", "conclusion": "success",
                  "repository": {"full_name": REPOSITORY}}]
        api = FakeAPI([run], trunk, {self.merge: commit_document(self.repo, self.merge, iso(NOW - 700))},
                      {41: [job("scope", "success"), job("go", "success")]})
        with patch.dict(os.environ, {"INPUT_SCOPE": push["outputs-file"], "INPUT_MAX_AGE_HOURS": "",
                                     "INPUT_WORKFLOW": "", "INPUT_NAME": "", "INPUT_VARIABLES": "{}"}):
            return acceptance.verify({**common, "GITHUB_EVENT_NAME": "push", "GITHUB_EVENT_PATH": str(push_event),
                                      "GITHUB_RUN_ID": "42", "GITHUB_REF": "refs/heads/main"},
                                     api=api, receipts=lambda run, name: receipt, now=lambda: NOW), pull

    def test_a_red_commit_the_pull_request_did_not_check_is_not_reused(self):
        # X broke state; the pull request touches only media.
        self.history({"state/state.go": "package state\n\nconst X = 1\n"})
        verdict, pull = self.verdict()
        self.assertEqual(json.loads(pull["selections"]), {"go": ["example.com/m/app", "example.com/m/media"]})
        self.assertFalse(verdict.reused, verdict.reason)
        self.assertEqual(verdict.remaining, ["go"])

    def test_extra_commits_the_pull_request_covered_are_reused(self):
        # X touched only media, which the pull request's run checked too.
        self.history({"media/extra.go": "package media\n\nconst X = 1\n"})
        verdict, _ = self.verdict()
        self.assertTrue(verdict.reused, verdict.reason)
        self.assertEqual(verdict.remaining, [])

    def moved(self, z_change):
        """The pull request (Y, on media) ran on G; then Z landed on main, green, and Y merged onto it as M.

        The run checked G merged with Y, M0, GitHub's test merge; the push
        lands M, whose tree differs by Z.
        """
        git(self.repo, "init", "-q", "-b", "main")
        self.write({"go.mod": "module example.com/m\n\ngo 1.22\n", "state/state.go": "package state\n",
                    "media/media.go": "package media\n", "app/app.go": 'package app\n\nimport _ "example.com/m/media"\n',
                    ".github/workflows/ci.yml": "on: push\njobs:\n  scope:\n  go:\n"})
        git(self.repo, "commit", "-q", "-m", "G")
        g = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", "-q", "-b", "feature")
        self.write({"media/media.go": "package media\n\nconst Y = 1\n"})
        git(self.repo, "commit", "-q", "-m", "Y")
        y = git(self.repo, "rev-parse", "HEAD")
        tested_tree = git(self.repo, "merge-tree", "--write-tree", g, y)
        m0 = git(self.repo, "commit-tree", tested_tree, "-p", g, "-p", y, "-m", "test merge")
        git(self.repo, "checkout", "-q", "main")
        self.write(z_change)
        git(self.repo, "commit", "-q", "-m", "Z")
        z = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "merge", "-q", "--no-ff", "-m", "merge", "feature")
        merge = git(self.repo, "rev-parse", "HEAD")
        self.green = z
        dates = {g: iso(NOW - 1000), z: iso(NOW - 100)}
        run = {"id": 41, "run_attempt": 1, "head_sha": y, "event": "pull_request", "status": "completed",
               "conclusion": "success", "created_at": iso(NOW - 690), "updated_at": iso(NOW - 600),
               "repository": {"full_name": REPOSITORY}, "head_repository": {"full_name": REPOSITORY}}
        green_run = {"id": 30, "conclusion": "success", "head_branch": "main", "event": "push", "head_sha": z,
                     "head_repository": {"full_name": REPOSITORY}, "html_url": "https://github.com/owner/repo/actions/runs/30"}
        self.routes = {
            "/repos/owner/repo/actions/workflows/ci.yml/runs":
                lambda query: {"workflow_runs": [run] if query.get("head_sha") == y else [green_run]},
            **{f"/repos/owner/repo/git/commits/{sha}": commit_document(self.repo, sha, date) for sha, date in dates.items()},
            f"/repos/owner/repo/compare/{g}...{y}": {"merge_base_commit": {"sha": g}}}
        push = self.scope("push", {})
        self.assertEqual(json.loads(push["tested"]), {"run": 41, "base": g, "tree": tested_tree})
        git(self.repo, "checkout", "-q", m0)
        pull_event = self.root / "pull.json"
        pull_event.write_text(json.dumps({"pull_request": {"head": {"repo": {"full_name": REPOSITORY}, "sha": y},
                                                           "base": {"repo": {"full_name": REPOSITORY}}}}))
        common = {"GITHUB_REPOSITORY": REPOSITORY, "GITHUB_WORKFLOW_REF": f"{REPOSITORY}/{WORKFLOW}@refs/heads/main",
                  "GITHUB_RUN_ATTEMPT": "1", "RUNNER_TEMP": str(self.root)}
        cwd = os.getcwd()
        os.chdir(self.repo)
        self.addCleanup(os.chdir, cwd)
        with patch.dict(os.environ, {"INPUT_RESULTS": json.dumps({"go": {"result": "success"}}), "INPUT_WORKFLOW": "",
                                     "INPUT_NAME": "", "INPUT_VARIABLES": "{}"}):
            receipt = acceptance.build_receipt({**common, "GITHUB_SHA": m0, "GITHUB_EVENT_NAME": "pull_request",
                                                "GITHUB_EVENT_PATH": str(pull_event), "GITHUB_RUN_ID": "41",
                                                "GITHUB_REF": "refs/pull/7/merge"})
        git(self.repo, "checkout", "-q", "main")
        push_event = self.root / "push.json"
        push_event.write_text(json.dumps({"before": z, "repository": {"default_branch": "main"}}))
        api = FakeAPI([run], [green_run | {"repository": {"full_name": REPOSITORY}}],
                      {m0: commit_document(self.repo, m0, iso(NOW - 692))}, {41: [job("scope", "success"), job("go", "success")]})
        inputs = {"INPUT_SCOPE": push["outputs-file"], "INPUT_MAX_AGE_HOURS": "",
                  "INPUT_WORKFLOW": "", "INPUT_NAME": "", "INPUT_VARIABLES": "{}"}
        with patch.dict(os.environ, inputs):
            verdict = acceptance.verify({**common, "GITHUB_SHA": merge, "GITHUB_EVENT_NAME": "push",
                                         "GITHUB_EVENT_PATH": str(push_event), "GITHUB_RUN_ID": "42", "GITHUB_REF": "refs/heads/main"},
                                        api=api, receipts=lambda run, name: receipt, now=lambda: NOW)
        return verdict, push

    def test_a_commit_that_landed_first_elsewhere_leaves_the_run_reusable(self):
        # Z touched state, which neither app nor media reads.
        verdict, push = self.moved({"state/state.go": "package state\n\nconst Z = 1\n"})
        self.assertEqual(json.loads(push["selections"]), {"go": ["example.com/m/app", "example.com/m/media"]})
        self.assertEqual(json.loads(push["tested-selections"]), {"go": ["example.com/m/state"]})
        self.assertTrue(verdict.reused, verdict.reason)
        self.assertEqual(verdict.remaining, [])

    def test_a_commit_that_landed_first_in_what_the_push_needs_runs_it(self):
        # Z touched media, which the push needs and the run checked without Z.
        verdict, push = self.moved({"media/extra.go": "package media\n\nconst Z = 1\n"})
        self.assertIn("example.com/m/media", json.loads(push["tested-selections"])["go"])
        self.assertFalse(verdict.reused, verdict.reason)
        self.assertEqual(verdict.remaining, ["go"])
