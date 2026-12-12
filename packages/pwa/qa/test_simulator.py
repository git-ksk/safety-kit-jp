"""Offline lifecycle regressions; the injected simctl never touches a Mac."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

RUNNER = Path(__file__).with_name("run_simulator.py")
ID = "A1111111-1111-1111-1111-111111111111"
FOREIGN = "B2222222-2222-2222-2222-222222222222"
RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-26-5"


def fake_simctl():
    path = Path(os.environ["QA_TEST_STATE"])
    state = json.loads(path.read_text())
    args = sys.argv[2:]
    verb = args[0]
    if verb == "list":
        print(json.dumps({"devices": {RUNTIME: list(state.values())}}))
        return
    if verb == "create":
        if os.environ.get("QA_TEST_CASE") == "foreign-uuid":
            print(FOREIGN)
            return
        state[ID] = {"udid": ID, "name": args[1], "state": "Shutdown", "isAvailable": True}
        if os.environ.get("QA_TEST_CASE") == "wrong-name":
            state[ID]["name"] = "Another job owns this device"
        print(ID)
    else:
        uid = args[1]
        assert uid == ID, "foreign device operation"
        dev = state[uid]
        if verb == "boot":
            if os.environ.get("QA_TEST_CASE") == "boot-fails":
                sys.exit(2)
            dev["state"] = "Booted"
        elif verb == "bootstatus" and os.environ.get("QA_TEST_CASE") == "slow-boot":
            (path.parent / "bootstatus-entered").touch()
            time.sleep(90)
        elif verb == "io":
            if os.environ.get("QA_TEST_CASE") == "screenshot-fails":
                sys.exit(2)
            Path(args[3]).write_bytes(b"fake screenshot")
        elif verb == "shutdown":
            if os.environ.get("QA_TEST_CASE") == "shutdown-fails":
                sys.exit(2)
            dev["state"] = "Shutdown"
        elif verb == "delete":
            assert dev["state"] == "Shutdown", "booted device deletion"
            del state[uid]
    path.write_text(json.dumps(state))


class Lifecycle(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.state = self.home / "device-state.json"
        self.foreign = {"udid": FOREIGN, "name": "Safety Kit PWA QA", "state": "Booted", "isAvailable": True}
        self.state.write_text(json.dumps({FOREIGN: self.foreign}))
        self.root = self.home / "Library/Application Support/SafetyKitPWAQA"
        self.driver = ("import run_simulator, sys; "
                       "sys.exit(run_simulator.main(sys.argv[2:], "
                       "simctl=(sys.executable, sys.argv[1], 'fake')))")

    def launch(self, body="pass", options=(), case=""):
        return subprocess.Popen([
            sys.executable, "-c", self.driver, str(Path(__file__).resolve()),
            "--device-type", "com.apple.CoreSimulator.SimDeviceType.iPhone-17e",
            "--runtime", RUNTIME, *options, "--", sys.executable, "-c", body,
        ], cwd=RUNNER.parent, env={
            **os.environ, "HOME": str(self.home), "QA_TEST_STATE": str(self.state),
            "QA_TEST_CASE": case, "PYTHONDONTWRITEBYTECODE": "1",
        }, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def finish(self, run, rc):
        out, err = run.communicate(timeout=20)
        self.assertEqual(run.returncode, rc, (out, err))
        devs = json.loads(self.state.read_text())
        self.assertEqual(devs[FOREIGN], self.foreign)
        return devs

    def records(self):
        return [json.loads(path.read_text()) for path in self.root.glob("*/receipt.json")]

    def test_repeated_success_and_failure_preserve_evidence(self):
        body = "import os; from pathlib import Path; Path(os.environ['SAFETY_KIT_QA_EVIDENCE'],'log.txt').write_text('evidence')"
        self.assertNotIn(ID, self.finish(self.launch(body), 0))
        self.assertNotIn(ID, self.finish(self.launch(body + ";raise SystemExit(7)"), 7))
        self.assertEqual({r["exitCode"] for r in self.records()}, {0, 7})
        for path in self.root.glob("*/receipt.json"):
            self.assertTrue((path.parent / "final.png").is_file())
            self.assertTrue((path.parent / "log.txt").is_file())

    def test_signal_interrupts_only_owned_job_and_lock_rejects_overlap(self):
        one = self.launch("import os,time; from pathlib import Path; Path(os.environ['SAFETY_KIT_QA_EVIDENCE'],'started').touch(); time.sleep(90)")
        try:
            deadline = time.monotonic() + 30
            while not list(self.root.glob("*/started")) and time.monotonic() < deadline:
                self.assertIsNone(one.poll())
                time.sleep(.05)
            self.assertTrue(list(self.root.glob("*/started")))
            self.finish(self.launch("raise AssertionError('must not run')"), 75)
            one.send_signal(signal.SIGTERM)
            self.assertNotIn(ID, self.finish(one, 143))
            self.assertEqual(self.records()[0]["result"], "deleted")
            self.assertEqual(self.records()[0]["qaExit"], -signal.SIGTERM)
        finally:
            if one.poll() is None:
                one.terminate()
                one.communicate(timeout=15)

    def test_term_during_boot_cleans_without_starting_body(self):
        run = self.launch("raise AssertionError('must not start')", case="slow-boot")
        try:
            deadline = time.monotonic() + 30
            started = self.home / "bootstatus-entered"
            while not started.exists() and time.monotonic() < deadline:
                self.assertIsNone(run.poll())
                time.sleep(.05)
            self.assertTrue(started.exists())
            run.send_signal(signal.SIGTERM)
            self.assertNotIn(ID, self.finish(run, 143))
            self.assertEqual(self.records()[0]["result"], "deleted")
        finally:
            if run.poll() is None:
                run.terminate()
                run.communicate(timeout=15)

    def test_leader_exit_stops_process_group_before_cleanup(self):
        body = ("import subprocess,sys; "
                "subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(90)'])")
        self.assertNotIn(ID, self.finish(self.launch(body), 1))
        self.assertEqual(self.records()[0]["result"], "deleted")

    def test_existing_device_is_never_reused(self):
        self.assertNotIn(ID, self.finish(self.launch(case="foreign-uuid"), 1))
        self.assertIsNone(self.records()[0]["udid"])

    def test_new_uuid_with_wrong_name_receives_no_destructive_operation(self):
        dev = self.finish(self.launch(case="wrong-name"), 1)[ID]
        self.assertEqual(dev["state"], "Shutdown")
        self.assertEqual(dev["name"], "Another job owns this device")
        self.assertEqual(self.records()[0]["result"], "manual-review")

    def test_explicit_keep_preserves_shutdown_device(self):
        dev = self.finish(self.launch(options=("--keep",)), 0)[ID]
        self.assertEqual(dev["state"], "Shutdown")
        self.assertEqual(self.records()[0]["result"], "retained")

    def test_boot_error_cleans_new_shutdown_device(self):
        self.assertNotIn(ID, self.finish(self.launch(case="boot-fails"), 1))
        self.assertEqual(self.records()[0]["result"], "deleted")

    def test_unverified_shutdown_does_not_delete(self):
        dev = self.finish(self.launch(case="shutdown-fails"), 1)[ID]
        self.assertEqual(dev["state"], "Booted")
        self.assertEqual(self.records()[0]["result"], "manual-review")

    def test_missing_evidence_preserves_shutdown_device(self):
        dev = self.finish(self.launch(case="screenshot-fails"), 1)[ID]
        self.assertEqual(dev["state"], "Shutdown")
        self.assertEqual(self.records()[0]["result"], "retained-evidence-unavailable")

    def test_pin_preserves_shutdown_device(self):
        dev = self.finish(self.launch("import os;from pathlib import Path;Path(os.environ['SAFETY_KIT_QA_EVIDENCE'],'PIN').touch()"), 0)[ID]
        self.assertEqual(dev["state"], "Shutdown")
        self.assertEqual(self.records()[0]["result"], "retained")


if __name__ == "__main__":
    if sys.argv[1:2] == ["fake"]:
        fake_simctl()
    else:
        unittest.main()
