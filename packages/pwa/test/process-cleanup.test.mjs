import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  groupExists, removeOwnedDir, terminateGroup,
} from "../qa/process-cleanup.mjs";

// Issue #455 / PR #458 F4: a Chrome-like owned process group whose
// helper keeps writing into the profile after the main process is
// told to stop (the CI ENOTEMPTY mechanism) must be terminated as a
// group -- TERM, bounded wait, KILL only if still present -- and
// confirmed gone before the owned temp dir is removed. A non-owned
// process and directory must stay untouched.
test("terminateGroup reclaims a TERM-ignoring writing group", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skj-cleanup-"));
  const profile = join(dir, "profile-Default");
  mkdirSync(profile);
  const ready = join(dir, "ready");
  // Fake Chrome main: spawns a same-group helper that ignores
  // SIGTERM and keeps creating profile files, then idles.
  const main = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", \`
      const { writeFileSync } = require("node:fs");
      process.on("SIGTERM", () => {});
      let n = 0;
      setInterval(() => {
        writeFileSync(${JSON.stringify(profile)} + "/f" + (n++), "x");
        writeFileSync(${JSON.stringify(ready)}, "ready");
      }, 10);
    \`], { stdio: "ignore" });
    setTimeout(() => {}, 60000);
  `], { detached: true, stdio: "ignore" });
  // Non-owned bystander in its own group.
  const bystander = spawn(process.execPath,
    ["-e", "setTimeout(() => {}, 60000)"],
    { detached: true, stdio: "ignore" });
  const bystanderDir = mkdtempSync(join(tmpdir(), "skj-bystander-"));
  writeFileSync(join(bystanderDir, "keep.txt"), "keep");
  t.after(() => {
    for (const child of [main, bystander]) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(bystanderDir, { recursive: true, force: true });
  });
  const deadline = Date.now() + 10_000;
  while (!existsSync(ready) && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.ok(existsSync(ready), "helper never started writing");
  assert.equal(groupExists(main.pid), true);

  const result = await terminateGroup(main.pid, {
    termGraceMs: 300, killGraceMs: 3_000,
  });
  assert.equal(result.gone, true);
  assert.equal(result.terminatedBy, "kill");
  assert.equal(groupExists(main.pid), false);
  // Only now is the owned dir removed, and removal is verified.
  removeOwnedDir(dir);
  assert.equal(existsSync(dir), false);
  // The bystander was never signalled and its dir is intact.
  assert.equal(groupExists(bystander.pid), true);
  assert.equal(readFileSync(join(bystanderDir, "keep.txt"), "utf8"), "keep");
});

test("terminateGroup is a no-op for an already-gone group", async () => {
  const child = spawn(process.execPath, ["-e", ""],
    { detached: true, stdio: "ignore" });
  await new Promise((done) => child.once("exit", done));
  // The group may take a moment to disappear from the table.
  const deadline = Date.now() + 5_000;
  while (groupExists(child.pid) && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 20));
  }
  const result = await terminateGroup(child.pid, {
    termGraceMs: 100, killGraceMs: 100,
  });
  assert.deepEqual(result, { gone: true, terminatedBy: "already-gone" });
});

test("terminateGroup ends a cooperative group on TERM", async (t) => {
  const child = spawn(process.execPath,
    ["-e", "setTimeout(() => {}, 60000)"],
    { detached: true, stdio: "ignore" });
  t.after(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ }
  });
  const started = Date.now();
  const result = await terminateGroup(child.pid, {
    termGraceMs: 5_000, killGraceMs: 5_000,
  });
  assert.deepEqual(result, { gone: true, terminatedBy: "term" });
  assert.ok(Date.now() - started < 4_000,
    "cooperative group should not wait out the grace");
});
