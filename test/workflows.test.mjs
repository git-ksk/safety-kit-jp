import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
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

function runDownloadStep(t, updaterStatus) {
  const step = dataUpdate.split("      - name: Download and convert latest GSI data\n")[1]
    ?.split("\n      - name: ")[0];
  assert.ok(step, "download step must exist");
  // Match the GitHub runner's real shell template for this step. A
  // missing explicit shell must reproduce the default runner behavior.
  const shell = /^        shell: (.+)$/m.exec(step)?.[1];
  assert.ok(shell === undefined || shell === "bash");
  assert.doesNotMatch(step, /continue-on-error:/);
  const run = /^        run: \|\n((?: {10}\S[^\n]*\n?)+)/m.exec(step)?.[1];
  assert.ok(run, "download step must contain a shell script");
  const dir = mkdtempSync(join(tmpdir(), "safety-data-workflow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, "packages/data/data");
  const bin = join(dir, "bin");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(dataDir, "manifest.json"), '{ "fixture": true }\n');
  writeFileSync(
    join(bin, "npm"),
    '#!/bin/sh\n[ "$*" = "run update-data" ] || exit 99\n' +
      'echo "updater output"\necho "updater diagnostic" >&2\nexit "$UPDATER_STATUS"\n',
    { mode: 0o700 },
  );
  // Run the real step body without writing to the machine's shared /tmp.
  const script = run.replace(/^ {10}/gm, "").replace(
    /\/tmp\/(old-manifest\.json|update-data\.log)\b/g,
    (_, name) => '"$WORKFLOW_TEST_TMP/' + name + '"',
  ) + '\nprintf "downstream reached\\n"\n';
  const args = shell === "bash" ? ["--noprofile", "--norc", "-eo", "pipefail"] : ["-e"];
  const result = spawnSync("bash", [...args, "-c", script], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: bin + ":" + process.env.PATH,
      UPDATER_STATUS: String(updaterStatus),
      WORKFLOW_TEST_TMP: dir,
    },
  });
  assert.ifError(result.error);
  assert.match(readFileSync(join(dir, "update-data.log"), "utf8"),
    /^updater output\nupdater diagnostic\n$/);
  return result;
}

test("weekly data download writes its log but stops on updater failure", (t) => {
  const result = runDownloadStep(t, 17);
  assert.equal(result.status, 17);
  assert.doesNotMatch(result.stdout, /downstream reached/);
});

test("weekly data download still proceeds and writes its log on updater success", (t) => {
  const result = runDownloadStep(t, 0);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /downstream reached/);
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
