import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dataUpdateCheck } from "../dist/index.js";

// Q-04 slice 7: the persistent update-check record the next weekly run
// reads back. Success condition: a no-diff success and a later failure
// both stay readable, the failure keeps the previous success and the
// bundled retrievedAt, and a malformed previous record never becomes
// an invented past success.
const script = fileURLToPath(
  new URL("../scripts/update-check-record.mjs", import.meta.url));
const bundled = "2026-12-14T22:07:29.244Z";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "gsi-update-check-record-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "update-check.json");
  const run = (...args) => spawnSync(process.execPath, [script, path, ...args],
    { encoding: "utf8" });
  const read = () => {
    const envelope = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(dataUpdateCheck({
      retrievedAt: envelope.bundledRetrievedAt, updateCheck: envelope.record,
    }, new Date("2026-12-24T00:00:00.000Z")), envelope.record);
    return envelope;
  };
  return { dir, path, run, read };
}

test("no-diff success persists, then failure keeps it and the bundled date", (t) => {
  const { run, read } = setup(t);
  const ok = run("succeeded", "2026-12-15T18:17:00.000Z",
    "2026-12-15T18:19:00.000Z", "false", bundled);
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(read(), {
    version: 1,
    bundledRetrievedAt: bundled,
    record: {
      status: "succeeded",
      attemptedAt: "2026-12-15T18:17:00.000Z",
      checkedAt: "2026-12-15T18:19:00.000Z",
      changed: false,
    },
  });
  const failed = run("failed", "2026-12-16T18:17:00.000Z", bundled);
  assert.equal(failed.status, 0, failed.stderr);
  assert.deepEqual(read(), {
    version: 1,
    bundledRetrievedAt: bundled,
    record: {
      status: "failed",
      attemptedAt: "2026-12-16T18:17:00.000Z",
      lastSucceededAt: "2026-12-15T18:19:00.000Z",
    },
  });
  // A second failure still carries the same last success forward.
  assert.equal(run("failed", "2026-12-17T18:17:00.000Z", bundled).status, 0);
  assert.equal(read().record.lastSucceededAt, "2026-12-15T18:19:00.000Z");
});

test("failure with no, never-run, or malformed previous invents no success", (t) => {
  const { path, run, read } = setup(t);
  assert.equal(run("failed", "2026-12-15T18:17:00.000Z", bundled).status, 0);
  assert.equal(read().record.lastSucceededAt, null);

  writeFileSync(path, JSON.stringify({
    version: 1, bundledRetrievedAt: bundled, record: { status: "never-run" },
  }));
  assert.equal(run("failed", "2026-12-16T18:17:00.000Z", bundled).status, 0);
  assert.equal(read().record.lastSucceededAt, null);

  // Counterexample: a malformed previous record that merely contains a
  // checkedAt string must not be carried forward as a past success.
  writeFileSync(path, JSON.stringify({
    version: 1, bundledRetrievedAt: bundled,
    record: { status: "succeeded", checkedAt: "2026-12-15T18:19:00.000Z" },
  }));
  assert.equal(run("failed", "2026-12-17T18:17:00.000Z", bundled).status, 0);
  assert.equal(read().record.lastSucceededAt, null);

  writeFileSync(path, "{not json");
  assert.equal(run("failed", "2026-12-18T18:17:00.000Z", bundled).status, 0);
  assert.equal(read().record.lastSucceededAt, null);
});

test("changed success binds the new generation; bad chronology is refused", (t) => {
  const { path, run, read } = setup(t);
  const retrieved = "2026-12-15T18:18:00.000Z";
  assert.equal(run("succeeded", "2026-12-15T18:17:00.000Z",
    "2026-12-15T18:19:00.000Z", "true", retrieved).status, 0);
  assert.equal(read().bundledRetrievedAt, retrieved);
  const before = readFileSync(path, "utf8");
  for (const args of [
    // checked before attempted
    ["succeeded", "2026-12-16T18:19:00.000Z", "2026-12-16T18:17:00.000Z", "false", bundled],
    // changed generation retrieved before the attempt began
    ["succeeded", "2026-12-16T18:17:00.000Z", "2026-12-16T18:19:00.000Z", "true", bundled],
    // Noncanonical changed retrieval time, impossible timestamps, and
    // failures cannot be recorded against a generation not yet retrieved.
    ["succeeded", "2026-12-16T18:17:00.000Z", "2026-12-16T18:19:00.000Z", "true", "2026-12-16T18:18:00Z"],
    ["failed", "2026-12-16T18:17:00.000Z", "2026-12-16T18:18:00.000Z"],
    ["succeeded", "2026-12-16T18:17:00Z", "2026-12-16T18:19:00.000Z", "false", bundled],
    ["failed", "2026-11-31T18:17:00.000Z", bundled],
    ["failed", "2026-12-16T18:17:00.000Z", "not-a-date"],
    // unknown outcome / wrong arity
    ["unknown", "2026-12-16T18:17:00.000Z", bundled],
    ["failed", "2026-12-16T18:17:00.000Z"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.equal(readFileSync(path, "utf8"), before, JSON.stringify(args));
  }
});

test("an older, repeated, or overlapping attempt does not overwrite a newer record", (t) => {
  const { path, run } = setup(t);
  assert.equal(run("succeeded", "2026-12-15T18:17:00.000Z",
    "2026-12-15T18:19:00.000Z", "false", bundled).status, 0);
  const before = readFileSync(path, "utf8");
  for (const attemptedAt of [
    "2026-12-15T18:17:00.000Z", "2026-12-15T18:16:00.000Z", "2026-12-15T18:18:00.000Z",
  ]) {
    const result = run("failed", attemptedAt, bundled);
    assert.equal(result.status, 1, attemptedAt);
    assert.match(result.stderr, /not after the previous/);
    assert.equal(readFileSync(path, "utf8"), before);
  }
});

test("legacy retrieval remains readable, but only its own generation inherits the success", (t) => {
  const { run, read } = setup(t);
  const legacy = "2026-12-15T03:00:00+09:00";
  assert.equal(run("succeeded", "2026-12-15T18:17:00.000Z",
    "2026-12-15T18:19:00.000Z", "false", legacy).status, 0);
  assert.equal(read().bundledRetrievedAt, legacy);
  assert.equal(run("failed", "2026-12-16T18:17:00.000Z", legacy).status, 0);
  assert.equal(read().record.lastSucceededAt, "2026-12-15T18:19:00.000Z");
  // Although the carried-over time is later than this retrieval time,
  // the older record was not verified against this generation.
  assert.equal(run("failed", "2026-12-17T18:17:00.000Z", bundled).status, 0);
  assert.equal(read().record.lastSucceededAt, null);
});

test("invalid stored generation evidence does not propagate to a later failure", (t) => {
  const { path, run, read } = setup(t);
  const attempt = "2026-12-17T18:17:00.000Z";
  const after = "2026-12-17T18:19:00.000Z";
  const success = { status: "succeeded", attemptedAt: attempt, checkedAt: after, changed: false };
  for (const [retrievedAt, record] of [
    [bundled, { ...success, changed: true }], // changed retrieval before its attempt
    [bundled, { ...success, checkedAt: "2999-12-17T18:19:00.000Z" }],
    [after, { ...success, checkedAt: attempt }], // success before its generation
    [bundled, { status: "failed", attemptedAt: attempt, lastSucceededAt: "2026-12-01T18:19:00.000Z" }],
  ]) {
    writeFileSync(path, JSON.stringify({ version: 1, bundledRetrievedAt: retrievedAt, record }));
    const failed = run("failed", "2026-12-18T18:17:00.000Z", retrievedAt);
    assert.equal(failed.status, 0, failed.stderr);
    assert.equal(read().record.lastSucceededAt, null);
  }
});

test("a read I/O failure cannot replace the unreadable record", (t) => {
  const { dir, path, run } = setup(t);
  const target = join(dir, "unreadable-as-file");
  mkdirSync(target);
  symlinkSync(target, path, "dir");
  const failed = run("failed", "2026-12-16T18:17:00.000Z", bundled);
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(readlinkSync(path), target);
});
