"""Tests for scripts/install.sh (standard library only: python3 -m unittest discover tests)."""
import json
import os
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
INSTALL = os.path.join(HERE, "..", "scripts", "install.sh")
OTHER = {"global": {"cmd-k": "something.else"}, "mod:other": {"tab": "other.thing"}}


def run(home: str, *args: str) -> subprocess.CompletedProcess:
    # A PATH without herdr-app, claude or agy: the script only warns about them.
    env = {"HERDR_APP_HOME": home, "PATH": "/usr/bin:/bin", "HOME": home}
    return subprocess.run(["bash", INSTALL, *args], env=env, capture_output=True, text=True, timeout=60)


class InstallKeys(unittest.TestCase):
    """Audit 2026-12-03 L3: keys.json (the person's whole keymap, not only ours) is replaced in one
    step, never emptied and then written, so a failure part-way can't leave it cut short."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = self.tmp.name
        self.keys = os.path.join(self.home, "keys.json")
        with open(self.keys, "w", encoding="utf-8") as f:
            json.dump(OTHER, f)

    def tearDown(self):
        self.tmp.cleanup()

    def read_keys(self):
        with open(self.keys, encoding="utf-8") as f:
            return json.load(f)

    def test_install_adds_our_keys_beside_the_others_in_a_new_file(self):
        before = os.stat(self.keys).st_ino
        r = run(self.home)
        self.assertEqual(r.returncode, 0, r.stderr)
        keys = self.read_keys()
        self.assertEqual(keys["global"]["cmd-k"], "something.else")
        self.assertEqual(keys["global"]["cmd-shift-t"], "mod.open:herdr-chat")
        self.assertEqual(keys["mod:other"], OTHER["mod:other"])
        self.assertNotEqual(os.stat(self.keys).st_ino, before, "keys.json is replaced, not rewritten in place")
        self.assertEqual([n for n in os.listdir(self.home) if n.startswith("keys.json.")], [], "no temp file left")

    def test_a_second_install_leaves_an_unchanged_keys_json_alone(self):
        # Herdr rebuilds its keymap on every write of keys.json, dropping the chat's own bindings.
        self.assertEqual(run(self.home).returncode, 0)
        before = os.stat(self.keys)
        self.assertEqual(run(self.home).returncode, 0)
        after = os.stat(self.keys)
        self.assertEqual((after.st_ino, after.st_mtime_ns), (before.st_ino, before.st_mtime_ns))

    def test_the_file_keeps_its_mode(self):
        os.chmod(self.keys, 0o640)
        self.assertEqual(run(self.home).returncode, 0)
        self.assertEqual(os.stat(self.keys).st_mode & 0o777, 0o640)

    def test_remove_takes_out_only_our_keys_in_a_new_file(self):
        self.assertEqual(run(self.home).returncode, 0)
        before = os.stat(self.keys).st_ino
        r = run(self.home, "--remove")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.read_keys(), OTHER)
        self.assertNotEqual(os.stat(self.keys).st_ino, before, "keys.json is replaced, not rewritten in place")
        self.assertFalse(os.path.exists(os.path.join(self.home, "mods", "herdr-chat")))


if __name__ == "__main__":
    unittest.main()
