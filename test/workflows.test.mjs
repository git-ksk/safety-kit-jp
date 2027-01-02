import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execSync, spawnSync } from "node:child_process";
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

test("data-update runs weekly (Mon 03:17 JST) and manually", () => {
  assert.match(dataUpdate, /cron: "17 18 \* \* 0"/);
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

// Issue #443: the non-distributed offline-map browser runner runs in
// real headless Chrome on Linux CI. Pin the fail-closed properties:
// explicit Chrome/Node/commit recording, a missing-Chrome negative
// control, finite timeouts, no skip/continue-on-error path, and
// verified cleanup. The existing Node 20/22 build+test matrix and
// read-only permissions above must stay as they are.
test("CI runs offline-map browser QA fail-closed on Linux Chrome", () => {
  assert.match(ci, /matrix:\s*\n\s+node: \[20, 22\]/);
  const job = ci.split("\n  offline-map-browser:\n")[1];
  assert.ok(job, "offline-map-browser job exists");
  assert.match(job, /runs-on: ubuntu-latest/);
  assert.match(job, /timeout-minutes: 10/);
  assert.match(job, /node-version: 22/);
  assert.doesNotMatch(job, /continue-on-error:/);
  assert.doesNotMatch(job, /secrets\./);
  // Chrome is discovered explicitly and its absence fails the job.
  assert.match(job, /command -v google-chrome/);
  assert.match(job, /failing instead of skipping/);
  assert.match(job, /"\$chrome" --version/);
  assert.match(job, /target commit \(GITHUB_SHA\): \$GITHUB_SHA/);
  assert.match(job, /git rev-parse HEAD/);
  // F1 negative controls share the gate entry point with the normal
  // run: missing Chrome, abnormal exit, short timeout, and exit 0
  // without completion evidence must all be rejected by the gate.
  assert.match(job, /Negative controls \(gate must reject failure modes\)/);
  assert.match(job, /browser-runner-gate\.mjs/);
  assert.match(job, /--chrome \/nonexistent\/google-chrome/);
  assert.match(job, /expect_gate_failure "abnormal exit"/);
  assert.match(job, /expect_gate_failure "short timeout"/);
  assert.match(job, /expect_gate_failure "exit 0 without completion evidence"/);
  // The verified #441 runner itself runs through the gate under a
  // finite timeout; provider contact is recorded as none only with
  // completion evidence, otherwise unconfirmed. No tee log (F2).
  assert.match(job, /browser-runner-gate\.mjs --timeout-ms 300000/);
  assert.match(job, /provider_contact="unconfirmed/);
  assert.doesNotMatch(job, /tee \/tmp\//);
  assert.match(
    job,
    /node packages\/pwa\/qa\/offline-map-browser-runner\.mjs/,
  );
  assert.match(job, /GITHUB_STEP_SUMMARY/);
  assert.match(job, /exit "\$status"/);
  // Cleanup is verified even after failure/timeout, and leftovers
  // fail the job instead of passing silently.
  assert.match(job, /Verify browser QA cleanup/);
  assert.match(job, /if: always\(\)/);
  assert.match(job, /skj-offline-runner-/);
  assert.match(job, /leftover browser QA temp log/);
  assert.match(job, /exit "\$leftover"/);
  // F4: cleanup reclaims leftover owned groups (TERM, wait, KILL
  // only if still present), reads back process/dir absence, only
  // touches this user's processes and owned non-symlink temp dirs
  // under TMPDIR, and treats a pgrep error as failure, not absence.
  assert.match(job, /pgrep -u "\$uid" -f/);
  assert.match(job, /pgrep -g "\$1"/);
  assert.match(job, /kill -TERM "-\$pgid"/);
  assert.match(job, /kill -KILL "-\$pgid"/);
  assert.match(job, /wait_groups_gone 10/);
  assert.match(job, /final readback/);
  assert.match(job, /\[ ! -L "\$dir" \] && \[ -O "\$dir" \]/);
  assert.match(job, /TMPDIR:-\/tmp/);
  assert.match(job, /pgrep failed with status/);
  assert.match(job, /timeout with TERM-ignoring child/);
  assert.match(job, /--term-grace-ms 1000/);
});

// Issue #455: the real-acceptance runner's --local-fixture storage
// regression (19 scenarios) runs in the same job through the same
// gate. Pin the fixed local-fixture argv, the absence of any
// real-acceptance flag anywhere in CI, the negative controls, the
// step order (cleanup last), and cleanup coverage of the
// local-fixture work prefix.
test("CI runs local-fixture regression fail-closed, never real acceptance", () => {
  const job = ci.split("\n  offline-map-browser:\n")[1];
  assert.ok(job, "offline-map-browser job exists");
  assert.doesNotMatch(ci, /--real-acceptance/);
  assert.doesNotMatch(ci, /--reviewed-at|--confirm-terms|--proxy-server/);
  assert.match(
    job,
    /browser-runner-gate\.mjs \\\n\s+--local-fixture-evidence --timeout-ms 180000 -- \\\n\s+node packages\/pwa\/qa\/offline-map-real-acceptance\.mjs \\\n\s+--local-fixture --chrome "\$CHROME_BIN"/,
  );
  assert.match(job, /expect_gate_failure "local-fixture non-fixture command"/);
  assert.match(job, /expect_gate_failure "local-fixture missing Chrome"/);
  assert.match(job, /Offline-map local-fixture regression \(#455\)/);
  assert.match(job, /not a real acceptance/);
  assert.match(job, /\[s\]kj-offline-\(runner\|real\)-/);
  assert.match(job, /skj-offline-real-\*/);
  const order = [
    "Record Chrome version and target commit",
    "Negative controls (gate must reject failure modes)",
    "Run offline-map browser runner (loopback only)",
    "Run offline-map local-fixture regression (loopback only)",
    "Verify browser QA cleanup",
  ].map((name) => job.indexOf(name));
  assert.ok(order.every((index) => index >= 0), "all steps present");
  assert.deepEqual(order, [...order].sort((a, b) => a - b),
    "steps run in order with cleanup last");
});


// F4 residual (#458): the cleanup step may delete owned temp/log
// only after every tracked PGID is confirmed gone and pid
// detection itself succeeded. Run the real step body with mocked
// pgrep/ps/kill/sleep (bash functions shadow the builtins) so
// synthetic delayed, unrecovered, and unobservable groups can be
// exercised without real Chrome processes.
function runCleanupStep(t, mode, { withTemp = true } = {}) {
  const step = ci.split("      - name: Verify browser QA cleanup\n")[1];
  assert.ok(step, "cleanup step must exist");
  const run = /^        run: \|\n((?: {10}.*\n?)+)/m.exec(step)?.[1];
  assert.ok(run, "cleanup step must contain a shell script");
  const script = run.replace(/^ {10}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "safety-cleanup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  if (withTemp) {
    mkdirSync(join(tmp, "skj-offline-runner-fixture"));
    mkdirSync(join(tmp, "skj-offline-real-fixture"));
    writeFileSync(join(tmp, "skj-browser-runner.log"), "log\n");
  }
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  // Mock state lives in files under MOCK_DIR because detect_pids
  // runs in command-substitution subshells. Tracked pid/pgid is
  // 4242; the step's own group is reported as 9999.
  const prelude = [
    "sleep() { :; }",
    "pgrep() {",
    '  if [ "$1" = "-g" ]; then',
    '    if [ "$MOCK_MODE" = "unrecovered" ]; then return 0; fi',
    '    if [ "$MOCK_MODE" = "group-observe-fail" ]; then return 2; fi',
    '    if [ "$MOCK_MODE" = "multi-unrecovered" ] && [ "$2" = "5252" ]; then return 0; fi',
    '    if [ "$MOCK_MODE" = "delayed-term" ]; then',
    "      local g=0",
    '      if [ -f "$MOCK_DIR/group-count" ]; then g="$(cat "$MOCK_DIR/group-count")"; fi',
    "      g=$((g + 1))",
    '      printf \'%s\' "$g" > "$MOCK_DIR/group-count"',
    '      if [ "$g" -le 3 ]; then return 0; fi',
    "      return 1",
    "    fi",
    '    if [ -f "$MOCK_DIR/gone-$2" ]; then return 1; fi',
    "    return 0",
    "  fi",
    "  local n=0",
    '  if [ -f "$MOCK_DIR/pgrep-count" ]; then n="$(cat "$MOCK_DIR/pgrep-count")"; fi',
    "  n=$((n + 1))",
    '  printf \'%s\' "$n" > "$MOCK_DIR/pgrep-count"',
    '  case "$MOCK_MODE" in',
    "    clean) return 1 ;;",
    '    detect-fail) echo "pgrep boom" >&2; return 2 ;;',
    "    remaining) echo 4242; return 0 ;;",
    '    redetect-fail) if [ "$n" -eq 1 ]; then echo 4242; return 0; fi; return 2 ;;',
    '    multi-unrecovered) if [ "$n" -eq 1 ]; then printf "4242\\n4243\\n5252\\n"; return 0; fi; return 1 ;;',
    '    *) if [ "$n" -eq 1 ]; then echo 4242; return 0; fi; return 1 ;;',
    "  esac",
    "}",
    "ps() {",
    '  local pid="${@: -1}"',
    '  if [ "$pid" = "4243" ]; then echo 4242; return 0; fi',
    '  if [ "$pid" = "5252" ]; then echo 5252; return 0; fi',
    '  if [ "$pid" != "4242" ]; then',
    '    if [ "$MOCK_MODE" = "own-ps-fail" ]; then return 1; fi',
    "    echo 9999; return 0",
    "  fi",
    '  if [ "$MOCK_MODE" = "ps-fail" ]; then return 1; fi',
    '  if [ "$MOCK_MODE" = "bad-pgid" ]; then echo 1; return 0; fi',
    '  if [ "$MOCK_MODE" = "own-group" ]; then echo 9999; return 0; fi',
    "  echo 4242; return 0",
    "}",
    "kill() {",
    '  printf \'%s\\n\' "$*" >> "$MOCK_DIR/kill.log"',
    '  case "$1" in',
    "    -TERM)",
    '      case "$MOCK_MODE" in',
    "        delayed-kill|delayed-term|unrecovered|group-observe-fail) ;;",
    '        multi-unrecovered) if [ "$2" = "-4242" ]; then : > "$MOCK_DIR/gone-4242"; fi ;;',
    '        *) : > "$MOCK_DIR/gone-${2#-}" ;;',
    "      esac",
    "      ;;",
    "    -KILL)",
    '      if [ "$MOCK_MODE" = "delayed-kill" ]; then : > "$MOCK_DIR/gone-4242"; fi',
    "      ;;",
    "  esac",
    "  return 0",
    "}",
    "",
  ].join("\n");
  const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", prelude + script], {
    encoding: "utf8",
    env: {
      ...process.env,
      TMPDIR: tmp,
      GITHUB_STEP_SUMMARY: summary,
      MOCK_DIR: dir,
      MOCK_MODE: mode,
    },
  });
  const killLog = existsSync(join(dir, "kill.log"))
    ? readFileSync(join(dir, "kill.log"), "utf8")
    : "";
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    tempDir: join(tmp, "skj-offline-runner-fixture"),
    tempRealDir: join(tmp, "skj-offline-real-fixture"),
    tempLog: join(tmp, "skj-browser-runner.log"),
    killLog,
  };
}

test("cleanup deletes owned temp only after tracked groups are confirmed gone", (t) => {
  // No leftover at all: verified clean, exit 0.
  const clean = runCleanupStep(t, "clean", { withTemp: false });
  assert.equal(clean.status, 0, clean.output);
  assert.match(clean.output, /cleanup verified/);

  // Normal group termination on TERM: temp/log deleted, readback
  // clean, but the job still fails because a leftover existed.
  const normal = runCleanupStep(t, "normal");
  assert.equal(normal.status, 1, normal.output);
  assert.match(normal.output, /reclaimed and read back gone/);
  assert.equal(existsSync(normal.tempDir), false);
  assert.equal(existsSync(normal.tempRealDir), false);
  assert.equal(existsSync(normal.tempLog), false);
  assert.match(normal.killLog, /-TERM -4242/);
  assert.doesNotMatch(normal.killLog, /-KILL/);

  // Delayed termination: TERM is not enough, KILL ends the group,
  // and only then is temp/log deleted.
  const delayed = runCleanupStep(t, "delayed-kill");
  assert.equal(delayed.status, 1, delayed.output);
  assert.match(delayed.output, /reclaimed and read back gone/);
  assert.equal(existsSync(delayed.tempDir), false);
  assert.equal(existsSync(delayed.tempLog), false);
  assert.match(delayed.killLog, /-TERM -4242/);
  assert.match(delayed.killLog, /-KILL -4242/);

  // Delayed termination inside the TERM grace: the group is
  // observed alive a few times, then gone; no KILL is sent.
  const delayedTerm = runCleanupStep(t, "delayed-term");
  assert.equal(delayedTerm.status, 1, delayedTerm.output);
  assert.match(delayedTerm.output, /reclaimed and read back gone/);
  assert.equal(existsSync(delayedTerm.tempDir), false);
  assert.match(delayedTerm.killLog, /-TERM -4242/);
  assert.doesNotMatch(delayedTerm.killLog, /-KILL/);

  // Temp-only leftover (no process): deleted, job still fails,
  // nothing is signalled.
  const tempOnly = runCleanupStep(t, "clean");
  assert.equal(tempOnly.status, 1, tempOnly.output);
  assert.equal(existsSync(tempOnly.tempDir), false);
  assert.equal(existsSync(tempOnly.tempRealDir), false);
  assert.equal(existsSync(tempOnly.tempLog), false);
  assert.equal(tempOnly.killLog, "");

  // A matched pid in our own group is excluded, never signalled.
  const ownGroup = runCleanupStep(t, "own-group");
  assert.equal(ownGroup.status, 1, ownGroup.output);
  assert.equal(existsSync(ownGroup.tempDir), false);
  assert.equal(ownGroup.killLog, "");
});

test("cleanup preserves owned temp and fails when groups are unconfirmed", (t) => {
  // Unrecovered group: cmdline search finds nothing after TERM/KILL
  // (mocked pgrep -f returns no pid), but the tracked PGID is
  // still present, so temp/log stay and nothing is "reclaimed".
  const unrecovered = runCleanupStep(t, "unrecovered");
  assert.equal(unrecovered.status, 1, unrecovered.output);
  assert.doesNotMatch(unrecovered.output, /reclaimed/);
  assert.match(unrecovered.output, /preserving owned/);
  assert.equal(existsSync(unrecovered.tempDir), true);
  assert.equal(existsSync(unrecovered.tempRealDir), true);
  assert.equal(existsSync(unrecovered.tempLog), true);
  assert.match(unrecovered.killLog, /-TERM -4242/);
  assert.match(unrecovered.killLog, /-KILL -4242/);

  // Group observation itself fails: never treated as gone.
  const groupObserveFail = runCleanupStep(t, "group-observe-fail");
  assert.equal(groupObserveFail.status, 1, groupObserveFail.output);
  assert.doesNotMatch(groupObserveFail.output, /reclaimed/);
  assert.equal(existsSync(groupObserveFail.tempDir), true);
  assert.equal(existsSync(groupObserveFail.tempLog), true);

  // Pid detection failure: no signalling, temp/log preserved.
  const detectFail = runCleanupStep(t, "detect-fail");
  assert.equal(detectFail.status, 1, detectFail.output);
  assert.doesNotMatch(detectFail.output, /reclaimed/);
  assert.equal(existsSync(detectFail.tempDir), true);
  assert.equal(existsSync(detectFail.tempLog), true);
  assert.equal(detectFail.killLog, "");

  // ps cannot observe the matched pid's group: preserved, no
  // signalling of an untracked group.
  const psFail = runCleanupStep(t, "ps-fail");
  assert.equal(psFail.status, 1, psFail.output);
  assert.doesNotMatch(psFail.output, /reclaimed/);
  assert.equal(existsSync(psFail.tempDir), true);
  assert.equal(existsSync(psFail.tempLog), true);
  assert.equal(psFail.killLog, "");

  // A matched pid in pgid 1 is never signalled and temp is kept.
  const badPgid = runCleanupStep(t, "bad-pgid");
  assert.equal(badPgid.status, 1, badPgid.output);
  assert.doesNotMatch(badPgid.output, /reclaimed/);
  assert.equal(existsSync(badPgid.tempDir), true);
  assert.equal(existsSync(badPgid.tempLog), true);
  assert.equal(badPgid.killLog, "");

  // Tracked group gone but a matching process remains: temp/log
  // are preserved instead of deleted under a possible writer.
  const remaining = runCleanupStep(t, "remaining");
  assert.equal(remaining.status, 1, remaining.output);
  assert.doesNotMatch(remaining.output, /reclaimed/);
  assert.equal(existsSync(remaining.tempDir), true);
  assert.equal(existsSync(remaining.tempLog), true);

  // Detection succeeds first, then fails on the post-TERM
  // re-detection: temp/log preserved, never "reclaimed".
  const redetectFail = runCleanupStep(t, "redetect-fail");
  assert.equal(redetectFail.status, 1, redetectFail.output);
  assert.doesNotMatch(redetectFail.output, /reclaimed/);
  assert.equal(existsSync(redetectFail.tempDir), true);
  assert.equal(existsSync(redetectFail.tempLog), true);
  assert.match(redetectFail.killLog, /-TERM -4242/);
  assert.doesNotMatch(redetectFail.killLog, /-KILL/);

  // Multiple pids across two groups, one group unrecovered: the
  // shared group is signalled once, the stuck group gets KILL,
  // and all temp/log are preserved.
  const multi = runCleanupStep(t, "multi-unrecovered");
  assert.equal(multi.status, 1, multi.output);
  assert.doesNotMatch(multi.output, /reclaimed/);
  assert.equal(existsSync(multi.tempDir), true);
  assert.equal(existsSync(multi.tempRealDir), true);
  assert.equal(existsSync(multi.tempLog), true);
  assert.equal(multi.killLog.match(/-TERM -4242/g).length, 1);
  assert.match(multi.killLog, /-TERM -5252/);
  assert.match(multi.killLog, /-KILL -5252/);
  assert.doesNotMatch(multi.killLog, /-KILL -4242/);

  // Own process group cannot be observed: nothing is signalled
  // or deleted.
  const ownPsFail = runCleanupStep(t, "own-ps-fail");
  assert.equal(ownPsFail.status, 1, ownPsFail.output);
  assert.doesNotMatch(ownPsFail.output, /reclaimed/);
  assert.equal(existsSync(ownPsFail.tempDir), true);
  assert.equal(existsSync(ownPsFail.tempLog), true);
  assert.equal(ownPsFail.killLog, "");

  // Static lock: the post-KILL wait result is never discarded.
  assert.doesNotMatch(ci, /wait_groups_gone 5[^\n]*\|\| true/);
  assert.match(ci, /processes_confirmed_gone/);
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
    '#!/bin/sh\n[ "$*" = "run update-data -- --csv-out-dir /tmp/gsi-source-csv" ] || exit 99\n' +
      'echo "updater output"\necho "updater diagnostic" >&2\nexit "$UPDATER_STATUS"\n',
    { mode: 0o700 },
  );
  // Run the real step body without writing to the machine's shared /tmp.
  const script = run.replace(/^ {10}/gm, "").replace(
    /\/tmp\/(old-manifest\.json|update-data-attempted-at\.txt|update-data\.log)\b/g,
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
  assert.match(readFileSync(join(dir, "update-data-attempted-at.txt"), "utf8"),
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\n$/);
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

function fixtureGitEnvironment(inherited = process.env) {
  return Object.fromEntries(
    Object.entries(inherited).filter(([key]) => !key.startsWith("GIT_")),
  );
}

const foreignGitEnvironment = {
  ...process.env,
  GIT_DIR: "/nonexistent-safety-kit-test/foreign.git",
  GIT_WORK_TREE: "/nonexistent-safety-kit-test",
  GIT_INDEX_FILE: "/nonexistent-safety-kit-test/index",
};

// Run the real diff step from the workflow in a fixture git repository,
// so "no change", "changed", and "could not determine" stay distinct
// behaviors (ROADMAP D2), not text-only claims.
function runDiffStep(t, mode, inherited = process.env, invalid = {}) {
  const step = dataUpdate.split("      - name: Check for data changes\n")[1]
    ?.split("\n      - name: ")[0];
  assert.ok(step, "diff step must exist");
  assert.doesNotMatch(step, /continue-on-error:/);
  const shell = /^        shell: (.+)$/m.exec(step)?.[1];
  assert.ok(shell === undefined || shell === "bash");
  // The script nests (if/else), so take every line after "run: |"
  // instead of the flat-line pattern the download helper uses.
  const run = step.split("        run: |\n")[1];
  assert.ok(run, "diff step must contain a shell script");
  for (const line of run.split("\n")) {
    assert.ok(line === "" || line.startsWith("          "), line);
  }
  const dir = mkdtempSync(join(tmpdir(), "safety-data-diff-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, "packages/data/data");
  mkdirSync(dataDir, { recursive: true });
  const helper = join(dir, "packages/data/scripts");
  mkdirSync(helper, { recursive: true });
  for (const name of ["record-update-check.mjs", "update-check-record.mjs", "verify-data.mjs"]) {
    writeFileSync(join(helper, name), readFileSync(join(root, "packages/data/scripts", name)));
  }
  const attemptedAt = "2026-12-16T00:00:00.000Z";
  const changedDate = "2026-12-16T00:01:00.000Z";
  const oldDate = "2026-12-08T00:00:00Z";
  const verifiedAt = "2026-12-16T00:02:00.000Z";
  const manifestPath = join(dataDir, "manifest.json");
  // A caller such as a Git hook can export repository/index overrides.
  const env = fixtureGitEnvironment(inherited);
  const git = (args) =>
    execSync("git -c core.hooksPath=/dev/null " + args, { cwd: dir, encoding: "utf8", env }).trim();
  git("init -q -b main");
  git("config user.name fixture");
  git("config user.email fixture@example.invalid");
  writeFileSync(manifestPath,
    JSON.stringify({ retrievedAt: oldDate, rowFormatVersion: 2, fixture: 1 }) + "\n");
  git("add packages/data/data");
  git("commit -qm base");
  writeFileSync(join(dir, "old-manifest.json"), readFileSync(manifestPath));
  const recordPath = join(dir, "safety-kit-update-check.json");
  if (invalid.previousRecord) writeFileSync(recordPath, invalid.previousRecord);
  if (mode === "changed") {
    writeFileSync(manifestPath,
      JSON.stringify({ retrievedAt: changedDate, rowFormatVersion: 2, fixture: 2 }) + "\n");
  } else if (mode === "outside-only") {
    writeFileSync(join(dir, "unrelated.txt"), "not bundled data\n");
  }
  if (mode === "git-fails") {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      '#!/bin/sh\necho "fatal: fixture git failure" >&2\nexit 128\n',
      { mode: 0o700 },
    );
    env.PATH = bin + ":" + env.PATH;
  }
  const output = join(dir, "github-output.txt");
  const summary = join(dir, "summary.md");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  env.GITHUB_OUTPUT = output;
  env.GITHUB_STEP_SUMMARY = summary;
  const manifestBefore = readFileSync(manifestPath, "utf8");
  writeFileSync(join(dir, "verify-data-report.json"), JSON.stringify({
    ok: true, problems: [], retrievedAt: JSON.parse(manifestBefore).retrievedAt,
    rowFormatVersion: 2, verifiedAt, ...invalid.report,
  }));
  writeFileSync(join(dir, "update-data-attempted-at.txt"), (invalid.attemptedAt ?? attemptedAt) + "\n");
  env.WORKFLOW_TEST_TMP = dir;
  env.RUNNER_TEMP = dir;
  const script = run.replace(/^ {10}/gm, "").replace(
    /\/tmp\/(verify-data-report\.json|update-data-attempted-at\.txt|old-manifest\.json)\b/g,
    (_, name) => '"$WORKFLOW_TEST_TMP/' + name + '"',
  );
  const args = shell === "bash"
    ? ["--noprofile", "--norc", "-eo", "pipefail"]
    : ["-e"];
  const result = spawnSync("bash", [...args, "-c", script], {
    cwd: dir,
    encoding: "utf8",
    env,
  });
  assert.ifError(result.error);
  return {
    result, manifestBefore, manifestAfter: readFileSync(manifestPath, "utf8"),
    attemptedAt, verifiedAt, recordPath,
    publishedManifest: join(dir, "old-manifest.json"), candidateManifest: manifestPath,
    candidateFiles: readdirSync(dataDir),
    output: readFileSync(output, "utf8"),
    summary: readFileSync(summary, "utf8"),
  };
}

test("unsuccessful weekly run distinguishes retrieval, verifier, and later failures", (t) => {
  const step = dataUpdate
    .split("      - name: Summarize unsuccessful update-check run\n")[1]
    ?.split("\n      - name: ")[0];
  assert.ok(step, "failure summary step must exist");
  assert.match(step, /if: failure\(\)/);
  assert.match(step, /DOWNLOAD_OUTCOME: \$\{\{ steps\.download\.outcome \}\}/);
  assert.match(step, /VERIFY_OUTCOME: \$\{\{ steps\.verify\.outcome \}\}/);
  const run = step.split("        run: |\n")[1];
  assert.ok(run);
  const dir = mkdtempSync(join(tmpdir(), "safety-data-failed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = join(dir, "update-data-attempted-at.txt");
  const summary = join(dir, "summary.md");
  const manifest = join(dir, "old-manifest.json");
  const manifestBytes = JSON.stringify({ retrievedAt: "2026-12-08T00:00:00Z" }) + "\n";
  writeFileSync(manifest, manifestBytes);
  const script = run.replace(/^ {10}/gm, "").replace(
    /\/tmp\/(update-data-attempted-at\.txt|old-manifest\.json)\b/g,
    (_, name) => '"' + join(dir, name) + '"',
  );
  function runSummary(download, verify, attempt) {
    if (attempt == null) rmSync(start, { force: true });
    else writeFileSync(start, attempt);
    writeFileSync(summary, "");
    const env = {
      ...process.env, GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: dir,
      DOWNLOAD_OUTCOME: download, VERIFY_OUTCOME: verify,
    };
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script],
      { cwd: dir, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(manifest, "utf8"), manifestBytes);
    const text = readFileSync(summary, "utf8");
    assert.match(text, /retrievedAt \(before this run\): 2026-12-08T00:00:00Z/);
    assert.match(text, /does not show the published data is current/);
    return text;
  }
  const attempt = "2026-12-16T00:00:00.000Z\n";
  for (const [download, time] of [["skipped", null], ["skipped", attempt], ["failure", ""], ["failure", "untrusted"]]) {
    const before = runSummary(download, "skipped", time);
    assert.match(before, /was not attempted/);
    assert.doesNotMatch(before, /Attempt started at|check FAILED|untrusted|succeeded/);
  }
  const convert = runSummary("failure", "skipped", attempt);
  assert.match(convert, /Download or conversion FAILED; independent verification was not run/);
  assert.match(convert, /Attempt started at: 2026-12-16T00:00:00\.000Z/);
  assert.doesNotMatch(convert, /verification step FAILED|succeeded/);

  const verify = runSummary("success", "failure", attempt);
  assert.match(verify, /Independent verification step FAILED/);
  assert.doesNotMatch(verify, /succeeded/);
  const incomplete = runSummary("success", "skipped", attempt);
  assert.match(incomplete, /independent verification did not complete/);
  assert.doesNotMatch(incomplete, /was not attempted|succeeded/);
  const recorder = runSummary("success", "success", attempt);
  assert.match(recorder, /Independent verification succeeded; post-verification processing FAILED/);
  assert.doesNotMatch(recorder, /verification step FAILED|no verification success/);
});

test("weekly diff step reports no change without claiming the PR path works", (t) => {
  const { result, output, summary, manifestBefore, manifestAfter } = runDiffStep(t, "clean");
  assert.equal(result.status, 0);
  assert.equal(output, "written=true\nchanged=false\n");
  assert.equal(manifestAfter, manifestBefore);
  assert.match(summary, /Verification against this retrieval succeeded; no bundled-data changes were produced/);
  assert.match(summary, /retrievedAt was not rewritten/);
  assert.match(summary, /pet overlay is not covered/);
  assert.match(summary, /PR creation path was not exercised/);
});

test("weekly diff step reports a bundled-data change", (t) => {
  const {
    result, output, summary, manifestBefore, manifestAfter, attemptedAt, verifiedAt,
  } = runDiffStep(t, "changed");
  assert.equal(result.status, 0);
  assert.equal(output, "changed=true\n");
  assert.deepEqual(JSON.parse(manifestAfter), {
    ...JSON.parse(manifestBefore),
    updateCheck: { status: "succeeded", attemptedAt, checkedAt: verifiedAt, changed: true },
  });
  assert.match(summary, /GSI data changed:/);
  assert.match(summary, /not yet an update/);
  assert.match(summary, /manifest\.json/);
});

test("weekly diff step ignores changes outside the bundled data", (t) => {
  const { result, output } = runDiffStep(t, "outside-only");
  assert.equal(result.status, 0);
  assert.equal(output, "written=true\nchanged=false\n");
});

test("weekly diff step fails instead of reporting no change when git fails", (t) => {
  const { result, output, summary } = runDiffStep(t, "git-fails");
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(output, /changed=/);
  assert.doesNotMatch(summary, /Verification .*succeeded/);
});

test("weekly diff claims no success on failed, mismatched, or backdated verification", (t) => {
  for (const invalid of [
    { report: { ok: false, problems: ["comparison failed"] } },
    { report: { retrievedAt: "2026-12-07T00:00:00.000Z" } },
    { report: { rowFormatVersion: 1 } },
    { report: { verifiedAt: "2026-12-15T23:59:00.000Z" } },
    { report: { verifiedAt: "2026-11-31T00:00:00.000Z" } },
    { report: { verifiedAt: "9999-12-31T00:00:00.000Z" } },
  ]) {
    for (const mode of ["changed", "clean"]) {
      const { result, output, summary, manifestBefore, manifestAfter } =
        runDiffStep(t, mode, process.env, invalid);
      assert.notEqual(result.status, 0, JSON.stringify(invalid));
      assert.match(result.stderr, /record-update-check:/);
      assert.equal(output, "");
      assert.equal(summary, "");
      assert.equal(manifestAfter, manifestBefore);
    }
  }
});

test("weekly diff refuses a changed generation retrieved before this attempt", (t) => {
  const { result, output, manifestBefore, manifestAfter } = runDiffStep(t, "changed", process.env, {
    attemptedAt: "2026-12-16T00:01:30.000Z",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /chronology/);
  assert.equal(output, "");
  assert.equal(manifestAfter, manifestBefore);
});

test("weekly diff fixture ignores inherited Git repository overrides", (t) => {
  const { result, output } = runDiffStep(t, "clean", foreignGitEnvironment);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(output, "written=true\nchanged=false\n");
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

test("data-update independently verifies the generation against the same retrieval", () => {
  // The converter saves the exact CSV bytes it downloaded, and the
  // independent verifier reconciles against those files (never a
  // second download) before the diff/build/test/PR steps. A
  // mismatch must fail the job: no continue-on-error, no diff gate
  // (unchanged data is verified too).
  const downloadIdx = dataUpdate.indexOf(
    "npm run update-data -- --csv-out-dir /tmp/gsi-source-csv",
  );
  const verifyIdx = dataUpdate.indexOf("npm run verify-data --");
  const diffIdx = dataUpdate.indexOf("git status --porcelain -- packages/data/data");
  const buildIdx = dataUpdate.indexOf("npm run build");
  const prIdx = dataUpdate.indexOf("\n          gh pr create");
  assert.ok(downloadIdx !== -1 && verifyIdx !== -1);
  assert.ok(downloadIdx < verifyIdx && verifyIdx < diffIdx);
  assert.ok(verifyIdx < buildIdx && verifyIdx < prIdx);
  assert.match(
    dataUpdate,
    /--emergency \/tmp\/gsi-source-csv\/mergeFromCity_2\.csv/,
  );
  assert.match(
    dataUpdate,
    /--shelter \/tmp\/gsi-source-csv\/mergeFromCity_1\.csv/,
  );
  assert.match(dataUpdate, /--json-out \/tmp\/verify-data-report\.json/);
  const verifyStep = dataUpdate
    .split("      - name: Verify generated data against source CSVs\n")[1]
    ?.split("\n      - name: ")[0];
  assert.ok(verifyStep, "verify step must exist");
  assert.doesNotMatch(verifyStep, /continue-on-error:/);
  assert.doesNotMatch(verifyStep, /if: steps\.diff/);
  assert.match(verifyStep, /shell: bash/);
  // Evidence reaches the step summary and, when a PR is opened, its body.
  assert.match(dataUpdate, /csv sha256/);
  assert.match(dataUpdate, /Independent verification summary:/);
  assert.match(dataUpdate, /cat \/tmp\/verify\.md/);
});

test("data-update tests but does not propose non-legacy data while A2 is staged", () => {
  const testIdx = dataUpdate.indexOf("npm test");
  const guardIdx = dataUpdate.indexOf('if [ "$generated_version" != "1" ]; then');
  const pushIdx = dataUpdate.indexOf('git push origin');
  assert.ok(testIdx >= 0 && testIdx < guardIdx && guardIdx < pushIdx);
  assert.match(dataUpdate.slice(guardIdx, pushIdx), /ROADMAP A2[\s\S]+exit 0/);
});

test("data-update never merges and identifies its own PR strictly", () => {
  assert.doesNotMatch(dataUpdate, /gh pr merge/);
  // A title search alone must not decide that an update is already
  // proposed (ROADMAP D2): identity is same-repo + base + branch +
  // author + title, checked by the extracted block below.
  assert.doesNotMatch(dataUpdate, /--search "data-update in:title"/);
  assert.match(dataUpdate, /isCrossRepository == false/);
  assert.match(dataUpdate, /startswith\("auto\/data-update-"\)/);
  assert.match(dataUpdate, /app\/github-actions/);
  assert.match(dataUpdate, /git config user\.name "github-actions\[bot\]"/);
  // Only the bundled data directory is committed by the workflow;
  // update-check.json, even if accidentally placed there, is not.
  assert.match(dataUpdate, /git add -- packages\/data\/data ':\(exclude\)packages\/data\/data\/update-check\.json'\n/);
  assert.doesNotMatch(dataUpdate, /git add (-A|\.)/);
  // "No diff" must not read as proof that the PR path works.
  assert.match(dataUpdate, /PR creation path was not exercised/);
});

// Run the real existing-PR check block from the workflow in a fixture
// git repository with a stubbed gh, so identity matching and the
// stale-PR failure are behavioral, not text-only (ROADMAP D2).
function runExistingPrCheck(t, { prs, generated, prBranchData, ghStatus = 0, inherited = process.env }) {
  const block = dataUpdate
    .split("# BEGIN existing-data-update-pr-check")[1]
    ?.split("# END existing-data-update-pr-check")[0];
  assert.ok(block, "existing-PR check block must exist");
  const script = block
    .split("\n")
    .slice(1)
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n")
    .replace(
      /\/tmp\/(open-prs\.json|genuine-data-update-prs\.json|existing-manifest\.json)\b/g,
      (_, name) => '"$WORKFLOW_TEST_TMP/' + name + '"',
    ) + '\nprintf "proceed to create PR\\n"\n';
  const dir = mkdtempSync(join(tmpdir(), "safety-data-existing-pr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, "packages/data/data");
  mkdirSync(dataDir, { recursive: true });
  const env = fixtureGitEnvironment(inherited);
  const git = (args) =>
    execSync("git -c core.hooksPath=/dev/null " + args, { cwd: dir, encoding: "utf8", env }).trim();
  git("init -q -b main");
  git("config user.name fixture");
  git("config user.email fixture@example.invalid");
  const helper = join(dir, "packages/data/scripts");
  mkdirSync(helper, { recursive: true });
  writeFileSync(join(helper, "compare-update-pr.mjs"),
    readFileSync(join(root, "packages/data/scripts/compare-update-pr.mjs")));
  const writeData = (manifest, rows, {
    prefectureDate, invalidTail, duplicateKey, prefectureExtra,
  } = {}) => {
    const manifestText = JSON.stringify(manifest);
    writeFileSync(join(dataDir, "manifest.json"),
      (duplicateKey
        ? '{"retrievedAt":"2020-01-01T00:00:00Z",' + manifestText.slice(1)
        : manifestText) +
      (invalidTail ? "\nnot-json" : "\n"));
    for (let i = 1; i <= 47; i++) {
      const code = String(i).padStart(2, "0");
      writeFileSync(join(dataDir, code + ".json"), JSON.stringify({
        prefecture: "fixture " + code, code,
        retrievedAt: i === 1 && prefectureDate ? prefectureDate : manifest.retrievedAt,
        rowFormatVersion: 1, rows: i === 1 ? rows : [],
        ...(i === 1 ? prefectureExtra : {}),
      }) + "\n");
    }
  };
  writeData({ retrievedAt: "2026-12-01T00:00:00Z", counts: { emergency: 1 } }, [["base"]]);
  git("add packages/data/data");
  git("commit -qm base");
  git("checkout -qb auto/data-update-20261208-0300");
  writeData(prBranchData.manifest, prBranchData.rows, prBranchData);
  git("add packages/data/data");
  git("commit -qm pr-data");
  const prOid = git("rev-parse HEAD");
  git("checkout -q main");
  git("remote add origin " + dir);
  // The freshly generated (uncommitted) update in the working tree.
  writeData(generated.manifest, generated.rows, generated);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    '#!/bin/sh\n' +
      'if [ "$1 $2" = "auth setup-git" ]; then exit 0; fi\n' +
      'if [ "$1 $2" = "pr list" ]; then cat "$PR_FIXTURE"; exit "$GH_STATUS"; fi\n' +
      "exit 99\n",
    { mode: 0o700 },
  );
  const prFixture = join(dir, "prs.json");
  writeFileSync(prFixture, JSON.stringify(prs(prOid)) ?? "");
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...env,
      PATH: bin + ":" + env.PATH,
      PR_FIXTURE: prFixture,
      GH_STATUS: String(ghStatus),
      GITHUB_STEP_SUMMARY: summary,
      WORKFLOW_TEST_TMP: dir,
    },
  });
  assert.ifError(result.error);
  return { result, summary: readFileSync(summary, "utf8") };
}

const genuinePr = (oid, overrides = {}) => ({
  number: 44,
  title: "data-update: GSI shelter data 2026-12-08",
  url: "https://github.com/git-ksk/safety-kit-jp/pull/44",
  author: { login: "app/github-actions" },
  baseRefName: "main",
  headRefName: "auto/data-update-20261208-0300",
  headRefOid: oid,
  isCrossRepository: false,
  createdAt: "2026-12-08T00:00:00Z",
  ...overrides,
});
const prData = {
  manifest: { retrievedAt: "2026-12-08T00:00:00Z", counts: { emergency: 2 } },
  rows: [["pr"]],
};

test("existing update PR fixture also ignores inherited Git repository overrides", (t) => {
  const { result, summary } = runExistingPrCheck(t, {
    prs: (oid) => [genuinePr(oid)], generated: prData, prBranchData: prData,
    inherited: foreignGitEnvironment,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(summary, /already proposed/);
});

test("unrelated data-update-titled PRs do not block a real update", (t) => {
  for (const overrides of [
    { isCrossRepository: true },
    { author: { login: "someone-else" } },
    { baseRefName: "develop" },
    { headRefName: "feature/data-update" },
    { title: "docs: data-update notes" },
  ]) {
    const { result } = runExistingPrCheck(t, {
      prs: (oid) => [genuinePr(oid, overrides)],
      generated: prData,
      prBranchData: prData,
    });
    assert.equal(result.status, 0, JSON.stringify(overrides));
    assert.match(result.stdout, /proceed to create PR/);
  }
});

test("identical existing PR (retrievedAt aside) skips creation", (t) => {
  const { result, summary } = runExistingPrCheck(t, {
    prs: (oid) => [genuinePr(oid)],
    generated: {
      manifest: { retrievedAt: "2026-12-15T00:00:00Z", counts: { emergency: 2 } },
      rows: [["pr"]],
    },
    prBranchData: prData,
  });
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /proceed to create PR/);
  assert.match(summary, /already proposed/);
});

test("identical existing PR (updateCheck aside) skips creation (Q-04 slice 3)", (t) => {
  // A written generation now carries its check record; a later run
  // generating the same data with a newer record must still recognize
  // the existing PR as carrying this update, not fail it as stale.
  const record = (day) => ({
    status: "succeeded",
    attemptedAt: "2026-12-" + day + "T00:00:00.000Z",
    checkedAt: "2026-12-" + day + "T03:01:00.000Z",
    changed: true,
  });
  for (const oldManifest of [prData.manifest, { ...prData.manifest, updateCheck: record("08") }]) {
    const { result, summary } = runExistingPrCheck(t, {
      prs: (oid) => [genuinePr(oid)],
      generated: {
        manifest: {
          retrievedAt: "2026-12-15T00:00:00Z",
          counts: { emergency: 2 },
          updateCheck: record("15"),
        },
        rows: [["pr"]],
      },
      prBranchData: { manifest: oldManifest, rows: prData.rows },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /proceed to create PR/);
    assert.match(summary, /already proposed/);
  }
});

test("an existing PR cannot hide a prefecture field or a contradictory manifest check", (t) => {
  for (const options of [
    { prefectureExtra: { updateCheck: { status: "succeeded" } } },
    { manifest: { ...prData.manifest, updateCheck: { status: "failed" } } },
    { manifest: { ...prData.manifest, updateCheck: {
      status: "succeeded", changed: false,
      attemptedAt: "2026-12-08T00:00:00.000Z", checkedAt: "2026-12-08T00:00:01.000Z",
    } } },
  ]) {
    const { result, summary } = runExistingPrCheck(t, {
      prs: (oid) => [genuinePr(oid)], generated: prData, prBranchData: { ...prData, ...options },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(summary, /Stale data-update PR/);
    assert.doesNotMatch(summary, /already proposed/);
  }
});

test("stale existing PR fails instead of silently skipping the update", (t) => {
  const { result, summary } = runExistingPrCheck(t, {
    prs: (oid) => [genuinePr(oid)],
    generated: {
      manifest: { retrievedAt: "2026-12-15T00:00:00Z", counts: { emergency: 3 } },
      rows: [["newer"]],
    },
    prBranchData: prData,
  });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /proceed to create PR/);
  assert.match(result.stdout + result.stderr, /does not contain this update \(stale\)/);
  assert.match(summary, /Stale data-update PR blocks this update/);
});

test("duplicate JSON keys in the existing PR bundle fail closed (Q-09 slice 48)", (t) => {
  // Last-wins parsing would read the second retrievedAt, match the
  // generated bundle and skip as "already proposed", concealing the
  // ambiguous first value. The compare must refuse instead.
  const { result, summary } = runExistingPrCheck(t, {
    prs: (oid) => [genuinePr(oid)],
    generated: prData,
    prBranchData: { ...prData, duplicateKey: true },
  });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout, /proceed to create PR/);
  assert.doesNotMatch(summary, /already proposed/);
  assert.match(result.stdout + result.stderr, /Cannot verify/);
});

test("multiple genuine PRs and gh failure fail closed", (t) => {
  const multi = runExistingPrCheck(t, {
    prs: (oid) => [genuinePr(oid), genuinePr(oid, { number: 45 })],
    generated: prData,
    prBranchData: prData,
  });
  assert.equal(multi.result.status, 1);
  assert.doesNotMatch(multi.result.stdout, /proceed to create PR/);
  const ghFail = runExistingPrCheck(t, {
    prs: () => [],
    generated: prData,
    prBranchData: prData,
    ghStatus: 3,
  });
  assert.notEqual(ghFail.result.status, 0);
  assert.doesNotMatch(ghFail.result.stdout, /proceed to create PR/);
});

test("data-update documents the repo setting required for PR creation", () => {
  // With "Allow GitHub Actions to create and approve pull requests"
  // off (can_approve_pull_request_reviews=false), gh pr create fails
  // even with pull-requests: write. The workflow must keep saying so,
  // because the setting lives outside the repo files.
  assert.match(dataUpdate, /can_approve_pull_request_reviews/);
  assert.match(dataUpdate, /Allow GitHub Actions to create and approve pull requests/);
});

test("data-update write token is absent until the final push/PR/persist steps", () => {
  assert.match(dataUpdate, /persist-credentials: false/);
  assert.doesNotMatch(dataUpdate, /persist-credentials: true/);
  const tokenUses = [...dataUpdate.matchAll(/GH_TOKEN/g)];
  assert.equal(tokenUses.length, 3); // PR env + persist env + comment
  const prStepIdx = dataUpdate.indexOf("- name: Open data update PR");
  assert.ok(prStepIdx !== -1);
  assert.ok(dataUpdate.indexOf("GH_TOKEN:") > prStepIdx);
  assert.match(dataUpdate, /gh auth setup-git/);
  assert.doesNotMatch(dataUpdate, /x-access-token/);
  assert.match(dataUpdate, /skippedEmergency/);
  assert.match(dataUpdate, /Per-prefecture count deltas/);
  assert.match(dataUpdate, /grep '\^sanity:' \/tmp\/update-data\.log/);
});

test("data-update stores its record outside the proposed payload (Q-04)", () => {
  const restoreIdx = dataUpdate.indexOf("- name: Restore update-check record from previous run");
  const downloadIdx = dataUpdate.indexOf("- name: Download and convert latest GSI data");
  const persistIdx = dataUpdate.indexOf("- name: Persist update-check record for next run");
  const prIdx = dataUpdate.indexOf("- name: Open data update PR");
  assert.ok(restoreIdx !== -1 && restoreIdx < downloadIdx);
  assert.ok(prIdx !== -1 && prIdx < persistIdx);
  assert.match(dataUpdate, /auto\/update-check-record/);
  assert.match(dataUpdate, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(dataUpdate, /"\$RUNNER_TEMP\/safety-kit-update-check\.json" (succeeded|failed)/);
  assert.match(dataUpdate, /\[ "\$VERIFY_OUTCOME" != success \]/);
  assert.match(
    dataUpdate,
    /if: always\(\) && \(steps\.diff\.outputs\.written == 'true' \|\| steps\.failure-record\.outputs\.written == 'true'\)/,
  );
  const persistStep = dataUpdate.slice(persistIdx);
  assert.match(persistStep, /core\.hooksPath=\/dev\/null push/);
  assert.doesNotMatch(persistStep, /npm |node /);
  assert.match(persistStep, /RESTORED_UPDATE_CHECK_OID/);
  assert.match(persistStep, /git show FETCH_HEAD:packages\/data\/data\/manifest\.json \| cmp -s/);
});

test("weekly record preserves published A while B is held, and follows B only after adoption", (t) => {
  const clean = runDiffStep(t, "clean");
  assert.equal(clean.result.status, 0, clean.result.stderr);
  const aBytes = readFileSync(clean.recordPath, "utf8");
  const a = JSON.parse(aBytes);
  assert.equal(a.record.status, "succeeded");
  assert.equal(a.record.changed, false);
  const changed = runDiffStep(t, "changed", process.env, {
    previousRecord: aBytes,
    report: { verifiedAt: "2026-12-16T00:03:00.000Z" },
  });
  assert.equal(changed.result.status, 0, changed.result.stderr);
  assert.equal(changed.output, "changed=true\n", "held or failed adoption must not mark a bot record written");
  assert.equal(readFileSync(changed.recordPath, "utf8"), aBytes);
  assert.deepEqual(changed.candidateFiles, ["manifest.json"]);
  const b = JSON.parse(changed.manifestAfter);
  assert.equal(b.updateCheck.changed, true);
  assert.notEqual(b.updateCheck.checkedAt, a.record.checkedAt);

  const failure = (manifest, retrievedAt, attemptedAt) => {
    const result = spawnSync(process.execPath, [
      join(root, "packages/data/scripts/update-check-record.mjs"), changed.recordPath,
      "failed", attemptedAt, retrievedAt, "--bundled-manifest", manifest,
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(readFileSync(changed.recordPath, "utf8"));
  };
  const aFailure = failure(changed.publishedManifest, a.bundledRetrievedAt, "2026-12-17T00:00:00.000Z");
  assert.equal(aFailure.bundledRetrievedAt, a.bundledRetrievedAt);
  assert.equal(aFailure.record.lastSucceededAt, a.record.checkedAt);

  const bFailure = failure(changed.candidateManifest, b.retrievedAt, "2026-12-18T00:00:00.000Z");
  assert.equal(bFailure.bundledRetrievedAt, b.retrievedAt);
  assert.equal(bFailure.record.lastSucceededAt, b.updateCheck.checkedAt);
});

const pages = readFileSync(
  join(root, ".github/workflows/pages.yml"),
  "utf8",
);

test("pages deploy auto-publishes on merge to main (owner decision 2026-12-12)", () => {
  const onBlock = pages.match(/^on:\n((?: {2}.+\n)+)/m);
  assert.ok(onBlock, "top-level on block exists");
  assert.match(onBlock[1], /^ {2}push:\n {4}branches: \[main\]\n/);
  assert.match(onBlock[1], /"docs\/\*\*"/);
  assert.match(onBlock[1], /"packages\/pwa\/\*\*"/);
  assert.match(onBlock[1], /"packages\/data\/\*\*"/);
  assert.match(onBlock[1], / {2}workflow_dispatch:\n$/);
  // Q-04: republish after the weekly data check completes (success
  // or recorded failure) so its record reaches the PWA manifest.
  assert.match(
    onBlock[1],
    / {2}workflow_run:\n {4}workflows: \["Data update"\]\n {4}types: \[completed\]\n {4}branches: \[main\]\n/,
  );
  assert.doesNotMatch(pages, /^\s+(schedule|pull_request):/m);
  assert.match(pages, /if: github\.ref != 'refs\/heads\/main'/);
  assert.match(pages, /concurrency:\s*\n\s*group: pages/);
  assert.match(pages, /cancel-in-progress: false/);
});

test("pages builds trusted current main and guards the record snapshot before deploy", () => {
  const restoreIdx = pages.indexOf("Restore update-check record for the PWA build");
  const testIdx = pages.indexOf("npm test");
  const pwaIdx = pages.indexOf("npm run build:pwa -- --shelters-only");
  const recheckIdx = pages.indexOf("Recheck current Pages inputs before deploy");
  assert.ok(testIdx < restoreIdx && restoreIdx < pwaIdx && pwaIdx < recheckIdx);
  assert.ok(recheckIdx < pages.indexOf("actions/deploy-pages@"));
  assert.match(pages, /repository: \$\{\{ github\.repository \}\}\n\s+ref: \$\{\{ github\.sha \}\}\n\s+persist-credentials: false/);
  assert.match(pages, /head="\$\(git rev-parse HEAD\)"/);
  assert.match(pages, /PAGES_BUILD_SHA=\$head/);
  assert.match(pages, /node scripts\/pages-inputs\.mjs restore/);
  assert.match(pages, /node scripts\/pages-inputs\.mjs verify/);
  assert.match(pages, /"\$head" = "\$GITHUB_SHA"/);
  assert.match(pages, /node scripts\/pages-inputs\.mjs check-main/);
  assert.doesNotMatch(pages, /workflow_run\.head_(?:sha|branch)/);
});

test("pages token permissions are exactly contents read + pages/id-token write", () => {
  const block = pages.match(/^permissions:\n((?: {2}.+\n)+)/m);
  assert.ok(block, "top-level permissions block exists");
  assert.equal(
    block[1],
    "  contents: read\n  pages: write\n  id-token: write\n",
  );
  assert.equal(pages.match(/^\s+[\w-]+: write$/gm).length, 2);
  assert.match(pages, /persist-credentials: false/);
  assert.doesNotMatch(pages, /persist-credentials: true/);
});

test("pages publishes only the shelters-only PWA under /app/ after build+tests", () => {
  const buildIdx = pages.indexOf("npm run build\n");
  const testIdx = pages.indexOf("npm test");
  const pwaIdx = pages.indexOf("npm run build:pwa -- --shelters-only");
  const uploadIdx = pages.indexOf("actions/upload-pages-artifact@");
  const deployIdx = pages.indexOf("actions/deploy-pages@");
  assert.ok(buildIdx !== -1 && testIdx !== -1 && pwaIdx !== -1);
  assert.ok(uploadIdx !== -1 && deployIdx !== -1);
  assert.ok(buildIdx < testIdx && testIdx < pwaIdx);
  assert.ok(pwaIdx < uploadIdx && uploadIdx < deployIdx);
  // Docs at the root, app under /app/, docs tests never published.
  assert.match(pages, /cp docs\/\.nojekyll docs\/\*\.html docs\/\*\.css docs\/\*\.svg _site\//);
  assert.match(pages, /cp -R packages\/pwa\/dist-shelters-only\/\. _site\/app\//);
  assert.match(pages, /test ! -e _site\/test/);
  // No pet overlay; the shell must prove it is the public profile
  // with basemap as its only external connection.
  assert.match(pages, /test ! -e _site\/app\/data\/pet-status\.json/);
  assert.match(pages, /data-profile="shelters-only"/);
  assert.match(pages, /connect-src 'self' https:\/\/cyberjapandata\.gsi\.go\.jp; img-src 'self' data: blob:/);
  assert.match(pages, /test -f _site\/app\/basemap-ui\.js/);
  assert.match(pages, /test -f _site\/app\/vendor\/leaflet-1\.9\.4\/leaflet\.js/);
  // Every action is pinned to a full commit SHA, like CI/data-update.
  for (const line of pages.match(/^\s+uses: .+$/gm)) {
    assert.match(line, /uses: [\w-]+\/[\w-]+@[0-9a-f]{40} # v/);
  }
});

test("pages smoke-checks the published root and app after deploy", () => {
  const deployIdx = pages.indexOf("actions/deploy-pages@");
  const smokeIdx = pages.indexOf("Smoke-check the published site");
  assert.ok(deployIdx !== -1 && smokeIdx > deployIdx);
  assert.match(pages, /PAGE_URL: \$\{\{ steps\.deployment\.outputs\.page_url \}\}/);
  // D1: the revision stamp is not the pass criterion; every
  // published file is hash-checked against the build artifact.
  assert.match(pages, /sha256sum/);
  assert.match(pages, /find _site -type f -print0/);
  assert.match(pages, /does not match the build artifact/);
  assert.match(pages, /missing or unfetchable/);
  assert.ok(pages.indexOf("Stamp the published artifact") < pages.indexOf("Upload Pages artifact"));
  assert.ok(pages.includes('deployment-revision.txt?rev=${PAGES_BUILD_SHA}'));
  assert.ok(pages.includes('grep -Fxq "$PAGES_BUILD_SHA" "$verify_dir/revision"'));
});

test("pages smoke-check hash-verifies every published file against the artifact", () => {
  const step = pages.match(/- name: Smoke-check the published site\n[\s\S]*?run: \|\n((?: {10}.*\n)+)/);
  assert.ok(step, "smoke step exists");
  const script = step[1].split("\n").map((line) => line.slice(10)).join("\n");
  const dir = mkdtempSync(join(tmpdir(), "pages-smoke-"));
  try {
    const sha = "a".repeat(40);
    const files = {
      ".nojekyll": "",
      "index.html": "<html>safety-kit-jp</html>",
      "deployment-revision.txt": sha + "\n",
      "app/index.html": "<html data-profile=\"shelters-only\"><meta content=\"connect-src 'self' https://cyberjapandata.gsi.go.jp; img-src 'self' data: blob:\">出典・取得日</html>",
      "app/app.js": "console.log(1);",
      "app/logic.js": "export {};",
      "app/service-worker.js": "// sw",
      "app/manifest.webmanifest": "{}",
      "app/data/manifest.json": '{"retrievedAt":"2026-12-16"}',
      "app/data/01.json": '{"prefecture":"01"}',
      "app/data/v2/manifest.json": '{"rowFormatVersion":2}',
      "app/data/v2/01.json": '{"prefecture":"01","v":2}',
    };
    for (const base of ["_site", "fake-site"]) {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(join(dir, base, rel, ".."), { recursive: true });
        writeFileSync(join(dir, base, rel), body);
      }
    }
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // Fake curl: serves $FAKE_SITE bytes for the requested path.
    // FAKE_MODE corrupts one response the way a bad publish would:
    // html-fallback (200 + HTML for a JS file), stale (previous
    // generation manifest), missing (404 for a prefecture JSON).
    writeFileSync(join(bin, "curl"), [
      "#!/bin/sh",
      'out=""; url=""',
      'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2;; http*) url="$1"; shift;; *) shift;; esac; done',
      'p="${url#https://example.test/}"; rel="${p%%\\?*}"',
      'if [ "$FAKE_MODE" = stale-route ] && [ "$p" = "app/" ]; then printf "stale" > "$out"; printf 200; exit 0; fi',
      'if [ "$FAKE_MODE" = stale-asset ] && [ "$p" = "app/service-worker.js" ]; then printf "old" > "$out"; printf 200; exit 0; fi',
      'if [ "$FAKE_MODE" = redirect ] && [ "$rel" = "app/app.js" ]; then cp "$FAKE_SITE/$rel" "$out"; printf 302; exit 0; fi',
      'if [ "$FAKE_MODE" = stale-v2 ] && [ "$rel" = "app/data/v2/01.json" ]; then printf "old" > "$out"; printf 200; exit 0; fi',
      'case "$rel" in "") rel=index.html;; app/) rel=app/index.html;; esac;',
      'if [ "$FAKE_MODE" = missing ] && [ "$rel" = "app/data/01.json" ]; then exit 22; fi',
      'if [ "$FAKE_MODE" = html-fallback ] && [ "$rel" = "app/app.js" ]; then printf "<html>fallback</html>" > "$out"; printf 200; exit 0; fi',
      'if [ "$FAKE_MODE" = stale ] && [ "$rel" = "app/data/manifest.json" ]; then printf "{\\"retrievedAt\\":\\"2026-01-01\\"}" > "$out"; printf 200; exit 0; fi',
      'cp "$FAKE_SITE/$rel" "$out" && printf 200',
      "",
    ].join("\n"), { mode: 0o700 });
    writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    writeFileSync(join(bin, "find"), '#!/bin/sh\n[ "$FAKE_MODE" = find-failed ] && exit 1\n[ "$FAKE_MODE" = empty-file-list ] && exit 0\nexec /usr/bin/find "$@"\n', { mode: 0o700 });
    writeFileSync(join(bin, "sha256sum"), '#!/bin/sh\n[ "$FAKE_MODE" = hash-failed ] && exit 1\nexec shasum -a 256 "$@"\n', { mode: 0o700 });
    writeFileSync(join(dir, "pages-inputs.json"), JSON.stringify({ build: sha, record: "absent" }));
    const summary = join(dir, "summary.md");
    const run = (mode) => spawnSync("bash", ["-c", script], {
      cwd: dir, encoding: "utf8",
      env: {
        ...process.env, PATH: bin + ":" + process.env.PATH,
        PAGE_URL: "https://example.test/", PAGES_BUILD_SHA: sha,
        RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary,
        FAKE_SITE: join(dir, "fake-site"), FAKE_MODE: mode,
      },
    });
    assert.equal(run("ok").status, 0);
    assert.match(readFileSync(summary, "utf8"), /Verified Pages event\/build SHA: [a-f0-9]{40}\nRecord ref: absent\nPublished manifest SHA256: [a-f0-9]{64}/);
    assert.equal(run("html-fallback").status, 1);
    assert.equal(run("stale").status, 1);
    assert.equal(run("missing").status, 1);
    for (const mode of ["stale-route", "stale-asset", "stale-v2", "redirect", "find-failed", "empty-file-list", "hash-failed"]) {
      assert.equal(run(mode).status, 1, mode);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pages workflow documents the owner-only source switch and rollback", () => {
  assert.match(pages, /Settings > Pages/);
  assert.match(pages, /"GitHub Actions"/);
  assert.match(pages, /main \/docs/);
  assert.match(pages, /rollback/);
});

test("Pages assembly exits before upload when the app shell fails its isolation checks", () => {
  const step = pages.match(/- name: Assemble and verify the Pages site\n +shell: bash\n +run: \|\n((?: {10}.*\n)+)/);
  assert.ok(step, "assemble step exists");
  const script = step[1].split("\n").map((line) => line.slice(10)).join("\n");
  const dir = mkdtempSync(join(tmpdir(), "pages-assembly-"));
  try {
    mkdirSync(join(dir, "docs"));
    for (const name of [".nojekyll", "index.html", "sources.html", "style.css", "icon.svg"]) {
      writeFileSync(join(dir, "docs", name), "");
    }
    const app = join(dir, "packages", "pwa", "dist-shelters-only");
    mkdirSync(join(app, "data"), { recursive: true });
    mkdirSync(join(app, "vendor", "leaflet-1.9.4"), { recursive: true });
    for (const name of ["service-worker.js", "manifest.webmanifest", "data/manifest.json",
      "basemap.js", "basemap-ui.js", "basemap.css",
      "vendor/leaflet-1.9.4/leaflet.js", "vendor/leaflet-1.9.4/leaflet.css"]) {
      writeFileSync(join(app, name), "{}");
    }
    for (let i = 1; i <= 47; i++) {
      writeFileSync(join(app, "data", String(i).padStart(2, "0") + ".json"), "{}");
    }
    const run = (extra) => {
      writeFileSync(join(app, "index.html"),
        `<html data-profile="shelters-only"><meta content="connect-src 'self' https://cyberjapandata.gsi.go.jp; img-src 'self' data: blob:">${extra}</html>`);
      return spawnSync("bash", ["-c", script], { cwd: dir, encoding: "utf8" });
    };
    assert.equal(run('<script src="./app.js"></script>').status, 0);
    assert.equal(run('<script src="/app.js"></script>').status, 1);
    assert.equal(run("<script src='/app.js'></script>").status, 1);
    assert.equal(run('<a href="https://disaportaldata.gsi.go.jp/">excluded</a>').status, 1);
    // Excluded endpoints anywhere in the published app (JS assets,
    // not only the shell) fail the assembly.
    writeFileSync(join(app, "app.js"),
      'const u = "https://geocode.csis.u-tokyo.ac.jp/cgi-bin/simple_geocode.cgi";');
    assert.equal(run('<script src="./app.js"></script>').status, 1);
    writeFileSync(join(app, "app.js"), "// shelters only");
    assert.equal(run('<script src="./app.js"></script>').status, 0);
    // Docs files the copy step would silently drop fail closed:
    // nested files and new top-level asset types alike.
    mkdirSync(join(dir, "docs", "img"));
    writeFileSync(join(dir, "docs", "img", "map.png"), "");
    assert.equal(run('<script src="./app.js"></script>').status, 1);
    rmSync(join(dir, "docs", "img"), { recursive: true, force: true });
    writeFileSync(join(dir, "docs", "photo.png"), "");
    assert.equal(run('<script src="./app.js"></script>').status, 1);
    rmSync(join(dir, "docs", "photo.png"), { force: true });
    // docs/test stays unpublished and does not trip the guard.
    mkdirSync(join(dir, "docs", "test"));
    writeFileSync(join(dir, "docs", "test", "docs.test.mjs"), "");
    assert.equal(run('<script src="./app.js"></script>').status, 0);
    // A v2 generation ships a second complete set under data/v2/;
    // a partial v2 set (or any other extra JSON) fails closed.
    mkdirSync(join(app, "data", "v2"), { recursive: true });
    writeFileSync(join(app, "data", "v2", "manifest.json"), "{}");
    for (let i = 1; i <= 47; i++) {
      writeFileSync(join(app, "data", "v2", String(i).padStart(2, "0") + ".json"), "{}");
    }
    assert.equal(run('<script src="./app.js"></script>').status, 0);
    rmSync(join(app, "data", "v2", "47.json"));
    assert.equal(run('<script src="./app.js"></script>').status, 1);
    writeFileSync(join(app, "data", "v2", "47.json"), "{}");
    writeFileSync(join(app, "data", "extra.json"), "{}");
    assert.equal(run('<script src="./app.js"></script>').status, 1);
    rmSync(join(app, "data", "extra.json"));
    assert.equal(run('<script src="./app.js"></script>').status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real verifier step preserves a failed comparison through tee and never reaches the success summary", (t) => {
  const step = dataUpdate.split("      - name: Verify generated data against source CSVs\n")[1]
    ?.split("\n      - name: ")[0];
  assert.ok(step, "verification step must exist");
  const shell = /^        shell: (.+)$/m.exec(step)?.[1];
  assert.equal(shell, "bash");
  assert.doesNotMatch(step, /continue-on-error:/);
  const scriptBody = step.split("        run: |\n")[1];
  const reportBody = dataUpdate.split("      - name: Summarize independent verification\n")[1]
    ?.split("\n      - name: ")[0]?.split("        run: |\n")[1];
  assert.ok(scriptBody);
  assert.ok(reportBody);
  assert.doesNotMatch(scriptBody, /GITHUB_STEP_SUMMARY/);
  const dir = mkdtempSync(join(tmpdir(), "safety-data-verifier-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "verify-data.log");
  const summary = join(dir, "summary");
  writeFileSync(join(dir, "npm"),
    '#!/bin/sh\n[ "$1 $2" = "run verify-data" ] || exit 99\n' +
    'printf "verify-data: fixture output\\nデータ取得日 (manifest retrievedAt): 2026-12-14T22:07:29.244Z\\n照合時刻: 2026-12-21T03:00:00.000Z\\n"\nexit "$VERIFIER_STATUS"\n',
    { mode: 0o700 },
  );
  const script = (scriptBody + "\n" + reportBody).replace(/^ {10}/gm, "")
    .replaceAll("/tmp/verify-data.log", '"$VERIFY_LOG"')
    .replaceAll("/tmp/verify-data-report.json", '"$VERIFY_JSON"')
    .replaceAll("/tmp/gsi-source-csv/", '"$FIXTURE_CSV_DIR/"') +
    '\nprintf "downstream reached\\n"\n';
  for (const status of [17, 0]) {
    writeFileSync(summary, "");
    const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
      cwd: dir, encoding: "utf8",
      env: {
        ...process.env, PATH: dir + ":" + process.env.PATH,
        GITHUB_STEP_SUMMARY: summary, VERIFY_LOG: log,
        VERIFY_JSON: join(dir, "verification.json"), FIXTURE_CSV_DIR: dir,
        VERIFIER_STATUS: String(status),
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.match(readFileSync(log, "utf8"), /verify-data: fixture output/);
    if (status === 0) {
      assert.match(readFileSync(summary, "utf8"), /データ取得日 \(manifest retrievedAt\): 2026-12-14/);
      assert.match(readFileSync(summary, "utf8"), /照合時刻: 2026-12-21/);
      assert.match(result.stdout, /downstream reached/);
      assert.match(readFileSync(summary, "utf8"), /Independent verification/);
    } else {
      assert.doesNotMatch(result.stdout, /downstream reached/);
      assert.equal(readFileSync(summary, "utf8"), "");
    }
  }
});

test("existing data PR comparison rejects invalid or mixed generations", (t) => {
  for (const opts of [{ invalidTail: true }, { prefectureDate: "2026-12-09T00:00:00Z" }]) {
    const { result } = runExistingPrCheck(t, {
      prs: (oid) => [genuinePr(oid)], generated: prData, prBranchData: { ...prData, ...opts },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout + result.stderr, /Cannot verify/);
  }
});

test("existing data PR comparison recognizes changed rows with an equal manifest", (t) => {
  const { result } = runExistingPrCheck(t, {
    prs: (oid) => [genuinePr(oid)], generated: { ...prData, rows: [["different"]] }, prBranchData: prData,
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /stale/);
});

test("empty response, 100 rows and moved PR heads never create a new data PR", (t) => {
  for (const prs of [() => undefined, (oid) => Array(100).fill(genuinePr(oid)), () => [genuinePr("a".repeat(40))]]) {
    const { result } = runExistingPrCheck(t, { prs, generated: prData, prBranchData: prData });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.stdout, /proceed to create PR/);
  }
});

// Q-09 slice 2: every external action / reusable-workflow reference in
// any YAML under .github (workflows and composite actions, present and
// future) must be pinned to a full commit SHA. This is a text scan, not
// a YAML parser, so it fails closed: any `uses:` form it cannot extract
// a plain value from (alias, block scalar, empty, unterminated quote)
// is an error rather than a silent skip. A `uses:`-looking string
// inside a run script or comment-free text is therefore also checked;
// write such text so it does not look like a key.
function extractUsesValues(text, label) {
  const values = [];
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    const key = /(?:^|[\s{,\[-])["']?uses["']?\s*:\s*/g;
    for (const match of line.matchAll(key)) {
      const rest = line.slice(match.index + match[0].length);
      let value;
      if (rest.startsWith('"') || rest.startsWith("'")) {
        const end = rest.indexOf(rest[0], 1);
        assert.ok(end > 1, `${label}: unterminated quoted uses value: ${line}`);
        value = rest.slice(1, end);
      } else {
        value = rest.match(/^[^\s,}\]]+/)?.[0];
        assert.ok(value, `${label}: uses with no extractable value: ${line}`);
      }
      values.push(value);
    }
  }
  return values;
}

function assertPinnedUses(value, label) {
  if (value.startsWith("./")) {
    // Local action/workflow in this repository: no ref to pin, but the
    // path must stay inside the repo (no parent traversal, no @ref).
    assert.match(value, /^\.\/[\w./-]+$/, `${label}: bad local uses ${value}`);
    assert.ok(
      !value.split("/").includes(".."),
      `${label}: local uses escapes the repo: ${value}`,
    );
    return;
  }
  if (value.startsWith("docker://")) {
    assert.match(
      value,
      /^docker:\/\/[\w./:-]+@sha256:[0-9a-f]{64}$/,
      `${label}: docker uses must be digest-pinned: ${value}`,
    );
    return;
  }
  assert.match(
    value,
    /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/,
    `${label}: uses must be pinned to a full 40-hex commit SHA: ${value}`,
  );
}

function yamlFilesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? yamlFilesUnder(join(dir, entry.name))
      : /\.ya?ml$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  );
}

test("every uses: under .github is pinned to a full commit SHA", () => {
  const files = yamlFilesUnder(join(root, ".github"));
  const names = files.map((file) => file.split("/").at(-1));
  for (const known of ["ci.yml", "data-update.yml", "pages.yml"]) {
    assert.ok(names.includes(known), `workflow ${known} is scanned`);
  }
  let total = 0;
  for (const file of files) {
    const label = file.slice(root.length + 1);
    for (const value of extractUsesValues(readFileSync(file, "utf8"), label)) {
      assertPinnedUses(value, label);
      total += 1;
    }
  }
  // Guard against the scan silently finding nothing (e.g. a moved
  // directory): the current workflows reference 8 actions.
  assert.ok(total >= 8, `expected at least 8 uses references, found ${total}`);
});

test("uses pinning accepts the official spellings and rejects movable refs", () => {
  const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
  const accepted = [
    `        uses: actions/checkout@${sha} # v7.0.1`,
    `      - uses: "actions/checkout@${sha}"`,
    `        'uses': 'actions/checkout@${sha}'`,
    `    uses : actions/checkout@${sha}`,
    `      - { name: Checkout, uses: actions/checkout@${sha} }`,
    `    uses: owner/repo/.github/workflows/reuse.yml@${sha}`,
    `        uses: ./local-action`,
    `        uses: docker://alpine@sha256:${"a".repeat(64)}`,
    `        # uses: actions/checkout@v7 (comment only)`,
  ];
  for (const line of accepted) {
    for (const value of extractUsesValues(line, "fixture")) {
      assertPinnedUses(value, "fixture");
    }
  }
  const rejected = [
    `        uses: actions/checkout@v7`,
    `        uses: actions/checkout@main`,
    `        uses: actions/checkout@${sha.slice(0, 12)}`,
    `        uses: actions/checkout`,
    `        uses: "actions/checkout@v7"`,
    `      - { uses: actions/checkout@v7 }`,
    `        uses: docker://alpine:3.20`,
    `        uses: ../outside-action`,
    `        uses: *shared-action`,
    `        uses:`,
    `        uses: >-`,
  ];
  for (const line of rejected) {
    assert.throws(
      () => {
        for (const value of extractUsesValues(line, "fixture")) {
          assertPinnedUses(value, "fixture");
        }
      },
      undefined,
      line,
    );
  }
});

// Q-09 slice 6: the per-workflow tests above pin the three known
// files by name, so a newly added workflow would escape them.
// Inventory the directory instead: adding a workflow must fail
// here until its token permissions get a deliberate review, and
// every workflow keeps exactly one top-level permissions block
// (no job-level override, no *-all), no trigger that runs
// untrusted code with a write token, checkout without persisted
// credentials, and no secret references outside the two pinned
// github.token uses in data-update (final PR and record-persist steps).
test("every workflow is inventoried with pinned token scope (Q-09 slice 6)", () => {
  const dir = join(root, ".github/workflows");
  const files = readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
  assert.deepEqual(
    files,
    ["ci.yml", "data-update.yml", "pages.yml"],
    "new workflow: review its permissions/triggers, then extend this inventory",
  );
  for (const file of files) {
    const text = readFileSync(join(dir, file), "utf8");
    assert.equal(
      text.match(/^permissions:/gm)?.length,
      1,
      `${file}: exactly one top-level permissions block`,
    );
    assert.doesNotMatch(text, /^[ \t]+permissions:/m, `${file}: no job-level permissions`);
    assert.doesNotMatch(text, /permissions:\s*(?:write-all|read-all)/, file);
    // Sole exception (Q-04 slice 11): pages.yml may republish after
    // the trusted, main-only Data update workflow completes. The
    // exact block is stripped before the check, so any other
    // workflow_run (or a widened one) still fails; checkout stays
    // on the default branch, never the triggering run's head SHA.
    const triggerText = file === "pages.yml"
      ? text.replace(
          /^ {2}workflow_run:\n {4}workflows: \["Data update"\]\n {4}types: \[completed\]\n {4}branches: \[main\]\n/m,
          "",
        )
      : text;
    if (file === "pages.yml") {
      assert.notEqual(triggerText, text, "pages: pinned workflow_run block");
      assert.doesNotMatch(text, /workflow_run\.head_(?:sha|branch)/);
    }
    assert.doesNotMatch(
      triggerText,
      /^[ \t]*(?:pull_request_target|pull_request_review|workflow_run):/m,
      `${file}: no write-token trigger for untrusted code`,
    );
    const checkouts = text.match(/uses:\s*actions\/checkout@/g)?.length ?? 0;
    assert.ok(checkouts > 0, `${file}: checkout step exists`);
    assert.equal(
      text.match(/^[ \t]+persist-credentials:\s*false/gm)?.length,
      checkouts,
      `${file}: every checkout drops persisted credentials`,
    );
    assert.doesNotMatch(text, /persist-credentials:\s*true/, file);
    if (file === "data-update.yml") {
      assert.equal(text.match(/github\.token/g)?.length, 2, file);
      assert.doesNotMatch(text, /secrets\./, file);
    } else {
      assert.doesNotMatch(text, /github\.token|secrets\./, file);
    }
  }
});
