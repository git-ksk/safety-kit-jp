"""Fast regressions for the isolated test harness, not a substitute for XCTest."""
import json
from pathlib import Path
import tempfile
import unittest

from accept import (
    BASEMAP_CSP, SHELTER_CSP, assert_offline, assert_online, certificates, has_shell_evidence,
    saved_shell_state, serve, site,
)


class HarnessTests(unittest.TestCase):
    def test_accepts_exact_old_and_new_shelters_profiles_only(self):
        with tempfile.TemporaryDirectory() as scratch:
            def tree(name, version, policy, *, has_map):
                root = Path(scratch) / name
                app = root / "app"
                app.mkdir(parents=True)
                (root / "deployment-revision.txt").write_text(f"{version:040x}\n")
                controls = '<div id="basemap-show"></div><div id="basemap-view"></div>' if has_map else ""
                (app / "index.html").write_text(
                    f'<html data-profile="shelters-only"><meta http-equiv="Content-Security-Policy" '
                    f'content="{policy}">{controls}</html>')
                (app / "manifest.webmanifest").write_text(json.dumps(
                    {"display": "standalone", "short_name": "避難場所検索"}))
                (app / "service-worker.js").write_text(f'const C = "safety-kit-shelters-shell-v{version}";')
                if has_map:
                    for file in ("basemap.js", "basemap-ui.js", "basemap.css",
                                 "vendor/leaflet-1.9.4/leaflet.js", "vendor/leaflet-1.9.4/leaflet.css"):
                        path = app / file
                        path.parent.mkdir(exist_ok=True, parents=True)
                        path.touch()
                return root

            old = tree("old", 87, SHELTER_CSP, has_map=False)
            new = tree("new", 88, BASEMAP_CSP, has_map=True)
            self.assertEqual(site(old).shell, b"safety-kit-shelters-shell-v87")
            self.assertEqual(site(new).shell, b"safety-kit-shelters-shell-v88")
            for root in (tree("no-assets", 88, BASEMAP_CSP, has_map=False),
                         tree("unexpected-assets", 87, SHELTER_CSP, has_map=True)):
                with self.assertRaisesRegex(ValueError, "matching shelters-only CSP"):
                    site(root)
            relaxed = BASEMAP_CSP.replace("https://cyberjapandata.gsi.go.jp", "*")
            with self.assertRaisesRegex(ValueError, "exact shelters-only CSP"):
                site(tree("wildcard", 88, relaxed, has_map=True))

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
