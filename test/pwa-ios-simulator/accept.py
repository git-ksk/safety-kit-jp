#!/usr/bin/env python3
"""Drive the same isolated, shelters-only PWA acceptance suite on Mac and CI."""
import argparse
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import plistlib
import re
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
from threading import Thread
import time
import urllib.parse
import urllib.request

HERE = Path(__file__).resolve().parent
SIM_RUNNER = HERE.parents[1] / "packages/pwa/qa/run_simulator.py"
DEFAULT_DEVICE = "com.apple.CoreSimulator.SimDeviceType.iPhone-17"
DEFAULT_RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-26-5"
SHELL_NAME = rb"safety-kit-shelters-shell-v[0-9]+"
DATA_NAME = b"safety-kit-shelters-data-v1"
HOKKAIDO = re.compile(r"^/app/data/(?:v2/)?01\.json$")
UUID = r"[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}"
TLS_HOST = "127.0.0.1"
CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; "
       "connect-src {connect}; img-src {image}; "
       "object-src 'none'; base-uri 'none'; form-action 'none'")
SHELTER_CSP = CSP.format(connect="'self'", image="'self' data:")
BASEMAP_CSP = CSP.format(connect="'self' https://cyberjapandata.gsi.go.jp",
                         image="'self' data: blob:")


@dataclass(frozen=True)
class Site:
    root: Path
    revision: str
    shell: bytes


def site(root):
    root = root.resolve(strict=True)
    revision = (root / "deployment-revision.txt").read_text().strip()
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("Invalid deployment revision in QA tree")
    html = (root / "app/index.html").read_text()
    policies = re.findall(r'<meta http-equiv="Content-Security-Policy" content="([^"]*)">', html)
    if ('data-profile="shelters-only"' not in html or len(policies) != 1
            or policies[0] not in (SHELTER_CSP, BASEMAP_CSP)):
        raise ValueError("QA needs the exact shelters-only CSP with or without the basemap")
    basemap_controls = ('id="basemap-show"', 'id="basemap-view"')
    basemap_assets = ("basemap.js", "basemap-ui.js", "basemap.css",
                      "vendor/leaflet-1.9.4/leaflet.js", "vendor/leaflet-1.9.4/leaflet.css")
    map_parts = ([marker in html for marker in basemap_controls]
                 + [(root / "app" / asset).is_file() for asset in basemap_assets])
    if map_parts != [policies[0] == BASEMAP_CSP] * len(map_parts):
        raise ValueError("QA needs matching shelters-only CSP and basemap controls/assets")
    manifest = json.loads((root / "app/manifest.webmanifest").read_text())
    if manifest["display"] != "standalone" or manifest["short_name"] != "避難場所検索":
        raise ValueError("QA needs the shelters-only Home Screen manifest")
    names = set(re.findall(SHELL_NAME, (root / "app/service-worker.js").read_bytes()))
    if len(names) != 1:
        raise ValueError("Could not identify one shelters-only shell version")
    if (root / "app/data/pet-status.json").exists():
        raise ValueError("A full PWA data tree is not allowed")
    return Site(root, revision, names.pop())


class Handler(SimpleHTTPRequestHandler):
    def send_head(self):
        response = super().send_head()
        # Only record a successful fixture-file response, never arbitrary URLs.
        if response and self.command == "GET" and HOKKAIDO.fullmatch(urllib.parse.urlsplit(self.path).path):
            self.server.hokkaido_gets += 1
        return response

    def end_headers(self):
        # An ordinary browser HTTP-cache hit does not prove offline support.
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *_args):
        pass


class TLSServer(ThreadingHTTPServer):
    def __init__(self, address, handler, tls):
        self.tls = tls
        super().__init__(address, handler)

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(3)
        try:
            return self.tls.wrap_socket(conn, server_side=True), addr
        except OSError:
            conn.close()
            raise


@contextmanager
def serve(root, tls, port=0):
    with TLSServer((TLS_HOST, port), partial(Handler, directory=str(root)), tls) as server:
        server.hokkaido_gets = 0
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(timeout=5)
            if thread.is_alive():
                raise RuntimeError("QA HTTPS server did not stop")


def openssl(*args):
    subprocess.run(["/usr/bin/openssl", *map(str, args)], check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.PIPE, timeout=25)


def certificates(tmp):
    config = tmp / "tls.cnf"
    config.write_text(
        "[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nCN=Safety Kit Simulator QA\n"
        "[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n"
        "subjectKeyIdentifier=hash\n"
        "[leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid:always\n"
        "subjectAltName=DNS:localhost,IP:127.0.0.1\n"
    )
    leaf_config = tmp / "leaf.cnf"
    leaf_config.write_text("[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nCN=localhost\n")
    ca, leaf, req = tmp / "ca.pem", tmp / "leaf.pem", tmp / "leaf.csr"
    ca_key, leaf_key = tmp / "ca-key.pem", tmp / "leaf-key.pem"
    openssl("req", "-x509", "-nodes", "-newkey", "rsa:2048", "-sha256", "-days", "1",
            "-config", config, "-extensions", "ca", "-keyout", ca_key, "-out", ca)
    openssl("req", "-nodes", "-newkey", "rsa:2048", "-config", leaf_config,
            "-keyout", leaf_key, "-out", req)
    openssl("x509", "-req", "-in", req, "-CA", ca, "-CAkey", ca_key, "-CAcreateserial",
            "-days", "1", "-sha256", "-extfile", config, "-extensions", "leaf", "-out", leaf)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(leaf, leaf_key)
    return ca, tls


def sim(*args):
    subprocess.run(["/usr/bin/xcrun", "simctl", *map(str, args)], timeout=35, check=True)


def assert_online(port, ca, revision):
    tls = ssl.create_default_context(cafile=str(ca))
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=tls))
    url = f"https://localhost:{port}/deployment-revision.txt"
    with opener.open(url, timeout=5) as response:
        if response.status != 200 or response.read(128).decode().strip() != revision:
            raise RuntimeError("Wrong QA site revision at loopback HTTPS origin")


def assert_offline(port):
    for host in ("127.0.0.1", "::1"):
        try:
            with socket.create_connection((host, port), timeout=2):
                raise RuntimeError("QA port still accepts connections; not offline")
        except ConnectionRefusedError:
            pass


def xcode_diagnostics(log):
    # Keep attachments and raw logs off CI; show bounded recent build/test actions.
    lines = log.read_text(errors="replace").splitlines()
    errors = [line for line in lines if "error:" in line or "failed (" in line]
    progress = [
        line for line in lines
        if re.search(r"^\s*(?:t = |Test Case |Test Suite |SwiftCompile |CompileSwift |Copy |Touch )", line)
    ]
    for line in errors[-10:] + progress[-12:]:
        print(line[-500:], file=sys.stderr)


def xctest(method, udid, tmp):
    xcresult = tmp / f"{method}.xcresult"
    build = [
        "/usr/bin/xcodebuild", "-project", str(HERE / "PWAQA.xcodeproj"),
        "-scheme", "PWAQA", "-destination", f"platform=iOS Simulator,id={udid}",
        "-derivedDataPath", str(tmp / "DerivedData"), "-jobs", "2", "-parallel-testing-enabled", "NO",
        "-maximum-concurrent-test-simulator-destinations", "1", "-resultBundlePath", str(xcresult),
        "SWIFT_ENABLE_EXPLICIT_MODULES=NO", f"-only-testing:PWATests/PWAAcceptance/{method}", "test",
    ]
    print(f"RUN {method}", flush=True)
    log = tmp / f"{method}.log"
    timeout = 540 if method == "testInstallAndSave" else 300
    try:
        with log.open("w") as stream:
            done = subprocess.run(build, stdout=stream, stderr=subprocess.STDOUT, timeout=timeout)
    except subprocess.TimeoutExpired:
        xcode_diagnostics(log)
        raise RuntimeError(f"{method}: xcodebuild did not finish within {timeout}s") from None
    if done.returncode != 0:
        xcode_diagnostics(log)
        raise RuntimeError(f"{method}: xcodebuild failed (exit {done.returncode})")
    output = subprocess.check_output([
        "/usr/bin/xcrun", "xcresulttool", "get", "test-results", "summary", "--path", str(xcresult),
    ], timeout=30, text=True)
    summary = json.loads(output)
    if not (summary.get("totalTestCount") == 1 and summary.get("passedTests") == 1
            and all(summary.get(key) == 0 for key in ("failedTests", "skippedTests", "expectedFailures"))):
        raise RuntimeError(f"{method}: not exactly one non-skipped passing test")
    print(f"PASS {method}", flush=True)


def owned_clip(udid, port):
    root = Path.home() / "Library/Developer/CoreSimulator/Devices" / udid / "data/Library/WebClips"
    matches = []
    for path in root.glob("*.webclip"):
        meta = plistlib.loads((path / "Info.plist").read_bytes())
        if meta.get("Title") != "避難場所検索":
            continue
        url = urllib.parse.urlsplit(meta.get("URL", ""))
        if (meta.get("FullScreen") is not True or url.scheme != "https" or url.hostname != "localhost"
                or url.port != port or url.path != "/app/"):
            raise RuntimeError("Web Clip is not full-screen and scoped to the QA origin")
        matches.append(path)
    if len(matches) != 1:
        raise RuntimeError("Expected exactly one owned shelters Web Clip")
    return matches[0]


def saved_shell_state(clip):
    storage = clip / "Storage"
    blobs = [p.read_bytes() for p in storage.glob("**/CacheStorage/cacheslist") if p.is_file()]
    cache_shells = {s for body in blobs for s in re.findall(SHELL_NAME, body)}
    data_exists = any(DATA_NAME in body for body in blobs)
    # WebKit nests V1 scripts in multiple hash-derived address components.
    # These files are only observational evidence, never modified by QA.
    scripts = (p for d in storage.glob("**/ServiceWorkers/Scripts/V1") for p in d.rglob("*"))
    script_shells = {
        s for p in scripts if p.is_file() and not p.is_symlink() for s in re.findall(SHELL_NAME, p.read_bytes())
    }
    return cache_shells, data_exists, script_shells


def has_shell_evidence(state, shell):
    cache_shells, data_exists, script_shells = state
    # Old script bytes can be retained, but the cache inventory must
    # have retired the old shell, not merely added the new candidate.
    return cache_shells == {shell} and data_exists and shell in script_shells


def cached_worker(clip, shell, timeout=75):
    deadline = time.monotonic() + timeout
    state = (set(), False, set())
    while time.monotonic() < deadline:
        try:
            state = saved_shell_state(clip)
            if has_shell_evidence(state, shell):
                print(f"PASS dedicated Web Clip shell/cache evidence: {shell.decode()}", flush=True)
                return
        except FileNotFoundError:
            # WebKit can replace the cache list atomically while we inspect it.
            pass
        time.sleep(1)
    cache_shells, _, script_shells = state
    raise RuntimeError(f"Web Clip shell transition not observed: expected {shell.decode()}; "
                       f"cache={sorted(cache_shells)!r}; worker storage={sorted(script_shells)!r}")


def dedicated_device(runtime):
    udid = os.environ.get("SAFETY_KIT_QA_UDID", "")
    if not re.fullmatch(UUID, udid):
        raise ValueError("Run using the isolated simulator runner")
    evidence = Path(os.environ.get("SAFETY_KIT_QA_EVIDENCE", ""))
    evidence_root = Path.home() / "Library/Application Support/SafetyKitPWAQA"
    if (evidence.parent != evidence_root or evidence.is_symlink()
            or not re.fullmatch(r"[0-9a-f]{32}", evidence.name)):
        raise ValueError("Invalid dedicated runner evidence directory")
    receipt_path = evidence / "receipt.json"
    if receipt_path.is_symlink():
        raise ValueError("Unexpected runner receipt link")
    receipt = json.loads(receipt_path.read_text())
    name = f"SafetyKit-PWA-QA-{evidence.name}"
    started = datetime.fromisoformat(receipt["startedAt"]).timestamp()
    if (receipt.get("udid") != udid or receipt.get("name") != name or receipt.get("result") != "running"
            or not 0 <= time.time() - started <= 300):
        raise ValueError("No current running receipt for this simulator")
    devices = json.loads(subprocess.check_output(
        ["/usr/bin/xcrun", "simctl", "list", "devices", "-j"], timeout=30, text=True,
    ))["devices"]
    matches = [d for d in devices.get(runtime, []) if d.get("udid") == udid]
    if len(matches) != 1 or matches[0].get("name") != name or matches[0].get("state") != "Booted":
        raise ValueError("Cannot verify the dedicated booted simulator")
    return udid


def exercise(old, new, hold_old, runtime):
    udid = dedicated_device(runtime)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    signal.signal(signal.SIGHUP, lambda *_: sys.exit(129))
    with tempfile.TemporaryDirectory(prefix="sk-pwa-accept.") as directory:
        tmp = Path(directory)
        ca, tls = certificates(tmp)
        sim("keychain", udid, "add-root-cert", ca)
        with serve(old.root, tls) as server:
            port = server.server_port
            assert_online(port, ca, old.revision)
            url = f"https://localhost:{port}/app/"
            sim("openurl", udid, url)
            xctest("testInstallAndSave", udid, tmp)
            clip = owned_clip(udid, port)
            cached_worker(clip, old.shell)
            if server.hokkaido_gets < 1:
                raise RuntimeError("Old origin did not serve the saved Hokkaido fixture")
        assert_offline(port)

        selected = old if hold_old else new
        with serve(selected.root, tls, port) as server:
            assert_online(port, ca, selected.revision)
            xctest("testUpgradeKeepsSavedPrefecture", udid, tmp)
            if owned_clip(udid, port) != clip:
                raise RuntimeError("Upgrade opened a different Web Clip")
            cached_worker(clip, new.shell)
            if server.hokkaido_gets:
                raise RuntimeError("Upgrade fetched Hokkaido before explicit refresh")
        assert_offline(port)

        xctest("testOfflineColdLaunchAndSearch", udid, tmp)
        if owned_clip(udid, port) != clip:
            raise RuntimeError("Offline launch opened a different Web Clip")
        cached_worker(clip, new.shell)

        with serve(new.root, tls, port) as server:
            assert_online(port, ca, new.revision)
            xctest("testReconnectAndRefresh", udid, tmp)
            if server.hokkaido_gets < 1:
                raise RuntimeError("Refresh did not fetch Hokkaido after restoring HTTPS")
        assert_offline(port)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", required=True, type=Path)
    parser.add_argument("--after", required=True, type=Path)
    parser.add_argument("--device-type", default=DEFAULT_DEVICE)
    parser.add_argument("--runtime", default=DEFAULT_RUNTIME)
    parser.add_argument("--hold-old-shell", action="store_true",
                        help="negative control: keep serving the old site; MUST fail at shell transition")
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    old, new = site(args.before), site(args.after)
    if old.revision == new.revision or old.shell == new.shell:
        raise ValueError("Need two distinct revisions with distinct worker shell versions")
    print(f"QA revisions: {old.revision} ({old.shell.decode()}) -> {new.revision} ({new.shell.decode()})",
          flush=True)
    if args.worker:
        exercise(old, new, args.hold_old_shell, args.runtime)
        return
    forwarded = ["--hold-old-shell"] if args.hold_old_shell else []
    os.execv(sys.executable, [
        sys.executable, str(SIM_RUNNER), "--device-type", args.device_type, "--runtime", args.runtime,
        "--", sys.executable, str(Path(__file__).resolve()), "--worker",
        "--before", str(old.root), "--after", str(new.root), "--runtime", args.runtime, *forwarded,
    ])


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        sys.exit(f"FAIL simulator acceptance: {exc}")
