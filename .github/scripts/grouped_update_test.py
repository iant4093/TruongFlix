import unittest
from grouped_update import eligible


class GroupedUpdateTest(unittest.TestCase):
    def allow(self, branch, path, before="", after=""):
        return eligible("dependabot/" + branch, [path], lambda rev, _: before if rev == "HEAD^1" else after)

    def test_groups(self):
        for path in ["package-lock.json", "tv/vega/package-lock.json", "tv/tests/package-lock.json",
                     "server/Cargo.lock", "src-tauri/Cargo.lock"]:
            self.assertTrue(self.allow("monthly-123abcd", path))
        self.assertTrue(self.allow("cargo/src-tauri/security-789", "src-tauri/Cargo.lock"))
        self.assertTrue(self.allow("npm_and_yarn/security-abc", "package-lock.json"))
        self.assertFalse(self.allow("cargo/src-tauri/sha2-0.11.0", "src-tauri/Cargo.lock"))
        self.assertFalse(self.allow("monthly-123", "src-tauri/src/lib.rs"))

    def test_manifests(self):
        for path, old in [
            ("package.json", '{"dependencies":{"react":"^18.3.0"}}'),
            ("server/Cargo.toml", '[dependencies]\nexample = {version = "=18.3.0"}'),
        ]:
            self.assertTrue(self.allow("monthly-12", path, old, old.replace("18.3", "18.4")))
            self.assertFalse(self.allow("monthly-12", path, old, old.replace("18.", "19.")))
        old = '[dependencies]\nlibrqbit = "9.0"'
        self.assertFalse(self.allow("monthly-12", "src-tauri/Cargo.toml", old, old.replace("9.0", "9.1")))
        old = '[dependencies]\nsha2 = "0.10.8"'
        self.assertTrue(self.allow("monthly-12", "server/Cargo.toml", old, old.replace("10.8", "10.9")))
        self.assertFalse(self.allow("monthly-12", "server/Cargo.toml", old, old.replace("10.8", "11.0")))

    def test_vega_requires_its_own_sdk_versions(self):
        for name in ("react", "react-native", "@react-native/metro-config", "@react-native-community/cli"):
            old = '{"dependencies":{"' + name + '":"19.2.0"}}'
            updated = old.replace("19.2", "19.3")
            self.assertFalse(self.allow("monthly-123", "tv/vega/package.json", old, updated))
            self.assertTrue(self.allow("monthly-123", "package.json", old, updated))

    def test_only_action_pins(self):
        old = "  - uses: actions/checkout@" + "a" * 40 + " # v7"
        new = old.replace("a" * 40, "b" * 40).replace("v7", "v8")
        args = ("github_actions/actions-abcd", ".github/workflows/ci.yml", old)
        self.assertTrue(self.allow(*args, new))
        self.assertFalse(self.allow(*args, new + "\n  - run: something"))
        self.assertFalse(self.allow(*args, new.replace("checkout", "other")))
        self.assertFalse(self.allow("monthly-aaa", args[1], old, new))
