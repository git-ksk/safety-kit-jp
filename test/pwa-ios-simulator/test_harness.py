"""Fast regressions for the isolated test harness, not a substitute for XCTest."""
from pathlib import Path
import tempfile
import unittest

from accept import (
    assert_offline, assert_online, certificates, has_shell_evidence, saved_shell_state, serve,
)


class HarnessTests(unittest.TestCase):
    def test_local_https_origin_really_stops_and_reopens(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            (root / "deployment-revision.txt").write_text("first\n")
            ca, tls = certificates(root)
            with serve(root, tls) as server:
                port = server.server_port
                assert_online(port, ca, "first")
                with self.assertRaisesRegex(RuntimeError, "still accepts connections"):
                    assert_offline(port)
            assert_offline(port)
            (root / "deployment-revision.txt").write_text("second\n")
            with serve(root, tls, port):
                assert_online(port, ca, "second")
            assert_offline(port)

    def test_nested_worker_files_alone_are_not_an_update(self):
        with tempfile.TemporaryDirectory() as scratch:
            clip = Path(scratch)
            storage = clip / "Storage/Default/key/key"
            cache = storage / "CacheStorage/cacheslist"
            cache.parent.mkdir(parents=True)
            scripts = storage / "ServiceWorkers/Scripts/V1/a/b"
            scripts.mkdir(parents=True)
            old, new, data = (b"safety-kit-shelters-shell-v81", b"safety-kit-shelters-shell-v83",
                              b"safety-kit-shelters-data-v1")
            (scripts / "first").write_bytes(old)
            cache.write_bytes(old + b"\0" + data)
            self.assertTrue(has_shell_evidence(saved_shell_state(clip), old))
            self.assertFalse(has_shell_evidence(saved_shell_state(clip), new))

            (scripts / "candidate").write_bytes(new)
            cache.write_bytes(old + b"\0" + new + b"\0" + data)
            self.assertFalse(has_shell_evidence(saved_shell_state(clip), new))
            cache.write_bytes(new + b"\0" + data)
            self.assertTrue(has_shell_evidence(saved_shell_state(clip), new))
            cache.write_bytes(new)
            self.assertFalse(has_shell_evidence(saved_shell_state(clip), new))


if __name__ == "__main__":
    unittest.main()
