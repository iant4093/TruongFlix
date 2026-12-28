"""Refresh one patched crate, keeping the changes against its published sources."""
import argparse
import difflib
import io
import json
import re
import subprocess
import tarfile
import tomllib
from pathlib import PurePosixPath

from update_common import ROOT, fetch

APP = ROOT / "src-tauri"
CRATES = ("librqbit", "inno", "soulseek-rs-lib")
UTP = "librqbit-utp"


def manifest(path):
    return tomllib.loads(path.read_text())


def verify_patches():
    """A green build using an unmodified registry copy is not sufficient."""
    cargo = manifest(APP / "Cargo.toml")
    patches = cargo["patch"]["crates-io"]
    packages = manifest(APP / "Cargo.lock")["package"]
    for name in (*CRATES, UTP):
        entries = [p for p in packages if p["name"] == name]
        if len(entries) != 1:
            raise ValueError(f"Expected exactly one copy of {name} in Cargo.lock")
        entry = entries[0]
        if name == UTP:
            rev = patches[name]["rev"]
            expected = f"git+https://github.com/ikatson/librqbit-utp?rev={rev}#{rev}"
            if entry.get("source") != expected or cargo["dependencies"][name] != "=" + entry["version"]:
                raise ValueError("The pinned uTP fix is missing from Cargo.lock")
        else:
            path = f"vendor/{name}"
            local = manifest(APP / path / "Cargo.toml")["package"]
            if (patches[name] != {"path": path} or "source" in entry or
                    local["name"] != name or local["version"] != entry["version"]):
                raise ValueError(f"Cargo must use the patched copy of {name}")


def releases(name):
    crate = json.loads(fetch(f"https://crates.io/api/v1/crates/{name}"))
    return {item["num"]: item for item in crate["versions"] if re.fullmatch(r"\d+\.\d+\.\d+", item["num"])}


def version_key(version):
    return tuple(map(int, version.split(".")))


def candidate(current, versions):
    def compatibility(version):
        major, minor, patch = version_key(version)
        return (major,) if major else (0, minor) if minor else (0, 0, patch)

    stable = [v for v, item in versions.items() if not item["yanked"]]
    latest = max([current, *stable], key=version_key)
    allowed = [v for v in stable if compatibility(v) == compatibility(current)]
    return max([current, *allowed], key=version_key), latest


def unpack(name, version, checksum):
    prefix = f"{name}-{version}/"
    archive = fetch(f"https://static.crates.io/crates/{name}/{name}-{version}.crate", checksum)
    files = {}
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        for entry in tar:
            if entry.isdir():
                continue
            relative = entry.name.removeprefix(prefix)
            path = PurePosixPath(relative)
            if (not entry.isfile() or not entry.name.startswith(prefix) or path.is_absolute()
                    or ".." in path.parts or ".git" in path.parts or "\\" in relative
                    or str(path) != relative or relative in files):
                raise ValueError(f"Unexpected archive entry {entry.name}")
            files[relative] = tar.extractfile(entry).read()
    package = tomllib.loads(files["Cargo.toml"].decode())["package"]
    if (package["name"], package["version"]) != (name, version):
        raise ValueError(f"Wrong crate for {name} {version}")
    return files


def replay(name, original, local, upstream):
    if original == local:
        return upstream
    if upstream in (original, local):
        return local
    # Include three unchanged lines on either side. Never guess at a conflict
    # or take the first match when identical code occurs in multiple places.
    before, after = original.splitlines(True), local.splitlines(True)
    changes = difflib.SequenceMatcher(None, before, after, autojunk=False)
    for block in changes.get_grouped_opcodes(3):
        start, end = block[0], block[-1]
        context = b"".join(before[start[1]:end[2]])
        replacement = b"".join(after[start[3]:end[4]])
        if not context or upstream.count(context) != 1:
            raise ValueError(f"{name}:{start[1]+1} needs a manual patch review")
        upstream = upstream.replace(context, replacement, 1)
    return upstream


def changes(folder, old, new):
    result = {}
    for path, data in old.items():
        current = folder / path
        if not current.is_file():
            continue  # Keep intentionally omitted examples, tests and web assets omitted.
        local = current.read_bytes()
        if path not in new:
            if local != data:
                raise ValueError(f"Upstream removed patched file {path}")
            result[current] = None
        else:
            updated = replay(path, data, local, new[path])
            if updated != local:
                result[current] = updated
    for path in new.keys() - old.keys():
        if path.startswith("src/") or path == "build.rs" or path.startswith(("LICENSE", "COPYING")):
            if (folder / path).exists():
                raise ValueError(f"New upstream file conflicts with {path}")
            result[folder / path] = new[path]
    return result


def write_files(files):
    for path, data in files.items():
        if data is None:
            path.unlink(missing_ok=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)


def refresh(name, write=False):
    verify_patches()
    folder = APP / "vendor" / name
    old = manifest(folder / "Cargo.toml")["package"]["version"]
    versions = releases(name)
    new, latest = candidate(old, versions)
    if latest != new:
        print(f"::notice::{name} {latest} is a breaking release and needs a separate review.")
    if name == "librqbit":
        pin = manifest(APP / "Cargo.toml")["dependencies"][UTP].removeprefix("=")
        _, newest = candidate(pin, releases(UTP))
        if newest != pin:
            print(f"::warning::Review {UTP} {newest} for the ringbuf fix before removing the git pin.")
    if new == old:
        print(f"{name} {old} is current on its compatible release line.")
        return
    if any(p.is_symlink() for p in (folder, *folder.rglob("*"))):
        raise ValueError("Expected regular files in the patched crate")
    original, upstream = (unpack(name, v, versions[v]["checksum"]) for v in (old, new))
    updated = changes(folder, original, upstream)
    notes = folder / "PATCHES.md"
    updated[notes] = notes.read_text().replace(f"{name} {old}", f"{name} {new}").replace(
        f"{name}-{old}", f"{name}-{new}").encode()
    patched = sum((folder / p).is_file() and (folder / p).read_bytes() != data
                  for p, data in original.items())
    print(f"{name} {old} -> {new}. Reapplied changes to {patched} patched files.")
    if not write:
        return
    cargo = APP / "Cargo.toml"
    line = f'{name} = "={old}"'
    if line in cargo.read_text():
        updated[cargo] = cargo.read_text().replace(line, f'{name} = "={new}"').encode()
    backup = {p: p.read_bytes() if p.exists() else None for p in (*updated, APP / "Cargo.lock")}
    try:
        write_files(updated)
        # Only refresh path dependencies and the dependencies they actually require.
        subprocess.run(["cargo", "update", "--workspace", "--manifest-path", cargo], check=True)
        verify_patches()
    except BaseException:
        write_files(backup)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("crate", choices=CRATES)
    parser.add_argument("--write", action="store_true", help="Apply clean patches and resolve the lockfile")
    args = parser.parse_args()
    refresh(args.crate, args.write)
