"""Shared download and release checks for the monthly maintenance job."""
import hashlib
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def fetch(url, checksum=None):
    data = subprocess.check_output([
        "curl", "--proto", "=https", "-fsSL", "--retry", "3", "--max-time", "180",
        "-A", "TruongFlix-maintenance (github.com/iant4093/TruongFlix)", url,
    ])
    if not data or (checksum is not None and digest(data) != checksum):
        raise ValueError(f"Empty file or checksum mismatch for {url}")
    return data


def digest(data):
    return hashlib.sha256(data).hexdigest()


def api(repo, resource):
    return json.loads(subprocess.check_output(["gh", "api", f"repos/{repo}/{resource}"]))


def release(repo, pattern):
    item = api(repo, "releases/latest")
    if item["draft"] or item["prerelease"] or not re.fullmatch(pattern, item["tag_name"]):
        raise ValueError(f"Unexpected release for {repo}: {item['tag_name']}")
    return item


def asset_hash(item, name):
    match, = [asset for asset in item["assets"] if asset["name"] == name]
    value = match.get("digest") or ""
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", value) or match["size"] <= 0:
        raise ValueError(f"No published SHA-256 for {name}")
    return value.removeprefix("sha256:")


def newer(candidate, installed):
    def parts(value):
        return tuple(map(int, value.removeprefix("v").split(".")))
    return parts(candidate) > parts(installed)
