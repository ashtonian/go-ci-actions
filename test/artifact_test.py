import base64
import http.client
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import urllib.error
import zipfile

spec = importlib.util.spec_from_file_location("artifact", Path(__file__).parents[1] / "lib/artifact.py")
artifact = importlib.util.module_from_spec(spec)
spec.loader.exec_module(artifact)


def s3_document(key, code):
    """S3's XML error document naming its code, or an empty body for code ""."""
    return f"<?xml version='1.0'?><Error><Code>{code}</Code><Key>{key}</Key></Error>".encode() if code else b""


def s3_error(key, status, code):
    """The gateway's error answer."""
    url = "https://artifacts.example.test/" + key
    return urllib.error.HTTPError(url, status, "error", {}, io.BytesIO(s3_document(key, code)))


class ArtifactTests(unittest.TestCase):
    def test_glob_root_hidden_and_exclusions(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root / "logs/sub").mkdir(parents=True)
            for name in ["logs/a.json", "logs/sub/b.json", "logs/.secret", "logs/excluded.json"]:
                (root / name).write_text(name)
            selected_root, files = artifact.select_files(f"{root}/logs/**/*.json\n!{root}/logs/excluded.json")
            self.assertEqual(selected_root, root / "logs")
            self.assertEqual([str(p.relative_to(selected_root)) for p in files], ["a.json", "sub/b.json"])
            _, files = artifact.select_files(str(root / "logs"))
            self.assertNotIn(root / "logs/.secret", files)
            _, files = artifact.select_files(str(root / "logs"), True)
            self.assertIn(root / "logs/.secret", files)

    def test_multiple_paths_share_common_root(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            for name in ["one/a", "two/b"]:
                file = root / name
                file.parent.mkdir(parents=True)
                file.write_text(name)
            base, files = artifact.select_files(f"{root}/one\n{root}/two")
            self.assertEqual(base, root)
            self.assertEqual([p.relative_to(base).as_posix() for p in files], ["one/a", "two/b"])

    def test_symlink_escape_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "inside").mkdir()
            (root / "secret").write_text("private")
            (root / "inside/link").symlink_to(root)
            with self.assertRaises(ValueError):
                artifact.select_files(str(root / "inside/link/secret"))

    def test_archive_traversal_and_existing_symlink_refused(self):
        for name in ["../escape", "/absolute", "C:/drive", "a\\..\\escape"]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                with zipfile.ZipFile(root / "a.zip", "w") as archive:
                    archive.writestr(name, "bad")
                with self.assertRaises(ValueError):
                    artifact.extract(root / "a.zip", root / "dest")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "dest").mkdir()
            (root / "dest/link").symlink_to(root)
            with zipfile.ZipFile(root / "a.zip", "w") as archive:
                archive.writestr("link/escape", "bad")
            with self.assertRaises(ValueError):
                artifact.extract(root / "a.zip", root / "dest")

    def test_manifest_cannot_redirect_to_another_run(self):
        item = dict(version=1, repository_id="2", run_id="3", run_attempt="1", name="receipt", retention_days=7,
                    sha256="0" * 64, size=1, expires_at=9999999999)
        item["key"] = artifact.data_key(item)
        artifact.validate_manifest(item, "2", "3")
        item["key"] = item["key"].replace("/2/3/", "/2/4/")
        with self.assertRaises(ValueError):
            artifact.validate_manifest(item, "2", "3")

    def test_corrupt_archive_is_not_extracted(self):
        item = dict(version=1, repository_id="2", run_id="3", run_attempt="1", name="receipt", retention_days=7,
                    sha256="0" * 64, size=7, expires_at=9999999999)
        item["key"] = artifact.data_key(item)
        class Store:
            def manifests(self, *_):
                return [item]
            def request(self, *_, target, **kwargs):
                target.write_bytes(b"corrupt")
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                artifact.download(Store(), Path(directory) / "dest", name="receipt")
            self.assertFalse((Path(directory) / "dest").exists())

    def test_latest_attempt_preserves_earlier_successful_jobs(self):
        with patch.dict(os.environ, {"GITHUB_REPOSITORY_ID": "2", "GITHUB_RUN_ID": "3", "GITHUB_RUN_ATTEMPT": "2"}):
            store = artifact.Store("https://artifacts.example.test")
        documents = {}
        for name, attempt in [("build", "1"), ("test", "1"), ("test", "2")]:
            item = dict(version=1, repository_id="2", run_id="3", run_attempt=attempt, name=name, retention_days=7,
                        sha256="0" * 64, size=1, expires_at=9999999999)
            item["key"] = artifact.data_key(item)
            documents[artifact.manifest_key(item)] = json.dumps(item).encode()
        listing = ('<ListBucketResult><IsTruncated>false</IsTruncated>' + ''.join(f'<Contents><Key>{key}</Key></Contents>' for key in documents) + '</ListBucketResult>').encode()
        store.request = lambda method, key="", **kwargs: (documents[key] if key else listing, {})
        self.assertEqual([(i["name"], i["run_attempt"]) for i in store.manifests()], [("build", "1"), ("test", "2")])
        self.assertEqual([(i["name"], i["run_attempt"]) for i in store.manifests(attempt="1")], [("build", "1"), ("test", "1")])

    def run_store(self, entries, attempt="2"):
        """A store over manifests of run 3 given as (name, attempt, expires_at), and the keys it was asked for."""
        with patch.dict(os.environ, {"GITHUB_REPOSITORY_ID": "2", "GITHUB_RUN_ID": "3", "GITHUB_RUN_ATTEMPT": attempt}):
            store = artifact.Store("https://artifacts.example.test")
        documents, asked = {}, []
        for name, stored, expires_at in entries:
            item = dict(version=1, repository_id="2", run_id="3", run_attempt=stored, name=name, retention_days=7,
                        sha256="0" * 64, size=1, expires_at=expires_at)
            item["key"] = artifact.data_key(item)
            documents[artifact.manifest_key(item)] = json.dumps(item).encode()
        rows = "".join(f"<Contents><Key>{key}</Key></Contents>" for key in documents)
        listing = f"<ListBucketResult><IsTruncated>false</IsTruncated>{rows}</ListBucketResult>".encode()

        def request(method, key="", **kwargs):
            asked.append(key)
            if not key:
                return listing, {}
            if key not in documents:
                absent = artifact.NoSuchKey("https://artifacts.example.test/" + key, 404, "Not Found", {}, io.BytesIO())
                absent.close()
                raise absent
            return documents[key], {}
        store.request = request
        return store, asked

    def test_a_named_manifest_is_one_request_for_its_key(self):
        store, asked = self.run_store([("acceptance", "1", 9999999999), ("acceptance", "2", 9999999999),
                                       ("build", "2", 9999999999), ("stale", "2", 1)])
        item = store.manifest("acceptance", "3", "1")
        self.assertEqual((item["name"], item["run_attempt"]), ("acceptance", "1"))
        self.assertEqual(asked, [artifact.manifest_key(item)], "no listing, and no other manifest")
        self.assertEqual(store.manifest("acceptance")["run_attempt"], "2", "the store's own run and attempt by default")
        self.assertIsNone(store.manifest("acceptance", "3", "3"), "an attempt that stored none")
        self.assertIsNone(store.manifest("missing", "3", "2"))
        self.assertIsNone(store.manifest("stale", "3", "2"), "an expired manifest is not evidence")
        with self.assertRaisesRegex(ValueError, "safe single path component"):
            store.manifest("../escape", "3", "2")

    def test_a_named_manifest_passes_on_every_failure_but_a_missing_object(self):
        class Opener:
            def __init__(self, status, code):
                self.status, self.code = status, code

            def open(self, req, timeout):
                raise s3_error(req.full_url.split("/", 4)[4], self.status, self.code)

        with patch.dict(os.environ, {"GITHUB_REPOSITORY_ID": "2", "GITHUB_RUN_ID": "3", "GITHUB_RUN_ATTEMPT": "2"}):
            store = artifact.Store("https://artifacts.example.test")
        # A bucket that is not there is a 404 too, and so is a proxy's with no S3 error in it.
        for status, code in [(403, "AccessDenied"), (404, "NoSuchBucket"), (404, ""), (500, "InternalError")]:
            store.opener = Opener(status, code)
            with self.subTest(status=status, code=code), patch.object(store, "credential", return_value="token"), \
                    patch.object(artifact.time, "sleep"), patch("sys.stderr", io.StringIO()), \
                    self.assertRaises(urllib.error.HTTPError) as raised:
                store.manifest("acceptance", "3", "2")
            raised.exception.close()
            self.assertEqual(raised.exception.code, status)
            self.assertNotIsInstance(raised.exception, artifact.NoSuchKey)
        store.opener = Opener(404, "NoSuchKey")
        with patch.object(store, "credential", return_value="token"):
            self.assertIsNone(store.manifest("acceptance", "3", "2"))
            with self.assertRaises(artifact.NoSuchKey) as raised:
                store.request("GET", "data/2/3/2/archive.zip")
        self.assertEqual(raised.exception.code, 404, "to every other caller it is the 404 it was")

    def test_a_named_listing_fetches_only_that_names_manifests(self):
        entries = [("build-" + str(index), "1", 9999999999) for index in range(40)]
        store, asked = self.run_store([*entries, ("report", "1", 9999999999), ("report", "2", 9999999999),
                                       ("report", "3", 9999999999)], attempt="3")
        found = store.manifests("3", "2", "report")
        self.assertEqual([(item["name"], item["run_attempt"]) for item in found], [("report", "2")])
        self.assertEqual(len(asked), 3, "the listing and the two attempts that may hold it")
        self.assertEqual(len(store.manifests("3")), 41, "without a name, every artifact of the run")

    def test_a_listing_refuses_a_key_of_another_shape(self):
        store, _ = self.run_store([])
        for key in ["metadata/2/4/1/" + "0" * 64 + ".json", "metadata/2/3/1/notes.json", "metadata/2/3/0/" + "0" * 64 + ".json"]:
            listing = f"<ListBucketResult><Contents><Key>{key}</Key></Contents></ListBucketResult>".encode()
            store.request = lambda method, key="", **kwargs: (listing, {})
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "escaped the requested run"):
                store.manifests("3")

    def test_the_bucket_comes_from_the_input_then_the_job_then_the_default(self):
        cases = [({}, "ci-artifacts"), ({"CI_ARTIFACT_BUCKET": "job-bucket"}, "job-bucket"),
                 ({"CI_ARTIFACT_BUCKET": "job-bucket", "INPUT_BUCKET": "input-bucket"}, "input-bucket"),
                 ({"CI_ARTIFACT_BUCKET": "job-bucket", "INPUT_BUCKET": ""}, "job-bucket")]
        run = {"GITHUB_REPOSITORY_ID": "2", "GITHUB_RUN_ID": "3", "GITHUB_RUN_ATTEMPT": "1",
               "INPUT_ENDPOINT": "https://artifacts.example.test"}
        for given, expected in cases:
            with self.subTest(given=given), patch.dict(os.environ, {**run, **given}), patch("sys.stderr", io.StringIO()), \
                    patch("sys.stdout", io.StringIO()):
                for name in ["GITHUB_ENV", *({"CI_ARTIFACT_BUCKET", "INPUT_BUCKET"} - set(given))]:
                    os.environ.pop(name, None)
                artifact.configure()
                self.assertEqual(os.environ["CI_ARTIFACT_BUCKET"], expected)
                self.assertEqual(artifact.Store().bucket, expected)

    def test_only_artifact_setup_configures_the_jobs_later_steps(self):
        run = {"GITHUB_REPOSITORY_ID": "2", "GITHUB_RUN_ID": "3", "GITHUB_RUN_ATTEMPT": "1",
               "INPUT_ENDPOINT": "https://artifacts.example.test", "INPUT_BUCKET": "step-bucket"}
        buckets = []

        class Store:
            def __init__(self):
                buckets.append(os.environ["CI_ARTIFACT_BUCKET"])

        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, run), patch("sys.stdout", io.StringIO()), \
                patch.object(artifact, "Store", Store), patch.object(artifact, "upload", lambda *_args, **_kwargs: {}), \
                patch.object(artifact, "download", lambda *_args, **_kwargs: None):
            exported = Path(directory) / "github-env"
            exported.write_text("")
            os.environ["GITHUB_ENV"] = str(exported)
            # An upload or download step: its inputs are its own.
            for command in ("action-upload", "action-download"):
                with self.subTest(command), patch("sys.argv", ["artifact.py", command]):
                    artifact.main()
                    self.assertEqual(exported.read_text(), "")
            self.assertEqual(buckets, ["step-bucket", "step-bucket"])
            with patch("sys.argv", ["artifact.py", "setup"]):
                artifact.main()
            self.assertEqual(exported.read_text().splitlines(), [
                "CI_ARTIFACT_ENDPOINT=https://artifacts.example.test", "CI_ARTIFACT_BUCKET=step-bucket",
                f"CI_ARTIFACT_TOOL={Path(artifact.__file__).resolve()}"])

    def test_download_refuses_oversized_manifest_before_transfer(self):
        class Store:
            def manifests(self, *_):
                return [{"name": "receipt", "size": 129}]
            def request(self, *_args, **_kwargs):
                raise AssertionError("oversized artifact must not be transferred")
        with self.assertRaisesRegex(ValueError, "byte limit"):
            artifact.download(Store(), "unused", name="receipt", max_bytes=128)

    def test_no_plaintext_external_endpoint(self):
        with self.assertRaises(ValueError):
            artifact.Store("http://artifacts.example.test")

    def test_endpoint_host_is_masked(self):
        stderr = io.StringIO()
        run = {"GITHUB_REPOSITORY_ID": "2", "GITHUB_RUN_ID": "3", "GITHUB_RUN_ATTEMPT": "1"}
        with patch.dict(os.environ, run), patch("sys.stderr", stderr):
            artifact.Store("https://artifacts.example.test")
        self.assertIn("::add-mask::artifacts.example.test\n", stderr.getvalue())

    def test_transient_failures_are_retried_within_the_budget(self):
        claims = {"repository_id": "1", "run_id": "2", "run_attempt": "3", "aud": artifact.AUDIENCE,
                  "exp": time.time() + 600}
        token = "h." + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=") + ".s"
        env = {"CI_ARTIFACT_ENDPOINT": "https://artifacts.example.test", "GITHUB_REPOSITORY_ID": "1",
               "GITHUB_RUN_ID": "2", "GITHUB_RUN_ATTEMPT": "3",
               "ACTIONS_ID_TOKEN_REQUEST_URL": "https://token.example.test/?api-version=2.0",
               "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "request-token"}
        token_host, gateway_host = "token.example.test", "artifacts.example.test"

        class Response(io.BytesIO):
            headers = {}
            status = 200

        class CutShort(Response):
            def read(self, *size):
                raise http.client.IncompleteRead(b"")

        class Short(Response):
            headers = {"Content-Length": "40"}

        class Opener:
            """Fails the first `failures` requests to `host` with `code`, or for no
            code with an answer that ends mid-body, chunked or (`short`) shorter
            than the length it declares, then answers normally."""
            def __init__(self, host, failures, code, headers):
                self.host, self.failures, self.code, self.headers, self.calls = host, failures, code, headers, []

            def open(self, req, timeout):
                host = req.full_url.split("/")[2]
                self.calls.append(host)
                if host == self.host and self.calls.count(host) <= self.failures:
                    if self.code == "short":
                        return Short(b"{\"value\": ")
                    if self.code is None:
                        return CutShort()
                    raise urllib.error.HTTPError(req.full_url, self.code, "error", self.headers, None)
                if host == token_host:
                    return Response(json.dumps({"value": token}).encode())
                return Response(b"{}")

        tests = [
            {"name": "transient token error", "host": token_host, "failures": 1, "code": 503, "headers": {},
             "calls": [token_host, token_host, gateway_host], "sleeps": [1], "logged": "GitHub OIDC token request"},
            {"name": "Retry-After is honoured", "host": token_host, "failures": 1, "code": 503,
             "headers": {"Retry-After": "7"}, "calls": [token_host, token_host, gateway_host], "sleeps": [7],
             "logged": "GitHub OIDC token request"},
            {"name": "Retry-After is capped", "host": token_host, "failures": 1, "code": 429,
             "headers": {"Retry-After": "3600"}, "calls": [token_host, token_host, gateway_host], "sleeps": [30],
             "logged": "GitHub OIDC token request"},
            {"name": "transient gateway error", "host": gateway_host, "failures": 2, "code": 502, "headers": {},
             "calls": [token_host, gateway_host, gateway_host, gateway_host], "sleeps": [1, 2],
             "logged": "GET ci-artifacts/metadata/x.json"},
            {"name": "gateway answer cut short", "host": gateway_host, "failures": 1, "code": None, "headers": {},
             "calls": [token_host, gateway_host, gateway_host], "sleeps": [1],
             "logged": "GET ci-artifacts/metadata/x.json failed (IncompleteRead"},
            {"name": "token answer shorter than it declares", "host": token_host, "failures": 1, "code": "short",
             "headers": {}, "calls": [token_host, token_host, gateway_host], "sleeps": [1],
             "logged": "GitHub OIDC token request failed (IncompleteRead"},
            {"name": "outage longer than the budget", "host": token_host, "failures": 6, "code": 503, "headers": {},
             "calls": [token_host] * 6, "sleeps": [1, 2, 4, 8, 16], "raises": True,
             "logged": "attempt 5 of 6, retrying in 16 s"},
            {"name": "permission error is not retried", "host": token_host, "failures": 1, "code": 403, "headers": {},
             "calls": [token_host], "sleeps": [], "raises": True, "logged": ""},
        ]
        for tt in tests:
            with self.subTest(tt["name"]), patch.dict(os.environ, env), \
                    patch.object(artifact.time, "sleep") as sleep, patch("sys.stderr", io.StringIO()) as stderr:
                store = artifact.Store()
                store.opener = Opener(tt["host"], tt["failures"], tt["code"], tt["headers"])
                if tt.get("raises"):
                    with self.assertRaises(urllib.error.HTTPError):
                        store.request("GET", "metadata/x.json")
                else:
                    self.assertEqual(store.request("GET", "metadata/x.json")[0], b"{}")
                self.assertEqual(store.opener.calls, tt["calls"])
                self.assertEqual([c.args[0] for c in sleep.call_args_list], tt["sleeps"])
                self.assertIn(tt["logged"], stderr.getvalue())

    def test_an_answer_cut_short_on_every_attempt_ends_the_step_with_one_line(self):
        with patch.object(artifact, "main", side_effect=http.client.IncompleteRead(b"", 30)), \
                patch("sys.stderr", io.StringIO()) as stderr, self.assertRaises(SystemExit) as stopped:
            artifact.cli()
        self.assertEqual(stopped.exception.code, 1)
        self.assertEqual(stderr.getvalue(), "artifact operation failed: IncompleteRead(0 bytes read, 30 more expected)\n")

    def gateway(self, answers):
        """A store on a real server that gives answers in turn, the last one again after it, and the count it gave.

        A real server and the real opener: reading a given size from a
        response that declares its length returns what arrived, without an
        error, which no stand-in for the response reproduces. An answer is
        its status, the body it declares and what it sends of it; declared
        overrides the Content-Length, chunked sends the body in chunks under
        a Content-Length that is not its length, and coding names a
        Transfer-Encoding over a body sent as it is.
        """
        served = []

        class Gateway(http.server.BaseHTTPRequestHandler):
            def answer(self):
                given = answers[min(len(served), len(answers) - 1)]
                served.append(self.command)
                body = given["body"]
                self.send_response(given.get("status", 200))
                self.send_header("Content-Length", given.get("declared", str(len(body) + 9 * given.get("chunked", False))))
                if given.get("chunked") or given.get("coding"):
                    self.send_header("Transfer-Encoding", given.get("coding", "chunked"))
                self.end_headers()
                sent = given.get("sent", body)
                if given.get("chunked"):
                    # The chunk declares the whole body; a cut one ends without its last chunk.
                    self.wfile.write(b"%x\r\n%s" % (len(body), sent) + (b"\r\n0\r\n\r\n" if sent == body else b""))
                elif self.command != "HEAD":
                    self.wfile.write(sent)

            do_GET = do_HEAD = answer

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Gateway)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        env = {"CI_ARTIFACT_ENDPOINT": "https://artifacts.example.test", "GITHUB_REPOSITORY_ID": "1",
               "GITHUB_RUN_ID": "2", "GITHUB_RUN_ATTEMPT": "3", "no_proxy": "127.0.0.1"}
        with patch.dict(os.environ, env):
            store = artifact.Store()
        store.endpoint = f"http://127.0.0.1:{server.server_address[1]}"
        return store, served

    def test_a_body_shorter_than_its_declared_length_is_cut_short(self):
        body = json.dumps({"artifact": "x" * 64}).encode()
        cut, whole = {"body": body, "sent": body[:10]}, {"body": body}
        attempts = len(artifact.RETRY_DELAYS) + 1
        tests = [
            {"name": "a document, once", "method": "GET", "answers": [cut, whole], "requests": 2},
            {"name": "an archive, once", "method": "GET", "answers": [cut, whole], "requests": 2, "archive": True},
            {"name": "a document, on every attempt", "method": "GET", "answers": [cut], "requests": attempts, "raises": True},
            {"name": "a length written with blanks around it", "method": "GET", "requests": 2,
             "answers": [{**cut, "declared": f" {len(body)} "}, whole]},
            {"name": "a HEAD declares its object's length and sends none of it", "method": "HEAD", "answers": [whole],
             "requests": 1},
            {"name": "a chunked answer's length is its chunks'", "method": "GET", "requests": 1,
             "answers": [{"body": body, "chunked": True}]},
            {"name": "a coding http.client does not read as chunked leaves the declared length", "method": "GET",
             "requests": 2, "answers": [{**cut, "coding": "gzip, chunked"}, whole]},
            {"name": "a 204 may declare a length and carries no body", "method": "GET", "requests": 1, "empty": True,
             "answers": [{"status": 204, "body": b"", "declared": "10"}]},
        ]
        for tt in tests:
            with self.subTest(tt["name"]), tempfile.TemporaryDirectory() as directory, \
                    patch.object(artifact.time, "sleep") as sleep, patch("sys.stderr", io.StringIO()):
                store, served = self.gateway(tt["answers"])
                target = Path(directory) / "archive" if tt.get("archive") else None
                with patch.object(store, "credential", return_value="token"):
                    if tt.get("raises"):
                        with self.assertRaises(http.client.IncompleteRead):
                            store.request(tt["method"], "metadata/x.json")
                    else:
                        answered, _ = store.request(tt["method"], "metadata/x.json", target=target)
                        received = target.read_bytes() if target else answered
                        self.assertEqual(received, b"" if tt["method"] == "HEAD" or tt.get("empty") else body)
                self.assertEqual(len(served), tt["requests"])
                self.assertEqual(len(sleep.call_args_list), tt["requests"] - 1)

    def test_a_missing_keys_answer_cut_short_is_asked_for_again(self):
        document = s3_document("metadata/x.json", "NoSuchKey")
        absent = {"status": 404, "body": document}
        # Cut before the code that tells a missing key from a missing bucket.
        cut = {**absent, "sent": document[:20]}
        attempts = len(artifact.RETRY_DELAYS) + 1
        tests = [
            {"name": "whole", "answers": [absent], "requests": 1},
            {"name": "shorter than it declares, once", "answers": [cut, absent], "requests": 2},
            {"name": "chunked and cut short, once", "answers": [{**cut, "chunked": True}, absent], "requests": 2},
            {"name": "chunked", "answers": [{**absent, "chunked": True}], "requests": 1},
            {"name": "shorter than it declares, on every attempt", "answers": [cut], "requests": attempts, "raises": True},
        ]
        for tt in tests:
            with self.subTest(tt["name"]), patch.object(artifact.time, "sleep") as sleep, patch("sys.stderr", io.StringIO()):
                store, served = self.gateway(tt["answers"])
                with patch.object(store, "credential", return_value="token"):
                    if tt.get("raises"):
                        with self.assertRaises(http.client.IncompleteRead):
                            store.manifest("acceptance")
                    else:
                        self.assertIsNone(store.manifest("acceptance"))
                self.assertEqual(len(served), tt["requests"])
                self.assertEqual(len(sleep.call_args_list), tt["requests"] - 1)


if __name__ == "__main__":
    unittest.main()
