"""Propose the checked patches without running code from the proposed branch."""
import os
import subprocess
import sys
from pathlib import Path

from update_common import digest
from update_vendor import CRATES


def run(*args):
    return subprocess.check_output(args, text=True).rstrip("\n")


def validate(component, files):
    if component == "media" and files == {"scripts/media-versions.json"}:
        return "Refresh the bundled player and media tools"
    if component in CRATES:
        prefix = f"src-tauri/vendor/{component}/"
        other = {p for p in files if not p.startswith(prefix)}
        if prefix + "Cargo.toml" in files and other in ({"src-tauri/Cargo.lock"},
                                                       {"src-tauri/Cargo.lock", "src-tauri/Cargo.toml"}):
            return f"Update {component} while preserving TruongFlix’s customizations"
    raise ValueError(f"Unexpected files for {component}: {sorted(files)}")


def propose(patch):
    component = patch.stem
    base = os.environ["GITHUB_SHA"]
    run("git", "switch", "--detach", base)
    run("git", "apply", "--index", "--whitespace=nowarn", patch)
    paths = run("git", "diff", "--cached", "--no-renames", "--name-only", "-z")
    title = validate(component, set(paths.rstrip("\0").split("\0")))
    prefix = f"maintenance/{component}-"
    branch = prefix + digest(patch.read_bytes())[:12]
    repo = "repos/" + os.environ["GITHUB_REPOSITORY"]
    if run("gh", "api", repo + "/commits/main", "--jq", ".sha") != base:
        raise RuntimeError("Main changed after verification. Rerun the check on the latest commit.")

    opened = run("gh", "pr", "list", "--base", "main", "--limit", "100",
                 "--json", "headRefName", "--jq", ".[].headRefName").splitlines()
    if any(name.startswith(prefix) for name in opened) or run(
            "gh", "pr", "list", "--head", branch, "--state", "all", "--json", "number", "--jq", ".[].number"):
        print(f"Skipping {component}: a proposal is open or this exact update was already reviewed.")
        run("git", "restore", "--staged", "--worktree", "--", ".")
        return

    # A previous attempt may have pushed successfully and then lost its connection.
    # Only reuse the branch if the previous contents match exactly. Never force push.
    if run("git", "ls-remote", "--heads", "origin", "refs/heads/" + branch):
        run("git", "fetch", "--depth=1", "origin", "refs/heads/" + branch)
        run("git", "diff", "--cached", "--exit-code", "FETCH_HEAD")
        run("git", "restore", "--staged", "--worktree", "--", ".")
    else:
        run("git", "-c", "user.name=github-actions[bot]", "-c",
            "user.email=41898282+github-actions[bot]@users.noreply.github.com", "commit", "-m", title)
        run("git", "-c", "credential.helper=!gh auth git-credential",
            "push", "origin", "HEAD:refs/heads/" + branch)

    report = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
    print(run("gh", "pr", "create", "--base", "main", "--head", branch, "--title", title, "--body",
              f"See the [upstream version checks]({report}). Review the diff and full CI before merging. "
              "This update requires manual review and does not publish a release."))
    # GitHub suppresses recursive workflow triggers for pushes made with GITHUB_TOKEN.
    print(run("gh", "workflow", "run", "ci.yml", "--ref", branch, "-f", "publish=false"))


if __name__ == "__main__":
    if os.environ["GITHUB_REF"] != "refs/heads/main" or run("git", "status", "--porcelain"):
        raise RuntimeError("Expected a clean checkout of main")
    for item in sorted(Path(sys.argv[1]).glob("*.patch")):
        propose(item)
