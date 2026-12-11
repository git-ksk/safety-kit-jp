import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("PWA builder rejects missing, option-like, blank and repeated output arguments before building", () => {
  const root = mkdtempSync(join(tmpdir(), "skj-build-args-"));
  const cli = fileURLToPath(new URL("../packages/pwa/scripts/build.mjs", import.meta.url));
  try {
    for (const [args, expected] of [
      [["--out"], /--out requires a directory path/],
      [["--out", "--shelters-only"], /--out requires a directory path/],
      [["--out", "  "], /--out requires a directory path/],
      [["--out", "first", "--out", "second"], /--out may only be specified once/],
    ]) {
      const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8" });
      assert.equal(result.status, 1, JSON.stringify(args));
      assert.match(result.stderr, expected);
      assert.deepEqual(readdirSync(root), []);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
