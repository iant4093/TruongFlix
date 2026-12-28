import io
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from propose_updates import validate
import update_vendor as vendor


class VendorUpdates(unittest.TestCase):
    def test_the_build_uses_every_patched_crate(self):
        vendor.verify_patches()

    def test_stay_on_compatible_releases(self):
        versions = {v: {"yanked": v == "1.5.0"} for v in ("0.7.6", "0.8.0", "1.4.1", "1.5.0", "2.0.0")}
        self.assertEqual(vendor.candidate("0.7.2", versions), ("0.7.6", "2.0.0"))
        self.assertEqual(vendor.candidate("1.4.0", versions), ("1.4.1", "2.0.0"))
        self.assertEqual(vendor.candidate("3.0.0", versions), ("3.0.0", "3.0.0"))

    def test_preserve_both_upstream_and_local_changes(self):
        original = b"start\ncode\nend\n"
        local = original.replace(b"code", b"custom")
        new = original + b"upstream\n"
        self.assertEqual(vendor.replay("main.rs", original, local, new), local + b"upstream\n")
        for conflict in (b"unrelated\n", original + original):
            with self.assertRaises(ValueError):
                vendor.replay("main.rs", original, local, conflict)

    def test_new_source_omissions_and_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            old = {"lib.rs": b"old", "examples/example.rs": b"old"}
            new = {"src/new.rs": b"added", "webui/code": b"web", "examples/example.rs": b"changes"}
            (folder / "lib.rs").write_bytes(b"old")
            self.assertEqual(vendor.changes(folder, old, new),
                             {folder / "lib.rs": None, folder / "src/new.rs": b"added"})
            (folder / "lib.rs").write_bytes(b"local")
            with self.assertRaises(ValueError):
                vendor.changes(folder, old, new)

    def test_reject_unsafe_archive_paths(self):
        for name in ("../outside", "/tmp/path", "inno-1.0.0/../../file", "inno-1.0.0/.git/config"):
            data = io.BytesIO()
            with tarfile.open(mode="w:gz", fileobj=data) as tar:
                tar.addfile(tarfile.TarInfo(name))
            with patch.object(vendor, "fetch", return_value=data.getvalue()):
                with self.assertRaises(ValueError):
                    vendor.unpack("inno", "1.0.0", "ignored")

    def test_rollback_if_cargo_cannot_use_patches(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp)
            crate = app / "vendor/inno"
            crate.mkdir(parents=True)
            old = b'[package]\nversion = "0.7.0"\n'
            new = old.replace(b"0.7.0", b"0.7.1")
            (crate / "Cargo.toml").write_bytes(old)
            (crate / "PATCHES.md").write_text("# inno 0.7.0")
            (app / "Cargo.toml").write_text('inno = "=0.7.0"')
            (app / "Cargo.lock").write_text("original")
            versions = {v: {"yanked": False, "checksum": ""} for v in ("0.7.0", "0.7.1")}

            def fail(*args, **kwargs):
                (app / "Cargo.lock").write_text("changed")
                raise subprocess.CalledProcessError(1, "cargo")

            with patch.object(vendor, "APP", app), patch.object(vendor, "verify_patches"), \
                    patch.object(vendor, "releases", return_value=versions), \
                    patch.object(vendor, "unpack", side_effect=[
                        {"Cargo.toml": old}, {"Cargo.toml": new, "src/new.rs": b"test"}]), \
                    patch("subprocess.run", side_effect=fail):
                with self.assertRaises(subprocess.CalledProcessError):
                    vendor.refresh("inno", write=True)
            self.assertEqual((crate / "Cargo.toml").read_bytes(), old)
            self.assertFalse((crate / "src/new.rs").exists())
            self.assertEqual((crate / "PATCHES.md").read_text(), "# inno 0.7.0")
            self.assertEqual((app / "Cargo.toml").read_text(), 'inno = "=0.7.0"')
            self.assertEqual((app / "Cargo.lock").read_text(), "original")

    def test_propose_only_one_crate_at_a_time(self):
        files = {"src-tauri/Cargo.lock", "src-tauri/vendor/inno/Cargo.toml"}
        self.assertIn("inno", validate("inno", files))
        with self.assertRaises(ValueError):
            validate("inno", files | {"src-tauri/vendor/librqbit/src/lib.rs"})
