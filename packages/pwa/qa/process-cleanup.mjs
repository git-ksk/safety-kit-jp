/**
 * Owned process-group cleanup for the non-distributed browser QA
 * runners and their gate (Issue #455, review finding F4 on PR #458).
 *
 * Chrome is spawned detached, so the Chrome main process leads its
 * own process group and its helpers (zygote, GPU, renderer, utility,
 * crashpad) share that group. The main process exiting does NOT mean
 * the group is gone: helpers can keep writing into the throwaway
 * profile while it is being deleted, which is exactly the ENOTEMPTY
 * failure seen in CI. Cleanup therefore always terminates the whole
 * owned group -- SIGTERM, a bounded wait, SIGKILL only if the group
 * is still there, and a final existence check -- and only then may
 * the owned temp directory be removed. If the group cannot be
 * confirmed gone, the directory is preserved and an error is thrown
 * (fail-closed) instead of deleting under a live writer.
 *
 * Only groups this process spawned (detached child pid == pgid) may
 * be signalled. Once ESRCH has been observed the group is never
 * signalled again, so a recycled pgid is never touched. EPERM means
 * the group is not ours; it is reported, never signalled further.
 * POSIX only (Linux CI, macOS development); on win32 the helpers
 * fall back to signalling the direct child pid.
 */
import { existsSync, rmSync } from "node:fs";

const isWindows = process.platform === "win32";

function signalTarget(pgid) {
  return isWindows ? pgid : -pgid;
}

// Send a signal to an owned process group. Returns "sent", "gone"
// (ESRCH: no such group), or "not-owned" (EPERM). Other errors throw.
export function signalGroup(pgid, signal) {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    throw new Error(`refusing to signal invalid process group: ${pgid}`);
  }
  try {
    process.kill(signalTarget(pgid), signal);
    return "sent";
  } catch (error) {
    if (error?.code === "ESRCH") return "gone";
    if (error?.code === "EPERM") return "not-owned";
    throw error;
  }
}

// True while any member of the group exists (zombies included: they
// still hold the group, and the group-wide TERM/KILL is what lets
// their parents die so init can reap them). EPERM counts as exists
// but not owned; callers must not signal it.
export function groupExists(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(signalTarget(pgid), 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code === "EPERM") return true;
    throw error;
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function waitGroupGone(pgid, { timeoutMs, pollMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!groupExists(pgid)) return true;
    if (Date.now() >= deadline) return !groupExists(pgid);
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

// Terminate an owned process group: SIGTERM, bounded wait, SIGKILL
// only if still present, bounded wait again. Resolves with
// { gone, terminatedBy } where terminatedBy is "already-gone",
// "term", "kill", or "failed". Never throws for a group that is
// already gone; a not-owned group (EPERM) is "failed" without any
// further signal.
export async function terminateGroup(pgid, {
  termGraceMs = 5_000,
  killGraceMs = 5_000,
  pollMs = 50,
} = {}) {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    return { gone: false, terminatedBy: "failed" };
  }
  const term = signalGroup(pgid, "SIGTERM");
  if (term === "gone") return { gone: true, terminatedBy: "already-gone" };
  if (term === "not-owned") return { gone: false, terminatedBy: "failed" };
  if (await waitGroupGone(pgid, { timeoutMs: termGraceMs, pollMs })) {
    return { gone: true, terminatedBy: "term" };
  }
  // The group was continuously present through the TERM grace, so
  // this KILL still targets the owned group, not a recycled pgid.
  const kill = signalGroup(pgid, "SIGKILL");
  if (kill === "gone") return { gone: true, terminatedBy: "term" };
  if (kill === "not-owned") return { gone: false, terminatedBy: "failed" };
  const gone = await waitGroupGone(pgid, { timeoutMs: killGraceMs, pollMs });
  return { gone, terminatedBy: gone ? "kill" : "failed" };
}

// Remove an owned temp directory after its writer group is gone, and
// verify the removal by reading back. Retries cover a filesystem
// that is still settling; a directory that survives is an error,
// never a silent pass.
export function removeOwnedDir(dir) {
  rmSync(dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
  if (existsSync(dir)) {
    throw new Error(`owned temp directory could not be removed: ${dir}`);
  }
}
