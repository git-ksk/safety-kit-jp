import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Until the owner publishes to npm, every publishable package README must
// say so, so tarball readers are not misled into expecting registry installs.
test("publishable package READMEs state npm publication has not happened", () => {
  for (const pkg of ["core", "data", "shelters", "cli", "mcp", "watcher"]) {
    const readme = readFileSync(
      new URL(`../packages/${pkg}/README.md`, import.meta.url),
      "utf8",
    );
    assert.ok(readme.includes("npm には未公開"), pkg);
  }
});
