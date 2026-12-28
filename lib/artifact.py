#!/usr/bin/env python3
"""Run-scoped CI artifacts on an OIDC-authenticated SeaweedFS S3 endpoint."""

import argparse
import base64
import fnmatch
import glob
import hashlib
import http.client
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile


MAX_DOCUMENT = 16 * 1024 * 1024
MAX_EXTRACTED = 50 * 1024**3
AUDIENCE = "ci-artifacts"
DEFAULT_BUCKET = "ci-artifacts"
# S3's answer for an object that is not there. A bucket that is not there is
# a 404 as well (NoSuchBucket), and that one is a configuration to report.
NO_SUCH_KEY = b"<Code>NoSuchKey</Code>"
MAX_ERROR_DOCUMENT = 64 * 1024
# GitHub's OIDC token service answers 503 for many seconds at a time, and
# @actions/core retries it ten times. Six attempts wait up to 31 s in all.
RETRY_DELAYS = (1, 2, 4, 8, 16)
RETRY_STATUS = (429, 500, 502, 503, 504)
MAX_RETRY_AFTER = 30


def positive(value, label):
    if not re.fullmatch(r"[1-9][0-9]*", str(value)):
        raise ValueError(f"{label} must be a positive integer")
    return str(value)


def input_value(name, default=""):
    return os.environ.get("INPUT_" + name.replace("-", "_").upper(), default)


def boolean(value):
    if str(value).lower() not in ("true", "false"):
        raise ValueError("boolean input must be true or false")
    return str(value).lower() == "true"


def output(name, value):
    target = os.environ.get("GITHUB_OUTPUT")
    if target:
        with open(target, "a", encoding="utf-8") as stream:
            stream.write(f"{name}={value}\n")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # An authentication credential must never follow an endpoint redirect.
        return None


def retry_delay(headers, default):
    """The server's Retry-After in whole seconds, capped, when it asks for longer than default."""
    value = (headers or {}).get("Retry-After", "")
    if not str(value).isdigit():
        return default
    return max(default, min(int(value), MAX_RETRY_AFTER))


def mask_host(endpoint):
    """Mask the endpoint's host name as well as the secret's full value.

    A masked secret hides only its exact value. Error messages name the host
    on its own, which would otherwise print in clear in a public log.
    """
    host = urllib.parse.urlsplit(endpoint).hostname
    if host:
        print("::add-mask::" + host, file=sys.stderr)


def whole(response, method, received):
    """Raise for a body that ends before the length its response declares.

    A read of a given size returns what arrived, so only this tells an answer
    the connection cut short from a complete one. The length is read as
    http.client reads it. A chunked body's length is its chunks', whatever the
    header says, and its read raises the same error itself; an answer to a
    HEAD, a 204 or a 304 may declare a length and carries no body.
    """
    if method == "HEAD" or response.status in (204, 304):
        return
    if (response.headers.get("Transfer-Encoding") or "").lower() == "chunked":
        return
    try:
        declared = int(response.headers.get("Content-Length") or "")
    except ValueError:
        return
    if received < declared:
        raise http.client.IncompleteRead(b"", declared - received)


class NoSuchKey(urllib.error.HTTPError):
    """A 404 whose document says the bucket holds no object at the key."""


class Store:
    def __init__(self, endpoint=None, bucket=None):
        self.endpoint = (endpoint or os.environ.get("CI_ARTIFACT_ENDPOINT", "")).rstrip("/")
        mask_host(self.endpoint)
        url = urllib.parse.urlsplit(self.endpoint)
        internal = (url.hostname or "").endswith(".svc.cluster.local")
        if (url.scheme != "https" and not (url.scheme == "http" and internal)) or not url.hostname:
            raise ValueError("CI_ARTIFACT_ENDPOINT must be HTTPS (cluster service HTTP is allowed)")
        if url.username or url.password or url.query or url.fragment or url.path not in ("", "/"):
            raise ValueError("artifact endpoint must be an origin without credentials or a path")
        self.bucket = bucket or os.environ.get("CI_ARTIFACT_BUCKET", "") or DEFAULT_BUCKET
        if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]", self.bucket):
            raise ValueError("invalid artifact bucket")
        self.repository_id = positive(os.environ.get("GITHUB_REPOSITORY_ID", ""), "repository ID")
        self.run_id = positive(os.environ.get("GITHUB_RUN_ID", ""), "run ID")
        self.attempt = positive(os.environ.get("GITHUB_RUN_ATTEMPT", ""), "run attempt")
        self.opener = urllib.request.build_opener(NoRedirect)
        self.token = None
        self.refresh_at = 0

    def credential(self):
        if self.token and time.time() < self.refresh_at:
            return self.token
        url = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "")
        request_token = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "")
        if not url.startswith("https://") or not request_token:
            raise ValueError("artifact access requires GitHub Actions permissions: id-token: write")
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode({"audience": AUDIENCE})
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + request_token})
        with self.opener.open(req, timeout=30) as response:
            body = response.read(MAX_DOCUMENT + 1)
            if len(body) > MAX_DOCUMENT:
                raise ValueError("GitHub OIDC token response exceeds document limit")
            whole(response, "GET", len(body))
            token = json.loads(body)["value"]
        claims = json.loads(base64.urlsafe_b64decode(token.split(".")[1] + "==="))
        for key, value in (("repository_id", self.repository_id), ("run_id", self.run_id), ("run_attempt", self.attempt)):
            if str(claims.get(key)) != value:
                raise ValueError(f"OIDC {key} does not match this workflow")
        # Only the server verifies the signature. These local checks catch caller
        # configuration errors; they are never an authorization decision.
        if claims.get("aud") != AUDIENCE or claims.get("exp", 0) <= time.time() + 30:
            raise ValueError("OIDC token has the wrong audience or is expired")
        print("::add-mask::" + token, file=sys.stderr)
        self.token = token
        self.refresh_at = min(time.time() + 180, claims["exp"] - 30)
        return token

    def request(self, method, key="", *, query=None, body=None, headers=None, target=None, max_bytes=MAX_EXTRACTED):
        url = self.endpoint + "/" + self.bucket + "/" + urllib.parse.quote(key, safe="/")
        if query:
            url += "?" + urllib.parse.urlencode(query)
        attempts = len(RETRY_DELAYS) + 1
        for attempt in range(attempts):
            stream = None
            operation = "GitHub OIDC token request"
            try:
                # Inside the try: the token request fails transiently like the
                # gateway does, and shares its retries.
                auth = {"Authorization": "Bearer " + self.credential(), **(headers or {})}
                operation = f"{method} {self.bucket}/{key}"
                data = body
                if isinstance(body, Path):
                    stream = body.open("rb")
                    data = stream
                    auth["Content-Length"] = str(body.stat().st_size)
                req = urllib.request.Request(url, data=data, headers=auth, method=method)
                with self.answer(req, method) as response:
                    if target:
                        with Path(target).open("wb") as dest:
                            size = 0
                            while chunk := response.read(1024 * 1024):
                                size += len(chunk)
                                if size > max_bytes:
                                    raise ValueError("artifact transfer exceeds its byte limit")
                                dest.write(chunk)
                        whole(response, method, size)
                        return b"", dict(response.headers)
                    result = response.read(MAX_DOCUMENT + 1)
                    if len(result) > MAX_DOCUMENT:
                        raise ValueError("artifact response exceeds document limit")
                    whole(response, method, len(result))
                    return result, dict(response.headers)
            except urllib.error.HTTPError as exc:
                if exc.code not in RETRY_STATUS or attempt == attempts - 1:
                    raise
                failure, delay = f"HTTP {exc.code}", retry_delay(exc.headers, RETRY_DELAYS[attempt])
                # The error holds the response open.
                exc.close()
            # An answer cut short mid-body is an HTTPException, not a URLError.
            except (TimeoutError, urllib.error.URLError, ConnectionError, http.client.HTTPException) as exc:
                if attempt == attempts - 1:
                    raise
                failure, delay = getattr(exc, "reason", None) or exc, RETRY_DELAYS[attempt]
            finally:
                if stream:
                    stream.close()
            print(f"artifact: {operation} failed ({failure}); attempt {attempt + 1} of {attempts}, "
                  f"retrying in {delay} s", file=sys.stderr)
            time.sleep(delay)
        raise RuntimeError("artifact request exhausted retries")

    def answer(self, req, method):
        """The gateway's response to req. A 404 for a key the bucket does not hold is NoSuchKey.

        The error's document tells that from the 404 for a missing bucket. It
        is read here, inside request's retries: one cut short is retried like
        any other answer.
        """
        try:
            return self.opener.open(req, timeout=120)
        except urllib.error.HTTPError as exc:
            if exc.code != 404:
                raise
            # The error holds the response open.
            with exc:
                document = exc.read(MAX_ERROR_DOCUMENT)
                if len(document) < MAX_ERROR_DOCUMENT:
                    whole(exc, method, len(document))
            if NO_SUCH_KEY not in document:
                raise
            absent = NoSuchKey(exc.url, exc.code, exc.reason, exc.headers, io.BytesIO())
            # It holds nothing to read, so nothing its catcher must close.
            absent.close()
            raise absent from exc

    def put(self, key, content, digest, overwrite=False):
        headers = {"Content-Type": "application/zip" if isinstance(content, Path) else "application/json",
                   "x-amz-meta-sha256": digest}
        if not overwrite:
            headers["If-None-Match"] = "*"
        try:
            self.request("PUT", key, body=content, headers=headers)
        except urllib.error.HTTPError as exc:
            if exc.code != 412 or overwrite:
                raise
            exc.close()
            _, existing = self.request("HEAD", key)
            if next((v for k, v in existing.items() if k.lower() == "x-amz-meta-sha256"), None) != digest:
                raise ValueError("artifact name already exists with different contents; use a unique name") from exc

    def read_manifest(self, key, run_id):
        """The manifest stored at key, checked against the identity the key names."""
        content, _ = self.request("GET", key)
        item = json.loads(content)
        validate_manifest(item, self.repository_id, run_id)
        if key != manifest_key(item):
            raise ValueError("artifact manifest identity differs from its key")
        return item

    def manifest(self, name, run_id=None, attempt=None):
        """The named artifact's unexpired manifest in one attempt of a run, or None: one request, for its key."""
        run_id = positive(run_id or self.run_id, "run ID")
        attempt = positive(attempt or self.attempt, "run attempt")
        key = manifest_key({"repository_id": self.repository_id, "run_id": run_id, "run_attempt": attempt, "name": name})
        try:
            item = self.read_manifest(key, run_id)
        except NoSuchKey:
            return None
        return item if item["expires_at"] > time.time() else None

    def manifests(self, run_id=None, attempt=None, name=""):
        """The run's unexpired manifests, each name's latest up to attempt; with name, that artifact's alone.

        A key carries its attempt and the hash of its artifact's name, so the
        listing alone tells which manifests to fetch: one per attempt that
        stored the name, not one per artifact of the run.
        """
        run_id = positive(run_id or self.run_id, "run ID")
        prefix = f"metadata/{self.repository_id}/{run_id}/"
        shape = re.compile(re.escape(prefix) + r"([1-9][0-9]*)/([0-9a-f]{64})\.json")
        wanted = name_hash(name) if name else ""
        query = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
        found = {}
        count = 0
        while True:
            document, _ = self.request("GET", query=query)
            root = ET.fromstring(document)
            for row in root.findall("{*}Contents"):
                key = row.findtext("{*}Key", "")
                parsed = shape.fullmatch(key)
                if not parsed:
                    raise ValueError("artifact listing escaped the requested run")
                count += 1
                if count > 10000:
                    raise ValueError("artifact listing exceeds 10000 manifests")
                if (attempt and int(parsed[1]) > int(attempt)) or (wanted and parsed[2] != wanted):
                    continue
                item = self.read_manifest(key, run_id)
                if item["expires_at"] <= time.time():
                    continue
                old = found.get(item["name"])
                if not old or int(old["run_attempt"]) < int(item["run_attempt"]):
                    found[item["name"]] = item
            if root.findtext("{*}IsTruncated") != "true":
                break
            token = root.findtext("{*}NextContinuationToken")
            if not token or query.get("continuation-token") == token:
                raise ValueError("artifact listing has invalid continuation")
            query["continuation-token"] = token
        return sorted(found.values(), key=lambda item: item["name"])


def name_hash(name):
    if not name or len(name.encode()) > 255 or any(ord(c) < 32 for c in name) or re.search(r'[\\/:<>"|?*]', name) or name in (".", ".."):
        raise ValueError("artifact name must be a safe single path component of at most 255 bytes")
    return hashlib.sha256(name.encode()).hexdigest()


def manifest_key(item):
    return f'metadata/{item["repository_id"]}/{item["run_id"]}/{item["run_attempt"]}/{name_hash(item["name"])}.json'


def data_key(item):
    return f'data/{item["retention_days"]}d/{item["repository_id"]}/{item["run_id"]}/{item["run_attempt"]}/{name_hash(item["name"])}/{item["sha256"]}.zip'


def validate_manifest(item, repository_id, run_id):
    if item.get("version") != 1 or item.get("repository_id") != repository_id or item.get("run_id") != run_id:
        raise ValueError("artifact manifest belongs to another repository or run")
    positive(item["run_attempt"], "run attempt")
    name_hash(item["name"])
    if not re.fullmatch(r"[0-9a-f]{64}", item["sha256"]) or not 1 <= item["retention_days"] <= 90:
        raise ValueError("invalid artifact digest or retention")
    if not isinstance(item["size"], int) or item["size"] < 0 or not isinstance(item["expires_at"], (int, float)):
        raise ValueError("invalid artifact size or expiry")
    if item["key"] != data_key(item):
        raise ValueError("artifact data key differs from its identity")


def select_files(patterns, hidden=False):
    includes, excludes = [], []
    for line in patterns.splitlines():
        line = line.strip()
        if line:
            (excludes if line.startswith("!") else includes).append(os.path.abspath(os.path.expanduser(line.lstrip("!"))))
    if not includes:
        raise ValueError("artifact path is required")
    roots, files = [], set()
    for pattern in includes:
        wildcard = re.search(r"[*?[]", pattern)
        root = Path(pattern[:wildcard.start()].rsplit(os.sep, 1)[0]) if wildcard else Path(pattern)
        if not wildcard and not root.is_dir():
            root = root.parent
        if root.is_symlink():
            raise ValueError("artifact search root is a symlink")
        roots.append(str(root))
        for match in glob.glob(pattern, recursive=True, include_hidden=hidden):
            path = Path(match)
            candidates = path.rglob("*") if path.is_dir() and not path.is_symlink() else [path]
            for file in candidates:
                if file.is_symlink() or not file.is_file():
                    continue
                if not hidden and any(part.startswith(".") for part in file.relative_to(root).parts):
                    continue
                if any(fnmatch.fnmatch(str(file), exclude) or str(file).startswith(exclude.rstrip("/") + "/") for exclude in excludes):
                    continue
                if not file.resolve().is_relative_to(root.resolve()):
                    raise ValueError("artifact path traverses a symlink outside its search root")
                files.add(file)
    return Path(os.path.commonpath(roots)), sorted(files)


def sha256(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def upload(store, name, patterns, retention=90, hidden=False, compression=6, overwrite=False, missing="warn"):
    name_hash(name)
    if not 1 <= retention <= 90 or not 0 <= compression <= 9 or missing not in ("warn", "error", "ignore"):
        raise ValueError("invalid retention-days, compression-level, or if-no-files-found")
    root, files = select_files(patterns, hidden)
    if not files:
        if missing == "error":
            raise ValueError("no files found for artifact")
        if missing == "warn":
            print("::warning::No files found for artifact", file=sys.stderr)
        return None
    if sum(file.stat().st_size for file in files) > MAX_EXTRACTED:
        raise ValueError("artifact contents exceed 50 GiB")
    with tempfile.TemporaryDirectory(prefix="ci-artifact-") as directory:
        archive = Path(directory) / "artifact.zip"
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=compression, strict_timestamps=False) as target:
            for file in files:
                target.write(file, file.relative_to(root).as_posix())
        if archive.stat().st_size > MAX_EXTRACTED:
            raise ValueError("artifact archive exceeds 50 GiB")
        digest = sha256(archive)
        item = {"version": 1, "name": name, "repository_id": store.repository_id,
                "repository": os.environ.get("GITHUB_REPOSITORY", ""), "run_id": store.run_id,
                "run_attempt": store.attempt, "source_sha": os.environ.get("GITHUB_SHA", ""),
                "retention_days": retention, "sha256": digest, "size": archive.stat().st_size,
                "expires_at": int(time.time()) + retention * 86400}
        item["key"] = data_key(item)
        store.put(item["key"], archive, digest)
        manifest = json.dumps(item, sort_keys=True).encode()
        store.put(manifest_key(item), manifest, hashlib.sha256(manifest).hexdigest(), overwrite)
    output("artifact-id", manifest_key(item))
    output("artifact-digest", digest)
    output("artifact-url", f"s3://{store.bucket}/{item['key']}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as stream:
            stream.write(f"\nArtifact `{name.replace('`', '')}`: `{item['size']}` bytes, {retention} days.\n"
                         f"\n` s3://{store.bucket}/{item['key']} `\n\nSHA-256: `{digest}`. Download with the shared `download-artifact` action.\n")
    return item


def extract(archive, destination):
    destination = Path(destination).resolve()
    destination.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive) as source:
        entries = source.infolist()
        if sum(item.file_size for item in entries) > MAX_EXTRACTED:
            raise ValueError("artifact extraction exceeds 50 GiB")
        for item in entries:
            path = PurePosixPath(item.filename)
            mode = item.external_attr >> 16
            if path.is_absolute() or ".." in path.parts or "\\" in item.filename or ":" in item.filename or stat.S_ISLNK(mode):
                raise ValueError("unsafe archive member")
            target = destination.joinpath(*path.parts)
            if not target.resolve().is_relative_to(destination):
                raise ValueError("archive destination traverses a symlink")
        for item in entries:
            target = destination / item.filename
            if item.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with source.open(item) as src, target.open("wb") as dst:
                    shutil.copyfileobj(src, dst, 1024 * 1024)


def fetch(store, item, archive, max_bytes=MAX_EXTRACTED):
    """Download one listed artifact's ZIP and verify it against its manifest."""
    if item["size"] > max_bytes:
        raise ValueError("artifact exceeds download byte limit")
    store.request("GET", item["key"], target=archive, max_bytes=max_bytes)
    if archive.stat().st_size != item["size"] or sha256(archive) != item["sha256"]:
        raise ValueError("artifact archive failed size/SHA-256 verification")


def download(store, destination, name="", pattern="", run_id=None, attempt=None, merge=False, archive_only=False, max_bytes=MAX_EXTRACTED):
    if not 0 < max_bytes <= MAX_EXTRACTED:
        raise ValueError("download byte limit must be positive and at most 50 GiB")
    found = store.manifests(run_id, attempt, name)
    matches = [item for item in found if (not name or item["name"] == name) and (not pattern or fnmatch.fnmatchcase(item["name"], pattern))]
    if name and not matches:
        raise ValueError("named artifact was not found or has expired")
    if archive_only and len(matches) != 1:
        raise ValueError("archive download requires exactly one named artifact")
    for item in matches:
        with tempfile.TemporaryDirectory(prefix="ci-artifact-") as directory:
            archive = Path(directory) / "artifact.zip"
            fetch(store, item, archive, max_bytes)
            if archive_only:
                shutil.copyfile(archive, destination)
            else:
                target = Path(destination) if name or merge else Path(destination) / item["name"]
                extract(archive, target)
    output("download-path", str(Path(destination).resolve()))
    return matches


def configure():
    """Resolve this step's endpoint and bucket, each from its input, else the job's variable, into
    this process's environment, and return the configuration. A step's input is its own: it does
    not reach the job's later steps."""
    endpoint = input_value("endpoint") or os.environ.get("CI_ARTIFACT_ENDPOINT", "")
    bucket = input_value("bucket") or os.environ.get("CI_ARTIFACT_BUCKET", "") or DEFAULT_BUCKET
    if not endpoint:
        raise ValueError("set the CI_ARTIFACT_ENDPOINT repository secret or runner environment")
    mask_host(endpoint)
    configuration = {"CI_ARTIFACT_ENDPOINT": endpoint, "CI_ARTIFACT_BUCKET": bucket, "CI_ARTIFACT_TOOL": str(Path(__file__).resolve())}
    for key, value in configuration.items():
        if "\n" in value or "\r" in value:
            raise ValueError("artifact configuration contains a newline")
        os.environ[key] = value
    return configuration


def setup():
    """artifact-setup: the configuration, for this process and for the job's later steps."""
    configuration = configure()
    if not os.environ.get("GITHUB_ENV"):
        return
    with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as stream:
        for key, value in configuration.items():
            stream.write(f"{key}={value}\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["setup", "upload", "download", "list", "action-upload", "action-download"])
    parser.add_argument("--run-id")
    parser.add_argument("--run-attempt")
    parser.add_argument("--name", default="")
    parser.add_argument("--pattern", default="")
    parser.add_argument("--path", default=".")
    parser.add_argument("--archive", action="store_true")
    parser.add_argument("--max-bytes", type=int, default=MAX_EXTRACTED)
    args = parser.parse_args()
    if args.command == "setup":
        setup()
        return
    if args.command.startswith("action-"):
        configure()
    store = Store()
    if args.command in ("upload", "action-upload"):
        retention = int(input_value("retention-days", "0") or "0")
        if retention == 0:
            retention = min(90, int(os.environ.get("GITHUB_RETENTION_DAYS", "90")))
        item = upload(store, input_value("name", args.name or "artifact"), input_value("path", args.path), retention,
                      boolean(input_value("include-hidden-files", "false")), int(input_value("compression-level", "6")),
                      boolean(input_value("overwrite", "false")), input_value("if-no-files-found", "warn"))
        print(json.dumps(item))
    elif args.command in ("download", "action-download"):
        download(store, input_value("path", args.path), input_value("name", args.name), input_value("pattern", args.pattern),
                 input_value("run-id", args.run_id), input_value("run-attempt", args.run_attempt),
                 boolean(input_value("merge-multiple", "false")), args.archive, args.max_bytes)
    else:
        print(json.dumps(store.manifests(args.run_id, args.run_attempt)))


def cli():
    """Run main, ending the step with one line for a failure it expects."""
    try:
        main()
    except urllib.error.HTTPError as exc:
        host = urllib.parse.urlsplit(exc.url or "").hostname or "an unknown host"
        print(f"artifact request failed: HTTP {exc.code} ({exc.reason}) from {host}", file=sys.stderr)
        sys.exit(1)
    except (ValueError, OSError, KeyError, zipfile.BadZipFile, http.client.HTTPException) as exc:
        print(f"artifact operation failed: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    cli()
