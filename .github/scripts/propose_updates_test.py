import contextlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from propose_updates import propose, run, validate


class UpdateBranches(unittest.TestCase):
    def test_reject_unrelated_files(self):
        for extra in (".github/workflows/ci.yml", "src-tauri/src/lib.rs", "package.json"):
            with self.assertRaises(ValueError):
                validate("media", {"scripts/media-versions.json", extra})

    def test_propose_once_without_touching_main(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            run("git", "init", "--bare", "-q", "remote.git")
            run("git", "init", "-q", "-b", "main", "work")
            with contextlib.chdir("work"):
                run("git", "remote", "add", "origin", "../remote.git")
                target = Path("scripts/media-versions.json")
                target.parent.mkdir()
                target.write_text("old\n")
                run("git", "add", str(target))
                run("git", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "Initial")
                sha = run("git", "rev-parse", "HEAD")
                target.write_text("new\n")
                change = Path("../media.patch")
                change.write_text(run("git", "diff", "--binary") + "\n")
                run("git", "restore", str(target))
                requests = []

                def local(*args):
                    if args[0] != "gh":
                        return run(*args)
                    if args[1] == "api":
                        return sha
                    if args[1:3] == ("pr", "list"):
                        return "maintenance/media-open" if requests else ""
                    requests.append(args)
                    return ""

                with patch.dict(os.environ, GITHUB_SHA=sha, GITHUB_REPOSITORY="test/test", GITHUB_RUN_ID="1"), \
                        patch("propose_updates.run", side_effect=local):
                    propose(change)
                    propose(change)
                create, dispatch = requests
                self.assertEqual(create[:3], ("gh", "pr", "create"))
                branch = create[create.index("--head") + 1]
                self.assertEqual(dispatch, ("gh", "workflow", "run", "ci.yml", "--ref", branch, "-f", "publish=false"))
                self.assertEqual(run("git", "show", f"origin/{branch}:{target}"), "new")
                self.assertEqual(run("git", "rev-parse", "main"), sha)
                self.assertEqual(run("git", "status", "--porcelain"), "")
