import contextlib
import importlib.util
import io
from pathlib import Path
import subprocess
import tempfile
import unittest

LIB = Path(__file__).parents[1] / "lib"
spec = importlib.util.spec_from_file_location("pins", LIB / "pins.py")
pins = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pins)

IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"]


def git(root, *args):
    done = subprocess.run(["git", "-C", str(root), *IDENTITY, *args], check=True, capture_output=True, text=True)
    return done.stdout.strip()


class Pins(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        root = Path(self.dir.name)
        # The releases: a lightweight tag, two annotated ones, and a commit no release is tagged at.
        self.source = root / "source"
        self.source.mkdir()
        git(self.source, "init", "-q")
        self.commits = []
        for number in range(4):
            git(self.source, "commit", "-q", "--allow-empty", "-m", f"commit {number}")
            self.commits.append(git(self.source, "rev-parse", "HEAD"))
        first, second, third, self.unreleased = self.commits
        git(self.source, "tag", "v1.0.0", first)
        git(self.source, "tag", "-a", "-m", "v1.1.0", "v1.1.0", second)
        git(self.source, "tag", "-a", "-m", "v1.10.0", "v1.10.0", third)
        git(self.source, "tag", "toolchain-v9.9.9", third)
        git(self.source, "tag", "v2", third)
        self.consumer = root / "consumer"
        self.consumer.mkdir()
        git(self.consumer, "init", "-q")

    def write(self, name, text, track=True):
        path = self.consumer / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        if track:
            git(self.consumer, "add", name)

    def run_main(self, *checkouts, repository=None):
        out, err = io.StringIO(), io.StringIO()
        env = {"GO_CI_ACTIONS_REPOSITORY": str(repository or self.source)}
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = pins.main(["pins.py", *(str(checkout) for checkout in checkouts)], env)
        return code, out.getvalue(), err.getvalue()

    def test_each_pin_is_listed_with_how_far_behind_it_is(self):
        first, second, third, unreleased = self.commits
        self.write(".github/workflows/ci.yml", "\n".join([
            "jobs:",
            "  test:",
            "    steps:",
            f"      - uses: acme/go-ci-actions@{second} # v1.1.0",
            f"      - uses: acme/go-ci-actions/scope@{second} # v1.1.0",
            f"      - uses: acme/go-ci-actions/acceptance@{first} # v1.1.0",
            "      - uses: acme/go-ci-actions/next-go@v1.10.0",
            f"      - uses: acme/other-actions@{unreleased} # v1.0.0",
            "      # go-ci-actions is pinned by commit",
            "",
        ]))
        self.write("Makefile", f"GO_CI_ACTIONS_COMMIT := {unreleased}\ntools:\n\tnode install.cjs $(GO_CI_ACTIONS_COMMIT)\n")
        self.write("docs/a.md", f"See go-ci-actions at {second}.\n")
        self.write("docs/b.md", f"And go-ci-actions@{second} again, with go-ci-actions@{second[:39]}.\n")
        self.write("untracked.yml", f"uses: acme/go-ci-actions@{third}\n", track=False)

        code, out, err = self.run_main(self.consumer)

        self.assertEqual((code, err), (0, ""))
        self.assertEqual(out.splitlines(), [
            "newest release: v1.10.0",
            str(self.consumer),
            f"  {unreleased[:12]}: no release is tagged at it, 1 reference (Makefile:1)",
            f"  {first[:12]} v1.0.0: 2 behind, 1 reference (.github/workflows/ci.yml:6); .github/workflows/ci.yml:6 calls it v1.1.0",
            f"  {second[:12]} v1.1.0: 1 behind, 4 references (.github/workflows/ci.yml:4, .github/workflows/ci.yml:5, docs/a.md:1 and 1 more)",
            "  v1.10.0: current, 1 reference (.github/workflows/ci.yml:7)",
        ])

    def test_a_checkout_without_a_pin_and_one_that_is_not_read(self):
        self.write("README.md", "Nothing here names it.\n")
        missing = Path(self.dir.name) / "missing"
        plain = Path(self.dir.name) / "plain"
        plain.mkdir()

        code, out, err = self.run_main(self.consumer, missing, plain)

        self.assertEqual((code, err), (1, ""))
        lines = out.splitlines()
        self.assertEqual(lines[:4], ["newest release: v1.10.0", str(self.consumer), "  no pin", str(missing)])
        self.assertEqual(lines[4], f"  not read: {missing} is not a directory")
        self.assertEqual(lines[5], str(plain))
        self.assertEqual(lines[6:], [f"  not read: {plain} is not a git checkout"])

    def test_fails_without_a_release_list(self):
        empty = Path(self.dir.name) / "empty"
        empty.mkdir()
        git(empty, "init", "-q")
        git(empty, "commit", "-q", "--allow-empty", "-m", "untagged")
        git(empty, "tag", "toolchain-v1.0.0")

        code, out, err = self.run_main(self.consumer, repository=empty)
        self.assertEqual((code, out, err), (1, "", f"pins: {empty} has no vX.Y.Z tag\n"))

        code, out, err = self.run_main(self.consumer, repository=Path(self.dir.name) / "nowhere")
        self.assertEqual((code, out), (1, ""))
        self.assertRegex(err, r"^pins: git ls-remote in .* exited 128: ")

        code, out, err = self.run_main()
        self.assertEqual((code, out), (2, ""))
        self.assertIn("python3 lib/pins.py <checkout>...", err)


if __name__ == "__main__":
    unittest.main()
