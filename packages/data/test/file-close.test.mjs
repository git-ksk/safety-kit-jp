import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadManifest } from "../dist/index.js";

test("bundled manifest keeps success and size refusal if closeSync throws", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "skj-manifest-close-"));
  const large = join(dir, "large");
  const originalOpen = fs.openSync;
  const originalClose = fs.closeSync;
  t.after(async () => {
    Object.assign(fs, { openSync: originalOpen, closeSync: originalClose });
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(large);
  const normalPath = join(dir, "manifest.json");
  const largePath = join(large, "manifest.json");
  await writeFile(normalPath, JSON.stringify({
    source: { name: "Example authority", publicPageUrl: "https://example.invalid/" },
    retrievedAt: "2026-01-01T00:00:00.000Z",
  }));
  const oversized = await open(largePath, "w");
  await oversized.truncate(1024 * 1024 + 1);
  await oversized.close();
  const opened = new Map();
  const closed = [];
  fs.openSync = (path, ...args) => {
    const fd = originalOpen(path, ...args);
    if (path === normalPath || path === largePath) opened.set(fd, path);
    return fd;
  };
  fs.closeSync = (fd) => {
    originalClose(fd);
    if (opened.has(fd)) {
      closed.push(opened.get(fd));
      opened.delete(fd);
      throw new Error("injected close failure");
    }
  };
  syncBuiltinESMExports();
  assert.equal(loadManifest(dir).ok, true);
  const refused = loadManifest(large);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.kind, "io");
  assert.match(refused.error.message, /file exceeds 1048576 bytes/);
  assert.doesNotMatch(refused.error.message, /injected close failure/);
  assert.deepEqual(closed, [normalPath, largePath]);
  assert.equal(opened.size, 0);
});
