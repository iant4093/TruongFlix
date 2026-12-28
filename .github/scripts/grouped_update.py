"""Only auto-merge ordinary version bumps in Dependabot's own groups."""
import json
import re
import subprocess
import sys
import tomllib

CARGO = {"src-tauri/Cargo.toml", "server/Cargo.toml"}
NPM = {"package.json", "tv/tests/package.json", "tv/vega/package.json"}
LOCKS = {p.replace("Cargo.toml", "Cargo.lock") for p in CARGO} | {
    p.replace("package.json", "package-lock.json") for p in NPM
}
PATCHES = {"librqbit", "librqbit-utp", "soulseek-rs-lib", "inno"}
VEGA_SDK = {"react", "react-native", "@react-native-community/cli",
            "@react-native/babel-preset", "@react-native/metro-config"}
GROUP = re.compile(r"dependabot/(?:monthly|(?:(?:cargo|npm_and_yarn)/)?(?:[\w./-]+/)?security)-[a-f0-9]+$")
PIN = re.compile(r"(?m)^(\s*(?:- )?uses: [\w./-]+@)[a-f0-9]{40}[ \t]*(?:#[^\n]*)?$")


def normalized(path, text):
    if path.startswith(".github/workflows/"):
        return PIN.sub(r"\1PIN", text)
    data = tomllib.loads(text) if path in CARGO else json.loads(text)
    for scope in [data, *data.get("target", {}).values()]:
        for section in ("dependencies", "devDependencies", "dev-dependencies", "build-dependencies"):
            deps = scope.get(section, {})
            for name, spec in deps.items():
                if name in PATCHES or (path == "tv/vega/package.json" and name in VEGA_SDK):
                    continue
                obj, key = (spec, "version") if isinstance(spec, dict) else (deps, name)
                version = re.fullmatch(r"([\^~=]?)(\d+)(?:\.(\d+)(?:\.(\d+))?)?", obj.get(key, ""))
                if version:
                    # Rust's 0.x releases can break compatibility on a minor bump.
                    prefix, major, minor, patch = version.groups()
                    obj[key] = (prefix, major, minor if major == "0" else None,
                                patch if (major, minor) == ("0", "0") else None)
    return data


def eligible(branch, paths, read):
    actions = re.fullmatch(r"dependabot/github_actions/actions-[a-f0-9]+", branch)
    if not paths or not (actions or GROUP.fullmatch(branch)):
        return False
    for path in paths:
        if actions:
            if not re.fullmatch(r"\.github/workflows/[\w-]+\.ya?ml", path):
                return False
        elif path in LOCKS:
            continue
        elif path not in CARGO | NPM:
            return False
        if normalized(path, read("HEAD^1", path)) != normalized(path, read("HEAD", path)):
            return False
    return True


if __name__ == "__main__":
    def git(*args):
        return subprocess.check_output(["git", *args], text=True)

    changed = git("diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD").strip("\0")
    sys.exit(0 if eligible(sys.argv[1], changed.split("\0"), lambda rev, p: git("show", f"{rev}:{p}")) else 1)
