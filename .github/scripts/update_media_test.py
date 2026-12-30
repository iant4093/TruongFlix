import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import update_common as common
import update_media as media


class MediaUpdates(unittest.TestCase):
    def test_renderer_drift_requires_review_before_an_upgrade(self):
        archive = io.BytesIO()
        revision = "a" * 40
        with tarfile.open(fileobj=archive, mode="w:gz") as tar:
            member = tarfile.TarInfo(f"mpv-{revision}/video/out/gpu_next/video.c")
            content = b"// The overlay implementation was replaced.\n"
            member.size = len(content)
            tar.addfile(member, io.BytesIO(content))
        with patch.object(media, "fetch", return_value=archive.getvalue()):
            with self.assertRaisesRegex(ValueError, "subtitle patch"):
                media.source("mpv-player/mpv", revision)

    def test_numeric_versions(self):
        self.assertTrue(common.newer("9.1", "9.0.3"))
        self.assertTrue(common.newer("v2.9.10", "v2.9.9"))
        self.assertFalse(common.newer("20261111", "20261210"))

    def test_require_upstream_checksum_and_exact_contents(self):
        asset = {"name": "helper", "size": 1}
        with self.assertRaises(ValueError):
            common.asset_hash({"assets": [asset]}, "helper")
        with patch("subprocess.check_output", return_value=b"different"):
            with self.assertRaises(ValueError):
                common.fetch("https://example.org/helper", common.digest(b"original"))

    def test_only_upgrade_mac_player_to_descendant(self):
        for status in ("behind", "diverged", "ahead"):
            pins = {"mpvMac": {"revision": "a" * 40}, "libplacebo": {"tag": "v1.1"}}
            with patch.object(media, "release", return_value={"tag_name": "v1.1"}), \
                    patch.object(media, "commit", return_value="b" * 40), \
                    patch.object(media, "api", return_value={"status": status}), \
                    patch.object(media, "source", return_value="c" * 64):
                media.mac_player(pins)
            self.assertEqual(pins["mpvMac"]["revision"], ("b" if status == "ahead" else "a") * 40)

    def test_no_partial_update_if_architecture_disappears(self):
        with tempfile.TemporaryDirectory() as tmp:
            pin = Path(tmp) / "versions.json"
            before = media.PINS.read_bytes()
            pin.write_bytes(before)
            with patch.object(media, "PINS", pin), patch.object(media, "mac_player"), \
                    patch.object(media, "windows_player"), \
                    patch.object(media, "ffmpeg", side_effect=lambda p: p.update(ffmpeg={"version": "99"})), \
                    patch.object(media, "release", return_value={"tag_name": "2099.01.01", "assets": []}):
                with self.assertRaises(ValueError):
                    media.refresh(write=True)
            self.assertEqual(before, pin.read_bytes())

    def test_all_shipped_files_are_pinned(self):
        pins = json.loads(media.PINS.read_text())
        for key in ("mpvMac", "mpvWindows", "ffmpeg", "ffmpegWindows"):
            self.assertRegex(pins[key]["sha256"], r"^[0-9a-f]{64}$")
        for key, count in (("ytDlp", 4), ("deno", 5)):
            self.assertEqual(len(pins[key]["assets"]), count)
            for group in ("assets", "licenses"):
                for checksum in pins[key][group].values():
                    self.assertRegex(checksum, r"^[0-9a-f]{64}$")
