import assert from "node:assert/strict";
import test from "node:test";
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

test("local-fixture command validation refuses real/unknown argv", () => {
  const runner = "packages/pwa/qa/offline-map-real-acceptance.mjs";
  assert.equal(validateLocalFixtureCommand("node", [
    runner, "--local-fixture", "--chrome", "/usr/bin/google-chrome",
  ]).ok, true);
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
  ];
  for (const [command, args] of refused) {
    assert.equal(
      validateLocalFixtureCommand(command, args).ok, false,
      `${command} ${args.join(" ")}`,
    );
  }
});
