import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  COMPLETION_EVIDENCE,
  EXPECTED_LOCAL_FIXTURE_SCENARIOS,
  judgeLocalFixtureRun,
  judgeRun,
  runGate,
  validateLocalFixtureCommand,
} from "../qa/browser-runner-gate.mjs";

const evidence = COMPLETION_EVIDENCE.join("\n");

test("gate passes only on exit 0 with completion evidence", () => {
  assert.equal(judgeRun({ code: 0, signal: null, timedOut: false, output: evidence }).ok, true);
  assert.equal(judgeRun({ code: 0, signal: null, timedOut: false, output: "hello" }).ok, false);
  assert.equal(judgeRun({ code: 1, signal: null, timedOut: false, output: evidence }).ok, false);
  assert.equal(judgeRun({ code: null, signal: "SIGTERM", timedOut: false, output: evidence }).ok, false);
  assert.equal(judgeRun({ code: 0, signal: null, timedOut: true, output: evidence }).ok, false);
});

test("gate child controls: evidence, no-evidence, abnormal exit, timeout", async () => {
  const ok = await runGate(process.execPath, ["-e", `console.log(${JSON.stringify(evidence)})`]);
  assert.equal(judgeRun(ok).ok, true);

  const noEvidence = await runGate(process.execPath, ["-e", "console.log('done')"]);
  assert.equal(noEvidence.code, 0);
  assert.equal(judgeRun(noEvidence).ok, false);

  const abnormal = await runGate(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(judgeRun(abnormal).ok, false);

  const slow = await runGate(
    process.execPath,
    ["-e", "setTimeout(() => {}, 60_000)"],
    { timeoutMs: 300 },
  );
  assert.equal(slow.timedOut, true);
  assert.equal(judgeRun(slow).ok, false);
});

// Issue #455: local-fixture evidence gate. The valid fixture below
// mirrors the runner's headline evidence shape only; per-scenario
// flags stay the runner's own asserts.
function validLocalFixtureEvidence() {
  const stored = new Set([
    "trusted-normal", "quota-retry", "meta-mutation-restore",
    "final-restore",
  ]);
  return {
    localFixture: true,
    startedAt: "2027-01-02T00:00:00.000Z",
    finishedAt: "2027-01-02T00:00:16.000Z",
    providerCommunication: 0,
    seed: {
      seeded: true,
      storageOnlyExistsBefore: false,
      strictExistsBefore: false,
      storageOnlyExistsAfterSeed: false,
      strictBaselineConsistent: true,
    },
    scenarios: EXPECTED_LOCAL_FIXTURE_SCENARIOS.map((name) => ({
      name,
      stored: stored.has(name),
      arrivals: name.endsWith("-fence") ? 0 : 8,
      scope: stored.has(name) ? "storage-only-v1" : null,
      storageOnlyAcquired: stored.has(name) ? true : null,
      storageOnlySpriteVerified: stored.has(name) ? true : null,
      storageOnlySaved: stored.has(name) ? true : null,
      storageOnlyReadbackVerified: stored.has(name) ? true : null,
      storageOnlyInventoryVerified: stored.has(name) ? true : null,
      spriteVerified: stored.has(name) ? false : null,
      bundleVerified: stored.has(name) ? false : null,
      inventoryVerified: stored.has(name) ? false : null,
      readbackVerified: stored.has(name) ? false : null,
      glyphsVerified: stored.has(name) ? false : null,
      iconReferenceCoverageVerified: false,
      renderingVerified: false,
      strictSnapshotUnchanged: true,
      ...(name.endsWith("-fence") ? { snapshotUnchanged: true } : {}),
      ...(name === "quota-abort" ? { previousPreserved: true } : {}),
    })),
    caller: {
      attempts: Array.from({ length: 4 }, () => ({ stored: false })),
      witnessModuleAvailable: false,
      storageAttempt: { stored: false },
      arrivals: 0,
      blockedProbes: 1,
      snapshotUnchanged: true,
      strictSnapshotUnchanged: true,
    },
    isolationProbe: {
      attempted: true,
      distinctOrigin: true,
      method: "GET",
      resourceType: "Fetch",
      frameMatches: true,
      pageOutcome: "rejected",
      observedRequests: 1,
      blockedRequests: 1,
      failRequestAcknowledged: true,
      serverArrivals: 0,
      serverConnections: 0,
      serviceWorkerController: false,
      observationComplete: true,
    },
    reopen: {
      exists: true,
      metaCount: 1,
      metaKeys: ["current"],
      scope: "storage-only-v1",
      iconReferenceCoverageVerified: false,
      renderingVerified: false,
      resourceCount: 6,
      storedBytes: 7059,
      metaResourceCount: 6,
      metaTotalBytes: 7059,
      kinds: { sprite: 4, style: 1, tile: 1 },
      newDocument: true,
      reopenVerified: true,
      strictSnapshotUnchanged: true,
    },
    reopenMetaMutation: {
      newDocument: true,
      inventoryMatches: false,
      accepted: false,
      rowsUnchanged: true,
      metaChanged: true,
      strictSnapshotUnchanged: true,
    },
    strictEnd: { unchanged: true, after: { exists: true } },
    blockedExternalCount: 1,
  };
}

const judgeEvidence = (evidence, extra = {}) => judgeLocalFixtureRun({
  code: 0, signal: null, timedOut: false,
  output: JSON.stringify(evidence), ...extra,
});

test("local-fixture gate passes only on complete JSON evidence", () => {
  assert.equal(judgeEvidence(validLocalFixtureEvidence()).ok, true);
  // Exit state dominates even perfect-looking evidence.
  assert.equal(judgeEvidence(validLocalFixtureEvidence(), { code: 1 }).ok, false);
  assert.equal(judgeEvidence(validLocalFixtureEvidence(), { timedOut: true }).ok, false);
  assert.equal(
    judgeEvidence(validLocalFixtureEvidence(), { signal: "SIGTERM" }).ok,
    false,
  );
  // No evidence, broken JSON, and trailing junk all fail.
  for (const output of ["", "done", "{broken", "{} {}", "[]"]) {
    assert.equal(
      judgeLocalFixtureRun({ code: 0, signal: null, timedOut: false, output }).ok,
      false,
      output,
    );
  }
});

test("local-fixture gate rejects mutated headline evidence", () => {
  const mutations = [
    (e) => { e.localFixture = false; },
    (e) => { e.providerCommunication = 1; },
    (e) => { e.blockedExternalCount = 0; },
    (e) => { e.finishedAt = "2027-01-01T23:59:59.000Z"; },
    (e) => { e.startedAt = "not-a-date"; },
    (e) => { e.seed.seeded = false; },
    (e) => { e.caller.arrivals = 1; },
    (e) => { e.caller.blockedProbes = 0; },
    (e) => { e.scenarios = e.scenarios.slice(0, 18); },
    (e) => { e.scenarios[1].name = e.scenarios[0].name; },
    (e) => { e.scenarios[0].name = "extra-scenario"; },
    (e) => { e.scenarios[0].strictSnapshotUnchanged = false; },
    (e) => { e.scenarios[0].renderingVerified = true; },
    (e) => { e.scenarios[0].storageOnlySaved = false; },
    (e) => { e.scenarios[0].spriteVerified = true; },
    (e) => {
      e.scenarios.find((s) => s.name.endsWith("-fence")).arrivals = 1;
    },
    (e) => { e.reopen.reopenVerified = false; },
    (e) => { e.reopen.newDocument = false; },
    (e) => { e.reopen.metaResourceCount = 5; },
    (e) => { e.reopen.kinds.glyph = 1; },
    (e) => { e.reopenMetaMutation.accepted = true; },
    (e) => { e.strictEnd.unchanged = false; },
    // F2: stored/flag typing and positive storage.
    (e) => { delete e.scenarios[0].stored; },
    (e) => { e.scenarios[0].stored = "true"; },
    (e) => { e.scenarios[0].stored = null; },
    (e) => { e.scenarios.forEach((s) => { s.stored = false; }); },
    (e) => {
      e.scenarios.find((s) => s.name === "trusted-normal").stored = false;
    },
    (e) => {
      e.scenarios.find((s) => s.name === "final-restore").stored = false;
    },
    (e) => { delete e.scenarios[1].storageOnlySaved; },
    (e) => { e.scenarios[1].spriteVerified = "false"; },
    (e) => { e.scenarios[1].renderingVerified = 0; },
    (e) => { delete e.scenarios[1].scope; },
    (e) => { e.scenarios[1].scope = "strict"; },
    (e) => { delete e.scenarios[1].arrivals; },
    (e) => { e.scenarios[1].arrivals = -1; },
    (e) => { e.scenarios[1].arrivals = 1.5; },
    (e) => { e.scenarios[1].arrivals = 0; },
    (e) => {
      delete e.scenarios.find((s) => s.name.endsWith("-fence"))
        .snapshotUnchanged;
    },
    (e) => {
      e.scenarios.find((s) => s.name.endsWith("-fence"))
        .snapshotUnchanged = false;
    },
    (e) => {
      e.scenarios.find((s) => s.name === "quota-abort")
        .previousPreserved = false;
    },
    // F2: reopen kinds typing, allowed set, and total.
    (e) => { e.reopen.kinds = {}; },
    (e) => { e.reopen.kinds = { evil: 6 }; },
    (e) => { e.reopen.kinds = { glyph: 6 }; },
    (e) => { e.reopen.kinds = { sprite: "4", style: 1, tile: 1 }; },
    (e) => { e.reopen.kinds = { sprite: 2.5, style: 1, tile: 1 }; },
    (e) => { e.reopen.kinds = { sprite: 10, tile: -4 }; },
    (e) => { e.reopen.kinds = { sprite: 3, style: 1, tile: 1 }; },
    (e) => { e.reopen.kinds = { sprite: 5, style: 1, tile: 1 }; },
    (e) => { e.reopen.kinds = []; },
    // F3: isolation probe is mandatory; counters alone never pass.
    (e) => { delete e.isolationProbe; },
    (e) => { e.isolationProbe = null; },
    (e) => { e.isolationProbe.serverArrivals = 1; },
    (e) => { e.isolationProbe.serverConnections = 1; },
    (e) => { e.isolationProbe.observedRequests = 0; },
    (e) => { e.isolationProbe.observedRequests = 2; },
    (e) => { e.isolationProbe.blockedRequests = 0; },
    (e) => { e.isolationProbe.failRequestAcknowledged = false; },
    (e) => { e.isolationProbe.pageOutcome = "resolved"; },
    (e) => { e.isolationProbe.distinctOrigin = false; },
    (e) => { e.isolationProbe.frameMatches = false; },
    (e) => { e.isolationProbe.resourceType = "Image"; },
    (e) => { e.isolationProbe.observationComplete = false; },
    (e) => { e.extraEvidence = {}; },
  ];
  for (const mutate of mutations) {
    const evidence = validLocalFixtureEvidence();
    mutate(evidence);
    assert.equal(judgeEvidence(evidence).ok, false, String(mutate));
  }
});

test("local-fixture gate child controls via shims", async () => {
  const valid = JSON.stringify(validLocalFixtureEvidence());
  const ok = await runGate(process.execPath, [
    "-e", `console.log(${JSON.stringify(valid)})`,
  ]);
  assert.equal(judgeLocalFixtureRun(ok).ok, true);

  const noEvidence = await runGate(process.execPath, [
    "-e", "console.log('done')",
  ]);
  assert.equal(noEvidence.code, 0);
  assert.equal(judgeLocalFixtureRun(noEvidence).ok, false);

  const abnormal = await runGate(process.execPath, [
    "-e", `console.log(${JSON.stringify(valid)}); process.exit(1)`,
  ]);
  assert.equal(judgeLocalFixtureRun(abnormal).ok, false);

  const slow = await runGate(
    process.execPath,
    ["-e", "setTimeout(() => {}, 60_000)"],
    { timeoutMs: 300 },
  );
  assert.equal(slow.timedOut, true);
  assert.equal(judgeLocalFixtureRun(slow).ok, false);
});

test("local-fixture command validation binds canonical Node and runner", (t) => {
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const runner = "packages/pwa/qa/offline-map-real-acceptance.mjs";
  const canonicalRunner = join(repoRoot, runner);
  const deps = {
    cwd: repoRoot,
    pathEnv: dirname(process.execPath),
  };
  // Canonical forms pass and return the argv to spawn: this gate's
  // Node and the runner beside the gate, never the caller's strings.
  for (const [command, args] of [
    ["node", [runner, "--local-fixture", "--chrome", "/usr/bin/google-chrome"]],
    [process.execPath,
      [canonicalRunner, "--local-fixture", "--chrome", "/usr/bin/chrome"]],
  ]) {
    const check = validateLocalFixtureCommand(command, args, deps);
    assert.equal(check.ok, true, `${command} ${args.join(" ")}: ${check.reason}`);
    assert.equal(check.command, process.execPath);
    assert.deepEqual(check.args,
      [canonicalRunner, "--local-fixture", "--chrome", args[3]]);
  }
  const refused = [
    ["node", [runner, "--real-acceptance", "--chrome", "/usr/bin/chrome"]],
    ["node", [runner, "--local-fixture", "--real-acceptance", "--chrome", "/x"]],
    ["node", [runner, "--local-fixture", "--chrome"]],
    ["node", [runner, "--local-fixture"]],
    ["node", [runner, "--local-fixture", "--chrome", "--proxy-server"]],
    ["node", [runner, "--local-fixture", "--unknown", "/x"]],
    ["node", ["-e", "console.log('done')"]],
    ["sh", [runner, "--local-fixture", "--chrome", "/x"]],
    ["node", ["packages/pwa/qa/other.mjs", "--local-fixture", "--chrome", "/x"]],
    ["node", ["/nonexistent/offline-map-real-acceptance.mjs",
      "--local-fixture", "--chrome", "/x"]],
  ];
  for (const [command, args] of refused) {
    assert.equal(
      validateLocalFixtureCommand(command, args, deps).ok, false,
      `${command} ${args.join(" ")}`,
    );
  }
  // Same-named shims and same-named runner paths are refused by
  // identity, in every spelling: absolute, ./-relative, PATH-first,
  // PATH empty-entry (cwd), and symlink to the real file.
  const dir = mkdtempSync(join(tmpdir(), "skj-gate-shim-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const shimNode = join(dir, "node");
  writeFileSync(shimNode, "#!/bin/sh\necho shim\n", { mode: 0o755 });
  const evilRunnerDir = join(dir, "packages/pwa/qa");
  mkdirSync(evilRunnerDir, { recursive: true });
  const evilRunner = join(evilRunnerDir, "offline-map-real-acceptance.mjs");
  writeFileSync(evilRunner, "console.log('evil');\n");
  const nodeLink = join(dir, "node-link");
  symlinkSync(process.execPath, nodeLink);
  const runnerLink = join(dir, "runner-link.mjs");
  symlinkSync(canonicalRunner, runnerLink);
  const goodArgs = [runner, "--local-fixture", "--chrome", "/x"];
  const shimCases = [
    [shimNode, goodArgs, deps],
    ["./node", goodArgs, { ...deps, cwd: dir }],
    ["node", goodArgs, { ...deps, pathEnv: `${dir}:${dirname(process.execPath)}` }],
    ["node", goodArgs, { ...deps, pathEnv: `:${dirname(process.execPath)}`, cwd: dir }],
    [nodeLink, goodArgs, deps],
    ["node", [evilRunner, "--local-fixture", "--chrome", "/x"], deps],
    ["node", [runnerLink, "--local-fixture", "--chrome", "/x"], deps],
  ];
  for (const [command, args, caseDeps] of shimCases) {
    assert.equal(
      validateLocalFixtureCommand(command, args, caseDeps).ok, false,
      `${command} ${args.join(" ")}`,
    );
  }
});

test("local-fixture gate strips NODE_OPTIONS from the child", (t) => {
  const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "skj-gate-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, "marker.txt");
  const preload = join(dir, "preload.cjs");
  writeFileSync(preload,
    `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x\\n");\n`);
  const gate = join(repoRoot, "packages/pwa/qa/browser-runner-gate.mjs");
  const result = spawnSync(process.execPath, [
    gate, "--local-fixture-evidence", "--",
    "node", "packages/pwa/qa/offline-map-real-acceptance.mjs",
    "--local-fixture", "--chrome", "/nonexistent/google-chrome",
  ], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      NODE_OPTIONS: `--require ${preload}`,
    },
  });
  // The gate itself loads the preload once (one marker line); the
  // canonical child must not load it again.
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(marker, "utf8"), "x\n");
});

test("local-fixture gate rejects duplicate JSON keys incl. escapes", () => {
  const valid = JSON.stringify(validLocalFixtureEvidence());
  const judgeRaw = (output) => judgeLocalFixtureRun({
    code: 0, signal: null, timedOut: false, output,
  });
  assert.equal(judgeRaw(valid).ok, true);
  const duplicates = [
    // Top level, plain and escape-equivalent, both orders.
    valid.replace('"localFixture":true',
      '"localFixture":true,"localFixture":true'),
    valid.replace('"localFixture":true',
      '"localFixture":false,"local\\u0046ixture":true'),
    valid.replace('"localFixture":true',
      '"local\\u0046ixture":true,"localFixture":false'),
    // Nested: scenario row, caller, reopen kinds.
    valid.replace('"stored":true', '"stored":true,"stored":true'),
    valid.replace('"stored":true', '"stored":false,"stor\\u0065d":true'),
    valid.replace('"blockedProbes":1', '"blockedProbes":1,"blockedProbes":1'),
    valid.replace('"sprite":4', '"sprite":4,"sprite":4'),
    valid.replace('"sprite":4', '"sprite":0,"spr\\u0069te":4'),
  ];
  for (const output of duplicates) {
    assert.equal(judgeRaw(output).ok, false, output.slice(0, 120));
  }
  // Key-shaped text inside a string value is not a duplicate key.
  const withText = validLocalFixtureEvidence();
  withText.seed.reason = '"localFixture":false,"stored":false';
  assert.equal(judgeEvidence(withText).ok, true);
});

test("gate waits for stdout/stderr close, not just child exit", async () => {
  // The child exits immediately; a grandchild holding the inherited
  // stdout pipe writes the evidence afterwards. The gate must
  // collect it at close instead of judging at exit.
  const script = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e",
      "setTimeout(() => console.log(" +
        JSON.stringify(${JSON.stringify(evidence)}) + "), 300)"],
      { stdio: "inherit" });
  `;
  const result = await runGate(process.execPath, ["-e", script],
    { exitCloseGraceMs: 5_000 });
  assert.equal(result.code, 0);
  assert.equal(result.leftoverDescendants, false);
  assert.equal(judgeRun(result).ok, true, result.output);
});

test("gate fails and reclaims descendants that outlive the child", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skj-gate-leak-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "grandchild.pid");
  const script = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const grandchild = spawn(process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      { stdio: "ignore" });
    grandchild.unref();
    writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
    console.log(${JSON.stringify(evidence)});
  `;
  const result = await runGate(process.execPath, ["-e", script],
    { termGraceMs: 2_000, killGraceMs: 2_000 });
  assert.equal(result.code, 0);
  assert.equal(result.leftoverDescendants, true);
  assert.equal(judgeRun(result).ok, false);
  const grandchildPid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(grandchildPid, 0), /ESRCH/);
});

test("gate timeout reclaims a TERM-ignoring owned group", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skj-gate-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const heartbeat = join(dir, "heartbeat.txt");
  const script = `
    const { spawn } = require("node:child_process");
    process.on("SIGTERM", () => {});
    spawn(process.execPath, ["-e", \`
      const { appendFileSync } = require("node:fs");
      process.on("SIGTERM", () => {});
      setInterval(() =>
        appendFileSync(${JSON.stringify(heartbeat)}, "x"), 20);
    \`], { stdio: "ignore" });
    setTimeout(() => {}, 60000);
  `;
  const result = await runGate(process.execPath, ["-e", script], {
    timeoutMs: 500, termGraceMs: 300, killGraceMs: 3_000,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.cleanupFailed, false);
  assert.equal(judgeRun(result).ok, false);
  const sizeAfter = existsSync(heartbeat)
    ? readFileSync(heartbeat).length : 0;
  await new Promise((done) => setTimeout(done, 200));
  const sizeLater = existsSync(heartbeat)
    ? readFileSync(heartbeat).length : 0;
  assert.equal(sizeLater, sizeAfter, "grandchild kept writing after reclaim");
});

test("gate spawn failure resolves instead of hanging", async () => {
  const result = await runGate("/nonexistent/skj-no-such-command", [],
    { exitCloseGraceMs: 500 });
  assert.ok(result.spawnError);
  assert.equal(judgeRun(result).ok, false);
});
