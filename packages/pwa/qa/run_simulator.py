#!/usr/bin/env python3
"""Operator-only isolated Simulator runner for the Safety Kit PWA."""
import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
import uuid

UUID = re.compile(r"[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}")


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("QA directory must be owned by this user and private")


def main(argv=None, simctl=("/usr/bin/xcrun", "simctl")):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device-type", required=True)
    parser.add_argument("--runtime", required=True)
    parser.add_argument("--keep", action="store_true", help="shut down but retain the dedicated device")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    command = args.command[1:] if args.command[:1] == ["--"] else []
    if not command:
        parser.error("supply QA command after --")
    if not re.fullmatch(r"com\.apple\.CoreSimulator\.SimDeviceType\.[A-Za-z0-9-]+", args.device_type):
        parser.error("invalid device type identifier")
    if not re.fullmatch(r"com\.apple\.CoreSimulator\.SimRuntime\.iOS-[0-9-]+", args.runtime):
        parser.error("an iOS runtime identifier is required")

    root = Path.home() / "Library" / "Application Support" / "SafetyKitPWAQA"
    private_dir(root)
    lock = os.open(root / "qa.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        li = os.fstat(lock)
        if not stat.S_ISREG(li.st_mode) or li.st_uid != os.getuid() or li.st_mode & 0o077:
            raise RuntimeError("unsafe QA lock file")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("Another Safety Kit Simulator QA run owns the lock.", file=sys.stderr)
            return 75
        return isolated_run(root, args, command, simctl)
    finally:
        os.close(lock)


def group_exists(pgid):
    # On macOS, signal 0 against a group with only exiting/zombie
    # members can fail with EPERM. Check live members and ownership
    # explicitly instead of treating EPERM as either alive or dead.
    rows = subprocess.check_output(
        ["/bin/ps", "-axo", "pgid=,uid=,stat="], text=True, timeout=5
    )
    live = False
    for row in rows.splitlines():
        fields = row.split()
        if len(fields) != 3 or fields[0] != str(pgid) or fields[2].startswith("Z"):
            continue
        if fields[1] != str(os.getuid()):
            raise RuntimeError("QA process group has an unowned member; not signaling")
        live = True
    return live


def stop_owned_group(proc, first_signal=signal.SIGTERM):
    """Wait on the created session, not only its leader."""
    for sig, wait in ((first_signal, 5.0), (signal.SIGKILL, 5.0)):
        proc.poll()
        if not group_exists(proc.pid):
            return
        try:
            os.killpg(proc.pid, sig)
        except ProcessLookupError:
            return
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline:
            proc.poll()
            if not group_exists(proc.pid):
                return
            time.sleep(0.1)
    raise RuntimeError("QA process group did not stop; Simulator retained")


def isolated_run(root, args, command, simctl):
    run_id = uuid.uuid4().hex
    name = "SafetyKit-PWA-QA-" + run_id
    out = root / run_id
    out.mkdir(mode=0o700)
    print("QA evidence:", out, flush=True)
    receipt = {"name": name, "udid": None, "result": "creating",
               "startedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
               "freeBeforeBytes": shutil.disk_usage(root).free}

    def record(**fields):
        receipt.update(fields)
        temp = out / "receipt.tmp"
        temp.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
        temp.replace(out / "receipt.json")

    def sim(*params, timeout=45):
        return subprocess.run([*simctl, *params], check=True, capture_output=True,
                              text=True, timeout=timeout, start_new_session=True).stdout

    def devices():
        groups = json.loads(sim("list", "devices", "-j"))["devices"]
        return [(runtime, d) for runtime, entries in groups.items() for d in entries]

    def device():
        matches = [(r, d) for r, d in devices() if d.get("udid") == receipt["udid"]]
        if len(matches) != 1:
            raise RuntimeError("owned device missing or ambiguous")
        runtime, d = matches[0]
        if runtime != args.runtime or d.get("name") != name or not d.get("isAvailable"):
            raise RuntimeError("owned device identity could not be verified")
        return d

    received = []

    def interrupt(signum, _frame):
        if not received:
            received.append(signum)

    handlers = {sig: signal.signal(sig, interrupt) for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)}
    child = None
    rc = 1
    safe_to_delete = False
    body_started = False
    last_state = None

    def wait_for_boot(udid):
        nonlocal safe_to_delete
        proc = subprocess.Popen([*simctl, "bootstatus", udid, "-b"], start_new_session=True,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.monotonic() + 180
        while proc.poll() is None and not received and time.monotonic() < deadline:
            time.sleep(0.1)
        timed_out = proc.poll() is None and not received
        try:
            if group_exists(proc.pid):
                stop_owned_group(proc)
        except (OSError, RuntimeError):
            safe_to_delete = False
            record(result="manual-review")
            raise
        if timed_out:
            raise RuntimeError("Simulator boot timed out")
        if proc.returncode != 0 and not received:
            raise RuntimeError("Simulator did not complete boot")

    try:
        record()
        if received:
            raise InterruptedError()
        before = {d.get("udid") for _, d in devices()}
        if received:
            raise InterruptedError()
        udid = sim("create", name, args.device_type, args.runtime, timeout=75).strip()
        if not UUID.fullmatch(udid) or udid in before:
            raise RuntimeError("create did not return a new UUID; no device cleanup attempted")
        receipt["udid"] = udid
        record(result="allocated")
        safe_to_delete = True
        if not received:
            device()
            sim("boot", udid)
        if not received:
            wait_for_boot(udid)
        if not received:
            if device().get("state") != "Booted":
                raise RuntimeError("owned device did not reach Booted")
            record(result="running")
            if not received:
                child = subprocess.Popen(command, start_new_session=True, env={
                    **os.environ, "SAFETY_KIT_QA_UDID": udid,
                    "SAFETY_KIT_QA_EVIDENCE": str(out)})
                body_started = True
                while child.poll() is None and not received:
                    time.sleep(0.1)
                if not received:
                    rc = child.returncode if child.returncode >= 0 else 128 - child.returncode
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as exc:
        # The child and simctl may contain sensitive output. Record the class only.
        print("Simulator QA did not finish:", type(exc).__name__, file=sys.stderr)
    finally:
        try:
            if child is not None and group_exists(child.pid):
                # Includes descendants even after the group leader exited.
                stop_owned_group(child, received[0] if received else signal.SIGTERM)
                if not received and rc == 0:
                    print("QA command left descendants; stopped its group.", file=sys.stderr)
                    rc = 1

            if child is not None:
                # A group with only zombies has no live members, but the
                # direct child still needs to be reaped for its real status.
                child.wait(timeout=5)

            if receipt["udid"] and safe_to_delete:
                last_state = device().get("state")
                evidence_ok = not body_started
                if last_state == "Booted":
                    try:
                        sim("io", receipt["udid"], "screenshot", str(out / "final.png"))
                        evidence_ok = (out / "final.png").stat().st_size > 0
                    except (OSError, subprocess.SubprocessError):
                        evidence_ok = False
                if last_state in ("Booted", "Booting"):
                    sim("shutdown", receipt["udid"])
                for _ in range(20):
                    last_state = device().get("state")
                    if last_state == "Shutdown":
                        break
                    if last_state not in ("Shutting Down", "Booting"):
                        break
                    time.sleep(0.5)
                if last_state != "Shutdown":
                    raise RuntimeError("shutdown not confirmed; device retained")
                pin = os.path.lexists(out / "PIN")
                child_exit = child.returncode if child is not None else None
                record(result="shutdown", evidenceSaved=evidence_ok, pinned=pin or args.keep,
                       lastState=last_state, qaExit=child_exit)
                if not evidence_ok and rc == 0:
                    rc = 1
                if args.keep or pin:
                    record(result="retained")
                elif not evidence_ok:
                    record(result="retained-evidence-unavailable")
                else:
                    if (device().get("state") != "Shutdown" or os.path.lexists(out / "PIN")):
                        raise RuntimeError("device changed or was pinned; not deleting")
                    sim("delete", receipt["udid"])
                    if any(d.get("udid") == receipt["udid"] for _, d in devices()):
                        raise RuntimeError("device removal not confirmed")
                    record(result="deleted")
        except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as exc:
            print("Simulator cleanup not verified:", exc if type(exc) is RuntimeError else type(exc).__name__,
                  file=sys.stderr)
            if rc == 0:
                rc = 1
            try:
                record(result="manual-review", lastState=last_state)
            except OSError:
                pass
        if received:
            rc = 128 + received[0]
        try:
            record(exitCode=rc, freeAfterBytes=shutil.disk_usage(root).free,
                   finishedAt=dt.datetime.now(dt.timezone.utc).isoformat())
        except OSError:
            if rc == 0:
                rc = 1
        finally:
            for sig, handler in handlers.items():
                signal.signal(sig, handler)
    return rc


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError) as exc:
        print("Simulator QA refused:", exc, file=sys.stderr)
        sys.exit(1)
