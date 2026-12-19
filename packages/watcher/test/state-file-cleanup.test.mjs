import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadStateFile, saveStateFile, snapshotState } from "../dist/index.js";

const { mkdir, mkdtemp, open, readdir, rename, rm, symlink, unlink, writeFile } = fs;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "skj-state-cleanup-"));
  t.after(async () => {
    Object.assign(fs, { open, rename, unlink });
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function promptly(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("result blocked by cleanup")), 2_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("state read keeps success and size refusal when close is pending or rejects", async (t) => {
  const dir = await fixture(t);
  const valid = join(dir, "valid.json");
  const oversized = join(dir, "oversized.json");
  assert.equal((await saveStateFile(valid, snapshotState([], []))).ok, true);
  const large = await open(oversized, "w");
  await large.truncate(16 * 1024 * 1024 + 1);
  await large.close();
  let closeCalls = 0;
  const actualCloses = [];
  fs.open = async (path, ...args) => {
    const handle = await open(path, ...args);
    if (path === valid || path === oversized) {
      const actual = handle.close.bind(handle);
      handle.close = () => {
        closeCalls++;
        const done = actual();
        actualCloses.push(done);
        return done.then(() => {
          if (path === valid) return new Promise(() => {});
          throw new Error("injected close failure");
        });
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  const loaded = await promptly(loadStateFile(valid));
  const refused = await promptly(loadStateFile(oversized));
  assert.equal(loaded.ok, true);
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.error, { kind: "io", message: "state file is too large" });
  assert.equal(closeCalls, 2);
  await Promise.all(actualCloses);
});

test("failed saves preserve the rename error if unlink is pending or rejects", async (t) => {
  const dir = await fixture(t);
  const path = join(dir, "state.json");
  await mkdir(path);
  await writeFile(join(path, "keep"), "untouched");
  const paths = [];
  fs.unlink = (target) => {
    paths.push(target);
    if (paths.length === 1) return new Promise(() => {});
    return Promise.reject(new Error("injected unlink failure"));
  };
  syncBuiltinESMExports();
  for (let i = 0; i < 2; i++) {
    const result = await promptly(saveStateFile(path, snapshotState([], [])));
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, "io");
    assert.match(result.error.message, /failed to write state file .*rename/);
    assert.doesNotMatch(result.error.message, /injected unlink failure/);
  }
  assert.equal(paths.length, 2);
  assert.notEqual(paths[0], paths[1]);
  assert.ok(paths.every((p) => p.startsWith(join(dir, ".safety-kit-state.tmp-"))));
  assert.deepEqual(await readdir(path), ["keep"]);
});

test("overlapping successful saves use distinct temporary files", async (t) => {
  const dir = await fixture(t);
  const path = join(dir, "state.json");
  let reachedFirst;
  let releaseFirst;
  const firstReady = new Promise((resolve) => { reachedFirst = resolve; });
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const paths = [];
  fs.rename = async (source, target) => {
    paths.push(source);
    if (paths.length === 1) {
      reachedFirst();
      await firstGate;
    }
    await rename(source, target);
  };
  syncBuiltinESMExports();
  const first = saveStateFile(path, snapshotState([], []));
  try {
    await promptly(firstReady);
    assert.equal((await promptly(saveStateFile(path, snapshotState([], [])))).ok, true);
    assert.equal(paths.length, 2);
    assert.notEqual(paths[0], paths[1]);
  } finally {
    releaseFirst();
    assert.equal((await promptly(first)).ok, true);
  }
  assert.deepEqual(await readdir(dir), ["state.json"]);
});

test("state replacement keeps the destination's actual parent across symlink dot-dot", {
  skip: process.platform === "win32" && "fixture requires directory symlink permission",
}, async (t) => {
  const dir = await fixture(t);
  await mkdir(join(dir, "target", "child"), { recursive: true });
  await symlink("target/child", join(dir, "alias"), "dir");
  // Preserve the input segments: path.join would normalize them here too.
  const destination = dir + "/alias/../state.json";
  const actualParent = join(dir, "target");
  let renameSource;
  fs.rename = async (source, target) => {
    renameSource = source;
    assert.ok(source.startsWith(dir + "/alias/../.safety-kit-state.tmp-"));
    return rename(source, target);
  };
  syncBuiltinESMExports();
  assert.equal((await saveStateFile(destination, snapshotState([], []))).ok, true);
  assert.ok(renameSource);
  assert.deepEqual((await readdir(actualParent)).sort(), ["child", "state.json"]);
  assert.equal((await loadStateFile(join(actualParent, "state.json"))).ok, true);
});
