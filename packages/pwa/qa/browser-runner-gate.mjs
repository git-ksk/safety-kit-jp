#!/usr/bin/env node
/**
 * Thin execution / exit-judgement gate for the offline-map browser
 * runner in CI (Issue #443, review findings F1/F2 on PR #445).
 *
 * Normal runs and every negative control go through this same entry
 * point. A run passes only when the child exits 0 AND its output
 * contains the runner's final completion evidence, including the
 * external-block control line proving external hits were 0. Exit 0
 * without that evidence, a non-zero exit, a spawn failure, and a
 * timeout all fail the gate, so a failure or a run that never
 * happened can never be reported as a pass.
 *
 * Child output is captured in memory and echoed through; no tee log
 * or other temporary file is created, so there is nothing to clean
 * up on any exit path.
 *
 * With --local-fixture-evidence (Issue #455) the same gate instead
 * runs the real-acceptance runner's --local-fixture mode and judges
 * its final JSON evidence. The child argv is fixed and validated
 * before spawn: exactly the local-fixture runner with an explicit
 * Chrome path. --real-acceptance, both modes, unknown arguments,
 * and any other command are refused before anything runs, so CI can
 * never start a real provider acquisition through this gate. The
 * judgement checks the external evidence contract only (mode, the
 * 19 scenario names, and the headline invariants); the per-scenario
 * expectation table stays in the runner, whose asserts must all
 * pass before the JSON is printed at all.
 *
 * Usage:
 *   node packages/pwa/qa/browser-runner-gate.mjs [--timeout-ms <ms>] -- <command> [args...]
 *   node packages/pwa/qa/browser-runner-gate.mjs --local-fixture-evidence [--timeout-ms <ms>] -- node packages/pwa/qa/offline-map-real-acceptance.mjs --local-fixture --chrome <path>
 */
import { spawn } from "node:child_process";

export const COMPLETION_EVIDENCE = [
  "external control: non-loopback IP and host requests blocked, external hits 0",
  "offline-map browser runner fixture passed (no provider contacted).",
];

export function judgeRun({ code, signal, timedOut, output }) {
  if (timedOut) return { ok: false, reason: "timeout" };
  if (signal) return { ok: false, reason: `terminated by ${signal}` };
  if (code !== 0) return { ok: false, reason: `exit ${code}` };
  const missing = COMPLETION_EVIDENCE.filter((line) => !output.includes(line));
  if (missing.length > 0) {
    return { ok: false, reason: `exit 0 without completion evidence: ${missing.join(" / ")}` };
  }
  return { ok: true, reason: "exit 0 with completion evidence (external hits 0)" };
}

// The 19 local-fixture scenario names are the gate's external
// contract with the runner (Issue #455). The runner's internal
// expectedScenarios table remains the source of truth for each
// scenario's flags; this list only proves the full set ran.
export const EXPECTED_LOCAL_FIXTURE_SCENARIOS = [
  "trusted-normal",
  "raw-acao-missing",
  "raw-acao-mismatch",
  "referer-mismatch",
  "unconfirmed",
  "sprite-duplicate-2x",
  "sprite-invalid-1x",
  "unknown-icon",
  "missing-static",
  "quota-abort",
  "quota-retry",
  "meta-mutation",
  "meta-mutation-fence",
  "meta-mutation-restore",
  "commit-unknown",
  "commit-unknown-fence",
  "readback-unknown",
  "readback-unknown-fence",
  "final-restore",
];

const STORAGE_ONLY_FLAGS = [
  "storageOnlyAcquired",
  "storageOnlySpriteVerified",
  "storageOnlySaved",
  "storageOnlyReadbackVerified",
  "storageOnlyInventoryVerified",
];
const STRICT_FLAGS = [
  "spriteVerified",
  "bundleVerified",
  "inventoryVerified",
  "readbackVerified",
  "glyphsVerified",
  "iconReferenceCoverageVerified",
  "renderingVerified",
];

// Only the fixed local-fixture argv may run through the gate in
// local-fixture-evidence mode. Anything else -- above all
// --real-acceptance, both modes together, unknown flags, or a
// missing Chrome path -- is refused before spawn.
export function validateLocalFixtureCommand(command, args) {
  const fail = (reason) => ({ ok: false, reason });
  if (typeof command !== "string" || !/(^|\/)node(js)?$/.test(command)) {
    return fail(`command is not node: ${command}`);
  }
  if (!Array.isArray(args) || args.length !== 4) {
    return fail("argv must be exactly: <runner> --local-fixture --chrome <path>");
  }
  const [runner, mode, chromeFlag, chromePath] = args;
  if (typeof runner !== "string" ||
      !runner.endsWith("packages/pwa/qa/offline-map-real-acceptance.mjs")) {
    return fail(`runner is not the real-acceptance runner: ${runner}`);
  }
  if (mode !== "--local-fixture") {
    return fail(`mode is not --local-fixture: ${mode}`);
  }
  if (chromeFlag !== "--chrome" || typeof chromePath !== "string" ||
      chromePath.length === 0 || chromePath.startsWith("--")) {
    return fail("an explicit --chrome <path> is required");
  }
  return { ok: true, reason: "fixed local-fixture argv" };
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCanonicalIso(value) {
  if (typeof value !== "string") return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

// Judge one local-fixture run from its exit state and captured
// output. Passes only on exit 0 plus a single strict final JSON
// whose headline invariants all hold. providerCommunication is a
// fixed 0 in the runner, so it is never sufficient on its own: the
// blocked-probe evidence (caller.blockedProbes /
// blockedExternalCount) and every other invariant must also hold.
export function judgeLocalFixtureRun({ code, signal, timedOut, output }) {
  const fail = (reason) => ({ ok: false, reason });
  if (timedOut) return fail("timeout");
  if (signal) return fail(`terminated by ${signal}`);
  if (code !== 0) return fail(`exit ${code}`);
  if (typeof output !== "string" || output.trim().length === 0) {
    return fail("exit 0 without final JSON evidence");
  }
  let evidence;
  try {
    evidence = JSON.parse(output.trim());
  } catch {
    return fail("final output is not a single JSON object");
  }
  if (!isPlainObject(evidence)) return fail("final JSON is not an object");
  if ((output.match(/"localFixture"\s*:/g) ?? []).length !== 1) {
    return fail("final JSON has a duplicated localFixture key");
  }
  if (evidence.localFixture !== true) {
    return fail("final JSON is not local-fixture evidence");
  }
  if (!isCanonicalIso(evidence.startedAt) ||
      !isCanonicalIso(evidence.finishedAt) ||
      Date.parse(evidence.finishedAt) < Date.parse(evidence.startedAt)) {
    return fail("startedAt/finishedAt are not a valid ordered ISO pair");
  }
  if (evidence.providerCommunication !== 0) {
    return fail("providerCommunication is not 0");
  }
  if (!Number.isInteger(evidence.blockedExternalCount) ||
      evidence.blockedExternalCount < 1) {
    return fail("no external-block evidence (blockedExternalCount)");
  }
  const seed = evidence.seed;
  if (!isPlainObject(seed) || seed.seeded !== true ||
      seed.storageOnlyExistsBefore !== false ||
      seed.strictExistsBefore !== false ||
      seed.storageOnlyExistsAfterSeed !== false ||
      seed.strictBaselineConsistent !== true) {
    return fail("seed evidence does not hold");
  }
  const caller = evidence.caller;
  if (!isPlainObject(caller) || caller.arrivals !== 0 ||
      !Number.isInteger(caller.blockedProbes) || caller.blockedProbes < 1 ||
      caller.snapshotUnchanged !== true ||
      caller.strictSnapshotUnchanged !== true ||
      caller.witnessModuleAvailable !== false ||
      !Array.isArray(caller.attempts) || caller.attempts.length !== 4 ||
      caller.attempts.some((a) => !isPlainObject(a) || a.stored !== false) ||
      !isPlainObject(caller.storageAttempt) ||
      caller.storageAttempt.stored !== false) {
    return fail("general-caller refusal evidence does not hold");
  }
  const scenarios = evidence.scenarios;
  if (!Array.isArray(scenarios) ||
      scenarios.length !== EXPECTED_LOCAL_FIXTURE_SCENARIOS.length) {
    return fail("scenario list is not the expected 19");
  }
  const names = scenarios.map((s) => (isPlainObject(s) ? s.name : null));
  if (new Set(names).size !== names.length ||
      EXPECTED_LOCAL_FIXTURE_SCENARIOS.some((name) => !names.includes(name))) {
    return fail("scenario names do not match the expected set exactly");
  }
  for (const scenario of scenarios) {
    if (scenario.strictSnapshotUnchanged !== true) {
      return fail(`${scenario.name} changed the strict baseline`);
    }
    if (scenario.renderingVerified === true ||
        scenario.iconReferenceCoverageVerified === true) {
      return fail(`${scenario.name} claims rendering/icon coverage`);
    }
    if (scenario.stored === true) {
      if (scenario.scope !== "storage-only-v1" ||
          STORAGE_ONLY_FLAGS.some((flag) => scenario[flag] !== true) ||
          STRICT_FLAGS.some((flag) => scenario[flag] !== false)) {
        return fail(`${scenario.name} stored without storage-only flags`);
      }
    }
    if (scenario.name.endsWith("-fence") && scenario.arrivals !== 0) {
      return fail(`${scenario.name} was not fenced (arrivals not 0)`);
    }
  }
  const reopen = evidence.reopen;
  if (!isPlainObject(reopen) || reopen.newDocument !== true ||
      reopen.reopenVerified !== true ||
      reopen.scope !== "storage-only-v1" ||
      reopen.exists !== true || reopen.metaCount !== 1 ||
      JSON.stringify(reopen.metaKeys) !== JSON.stringify(["current"]) ||
      !Number.isInteger(reopen.resourceCount) || reopen.resourceCount < 1 ||
      reopen.metaResourceCount !== reopen.resourceCount ||
      !Number.isInteger(reopen.storedBytes) || reopen.storedBytes < 1 ||
      reopen.metaTotalBytes !== reopen.storedBytes ||
      !isPlainObject(reopen.kinds) || (reopen.kinds.glyph ?? 0) !== 0 ||
      reopen.iconReferenceCoverageVerified !== false ||
      reopen.renderingVerified !== false ||
      reopen.strictSnapshotUnchanged !== true) {
    return fail("reopen evidence does not hold");
  }
  const mutation = evidence.reopenMetaMutation;
  if (!isPlainObject(mutation) || mutation.newDocument !== true ||
      mutation.inventoryMatches !== false ||
      mutation.accepted !== false ||
      mutation.rowsUnchanged !== true ||
      mutation.metaChanged !== true ||
      mutation.strictSnapshotUnchanged !== true) {
    return fail("reopen meta-mutation evidence does not hold");
  }
  const strictEnd = evidence.strictEnd;
  if (!isPlainObject(strictEnd) || strictEnd.unchanged !== true ||
      !isPlainObject(strictEnd.after) || strictEnd.after.exists !== true) {
    return fail("strict baseline end evidence does not hold");
  }
  return {
    ok: true,
    reason: "exit 0 with local-fixture JSON evidence " +
      "(19 scenarios, reopen verified, strict baseline unchanged, " +
      "external probes blocked; not a real acceptance)",
  };
}

export function runGate(command, args, { timeoutMs = 300_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
    }, timeoutMs);
    const collect = (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, timedOut, output, spawnError: error });
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, output, spawnError: null });
    });
  });
}

async function main(argv) {
  let timeoutMs = 300_000;
  let localFixtureEvidence = false;
  let i = 0;
  while (i < argv.length && argv[i] !== "--") {
    if (argv[i] === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Number(argv[++i]);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`invalid --timeout-ms: ${argv[i]}`);
      }
    } else if (argv[i] === "--local-fixture-evidence" &&
        !localFixtureEvidence) {
      localFixtureEvidence = true;
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
    i += 1;
  }
  const [command, ...args] = argv.slice(i + 1);
  if (!command) throw new Error("usage: browser-runner-gate.mjs [--timeout-ms <ms>] -- <command> [args...]");
  if (localFixtureEvidence) {
    if (timeoutMs > 300_000) {
      throw new Error(`--timeout-ms exceeds 300000 in local-fixture mode: ${timeoutMs}`);
    }
    const check = validateLocalFixtureCommand(command, args);
    if (!check.ok) {
      console.error(
        `browser-runner gate: FAILED (refused before spawn: ${check.reason})`);
      return 1;
    }
  }

  const result = await runGate(command, args, { timeoutMs });
  if (result.spawnError) {
    console.error(`browser-runner gate: FAILED (spawn error: ${result.spawnError.message})`);
    return 1;
  }
  const verdict = localFixtureEvidence
    ? judgeLocalFixtureRun(result)
    : judgeRun(result);
  if (!verdict.ok) {
    console.error(`browser-runner gate: FAILED (${verdict.reason})`);
    return result.timedOut ? 124 : 1;
  }
  console.log(`browser-runner gate: PASSED (${verdict.reason})`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit(await main(process.argv.slice(2)));
}
