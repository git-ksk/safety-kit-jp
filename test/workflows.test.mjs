import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Regression lock for the GitHub Actions workflows' safety properties.
// These are text checks (no YAML dependency): they pin the exact
// permissions, schedule, and fail-closed ordering that the weekly
// data-update relies on, so a careless edit cannot silently widen
// token permissions, drop the build/test gate before opening a PR,
// or start auto-merging data updates.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataUpdate = readFileSync(
  join(root, ".github/workflows/data-update.yml"),
  "utf8",
);
const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");

test("data-update runs weekly (Mon 03:00 JST) and manually", () => {
  assert.match(dataUpdate, /cron: "0 18 \* \* 0"/);
  assert.match(dataUpdate, /workflow_dispatch:/);
  assert.match(dataUpdate, /concurrency:\s*\n\s*group: data-update/);
  assert.match(dataUpdate, /cancel-in-progress: false/);
});

test("data-update token permissions are exactly contents+pull-requests write", () => {
  const block = dataUpdate.match(/^permissions:\n((?: {2}.+\n)+)/m);
  assert.ok(block, "top-level permissions block exists");
  assert.equal(
    block[1],
    "  contents: write\n  pull-requests: write\n",
  );
  // No other write grants anywhere in the workflow.
  assert.equal(dataUpdate.match(/^\s+[\w-]+: write$/gm).length, 2);
});

test("CI stays read-only", () => {
  const block = ci.match(/^permissions:\n((?: {2}.+\n)+)/m);
  assert.ok(block, "top-level permissions block exists");
  assert.equal(block[1], "  contents: read\n");
  assert.doesNotMatch(ci, /: write/);
  assert.match(ci, /persist-credentials: false/);
});

test("data-update only opens a PR after a real diff and passing build+tests", () => {
  const diffIdx = dataUpdate.indexOf("git status --porcelain -- packages/data/data");
  const buildIdx = dataUpdate.indexOf("npm run build");
  const testIdx = dataUpdate.indexOf("npm test");
  const prIdx = dataUpdate.indexOf("\n          gh pr create");
  assert.ok(diffIdx !== -1 && buildIdx !== -1 && testIdx !== -1 && prIdx !== -1);
  assert.ok(diffIdx < buildIdx && buildIdx < testIdx && testIdx < prIdx);
  // Both the build/test step and the PR step are gated on a real diff.
  assert.equal(
    dataUpdate.match(/if: steps\.diff\.outputs\.changed == 'true'/g).length,
    2,
  );
});

test("data-update never merges and skips when a data-update PR is open", () => {
  assert.doesNotMatch(dataUpdate, /gh pr merge/);
  assert.match(dataUpdate, /gh pr list --state open --search "data-update in:title"/);
  assert.match(dataUpdate, /git config user\.name "github-actions\[bot\]"/);
  // Only the bundled data directory is committed by the workflow.
  assert.match(dataUpdate, /git add packages\/data\/data\n/);
  assert.doesNotMatch(dataUpdate, /git add (-A|\.)/);
});

test("data-update documents the repo setting required for PR creation", () => {
  // With "Allow GitHub Actions to create and approve pull requests"
  // off (can_approve_pull_request_reviews=false), gh pr create fails
  // even with pull-requests: write. The workflow must keep saying so,
  // because the setting lives outside the repo files.
  assert.match(dataUpdate, /can_approve_pull_request_reviews/);
  assert.match(dataUpdate, /Allow GitHub Actions to create and approve pull requests/);
});

test("data-update write token is absent until the final push/PR step", () => {
  assert.match(dataUpdate, /persist-credentials: false/);
  assert.doesNotMatch(dataUpdate, /persist-credentials: true/);
  const tokenUses = [...dataUpdate.matchAll(/GH_TOKEN/g)];
  assert.equal(tokenUses.length, 2); // env assignment + comment
  const prStepIdx = dataUpdate.indexOf("- name: Open data update PR");
  assert.ok(prStepIdx !== -1);
  assert.ok(dataUpdate.indexOf("GH_TOKEN:") > prStepIdx);
  assert.match(dataUpdate, /gh auth setup-git/);
  assert.doesNotMatch(dataUpdate, /x-access-token/);
  assert.match(dataUpdate, /skippedEmergency/);
  assert.match(dataUpdate, /Per-prefecture count deltas/);
  assert.match(dataUpdate, /grep '\^sanity:' \/tmp\/update-data\.log/);
});
