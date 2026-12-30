"""Propose verified media helper upgrades. A normal invocation only reports changes."""
import argparse
import copy
import io
import json
import re
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

from update_common import ROOT, api, asset_hash, digest, fetch, newer, release

PINS = ROOT / "scripts/media-versions.json"
FFMPEG_KEY = "FCF986EA15E6E293A5644F10B4322F04D67658D8"
FFMPEG = "https://ffmpeg.org/releases"
VERSION = r"\d+\.\d+(?:\.\d+)?"
COMMIT = r"[0-9a-f]{40}"


def commit(repo, tag):
    revision = api(repo, f"commits/{tag}")["sha"]
    if not re.fullmatch(COMMIT, revision):
        raise ValueError(f"Invalid commit for {repo} {tag}")
    return revision


def source(repo, revision):
    data = fetch(f"https://codeload.github.com/{repo}/tar.gz/{revision}")
    if repo == "mpv-player/mpv":
        # Recheck our macOS overlay change before proposing a new renderer.
        # Read only the affected file. Never unpack arbitrary archive paths.
        name = "video/out/gpu_next/video.c"
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive, tempfile.TemporaryDirectory() as tmp:
            try:
                member = archive.getmember(f"mpv-{revision}/{name}")
            except KeyError as error:
                raise ValueError("Review the macOS subtitle patch. The mpv renderer moved.") from error
            if not member.isfile() or member.size > 2 * 1024 * 1024:
                raise ValueError("Unexpected mpv renderer source")
            dest = Path(tmp) / name
            dest.parent.mkdir(parents=True)
            dest.write_bytes(archive.extractfile(member).read())
            patch = Path(__file__).with_name("mpv-macos-subtitles.patch").resolve()
            if subprocess.run(["git", "apply", "--check", patch], cwd=tmp, capture_output=True).returncode:
                raise ValueError("Review the macOS subtitle patch before upgrading mpv.")
    return digest(data)


def mac_player(pins):
    repo = "mpv-player/mpv"
    old = pins["mpvMac"]["revision"]
    tag = release(repo, "v" + VERSION)["tag_name"]
    revision = commit(repo, tag)
    # A feature needed by the embedded renderer can be newer than a stable tag.
    # Never trade that revision for an earlier release or another release branch.
    if revision != old:
        comparison = api(repo, f"compare/{old}...{revision}?per_page=1")
        if comparison["status"] == "ahead":
            pins["mpvMac"] = {"revision": revision, "sha256": source(repo, revision)}
        else:
            print(f"Keeping mpv {old[:10]}: {tag} does not include it.")

    repo = "haasn/libplacebo"
    tag = release(repo, "v" + VERSION)["tag_name"]
    if newer(tag, pins["libplacebo"]["tag"]):
        pins["libplacebo"] = {"tag": tag, "revision": commit(repo, tag)}


def windows_player(pins):
    repo = "shinchiro/mpv-winbuild-cmake"
    item = release(repo, r"\d{8}")
    version = item["tag_name"]
    if not newer(version, pins["mpvWindows"]["version"]):
        return
    name, = [a["name"] for a in item["assets"]
             if re.fullmatch(rf"mpv-dev-x86_64-{version}-git-[0-9a-f]+\.7z", a["name"])]
    checksum = asset_hash(item, name)
    with tempfile.TemporaryDirectory() as tmp:
        archive = Path(tmp) / name
        archive.write_bytes(fetch(f"https://github.com/{repo}/releases/download/{version}/{name}", checksum))
        # Read only the DLL into memory. Nothing from the release is executed here.
        tool = shutil.which("7zz") or shutil.which("7z")
        args = [tool, "e", "-so", archive] if tool else ["bsdtar", "-xOf", archive]
        dll = subprocess.check_output([*args, "libmpv-2.dll"], timeout=90)
        if not dll.startswith(b"MZ"):
            raise ValueError("Expected libmpv-2.dll missing from Windows archive")
    pins["mpvWindows"] = {"version": version, "asset": name, "sha256": checksum, "dllSha256": digest(dll)}


def verify_ffmpeg(archive):
    with tempfile.TemporaryDirectory() as tmp:
        tar = Path(tmp) / archive
        sig = tar.with_suffix(".xz.asc")
        tar.write_bytes(fetch(f"{FFMPEG}/{archive}"))
        sig.write_bytes(fetch(f"{FFMPEG}/{sig.name}"))
        gpg = ["gpg", "--no-options", "--homedir", tmp, "--batch", "--no-autostart"]
        subprocess.run([*gpg, "--import"], input=fetch("https://ffmpeg.org/ffmpeg-devel.asc"), check=True)
        status = subprocess.check_output([*gpg, "--status-fd", "1", "--verify", sig, tar], text=True)
        if not any(line.startswith("[GNUPG:] VALIDSIG ") and FFMPEG_KEY in line.split()[2:]
                   for line in status.splitlines()):
            raise ValueError("FFmpeg archive was not signed by the expected release key")
        return digest(tar.read_bytes())


def ffmpeg(pins):
    versions = re.findall(r'href="ffmpeg-(' + VERSION + r')\.tar\.xz"', fetch(FFMPEG + "/").decode())
    latest = max(versions, key=lambda s: tuple(map(int, s.split("."))))
    if newer(latest, pins["ffmpeg"]["version"]):
        checksum = verify_ffmpeg(f"ffmpeg-{latest}.tar.xz")
        pins["ffmpeg"] = {"version": latest, "sha256": checksum}

    # The Windows server ships the full build with its matching source.
    item = release("GyanD/codexffmpeg", VERSION)
    tag = item["tag_name"]
    if newer(tag, pins["ffmpegWindows"]["version"]):
        checksum = asset_hash(item, f"ffmpeg-{tag}-essentials_build.zip")
        repo = "FFmpeg/FFmpeg"
        revision = commit(repo, "n" + tag)
        pins["ffmpegWindows"] = {"version": tag, "sha256": checksum, "revision": revision,
                                 "sourceSha256": source(repo, revision)}


def trailers(pins):
    for key, repo, pattern in [("ytDlp", "yt-dlp/yt-dlp", r"\d{4}\.\d{2}\.\d{2}"),
                               ("deno", "denoland/deno", "v" + VERSION)]:
        pin = pins[key]
        item = release(repo, pattern)
        tag = item["tag_name"]
        if newer(tag, pin["version"]):
            pin["assets"] = {name: asset_hash(item, name) for name in pin["assets"]}
            pin["licenses"] = {name: digest(fetch(f"https://raw.githubusercontent.com/{repo}/{tag}/{name}"))
                               for name in pin["licenses"]}
            pin["version"] = tag


def refresh(write=False):
    old = json.loads(PINS.read_text())
    pins = copy.deepcopy(old)
    for update in (mac_player, windows_player, ffmpeg, trailers):
        update(pins)
    for key, value in pins.items():
        if value != old[key]:
            label = next(name for name in ("version", "tag", "revision") if name in value)
            print(f"{key}: {old[key][label]} -> {value[label]}")
    if old == pins:
        print("All supported media helpers are current.")
    elif write:
        PINS.write_text(json.dumps(pins, indent=2) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="Update the pins after all checks pass")
    refresh(parser.parse_args().write)
