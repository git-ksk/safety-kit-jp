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
 * The child runs as its own process-group leader and the gate waits
 * for stdout/stderr close, not just child exit (Issue #455, review
 * finding F4 on PR #458). On timeout, on a signal to the gate, or
 * when descendants outlive the child, the gate terminates the owned
 * group (SIGTERM, bounded wait, SIGKILL only if still present) and
 * fails the run; leaked descendants never pass. Chrome itself runs
 * in a separate group owned by the runner, whose signal handler
 * reclaims it when the runner group is terminated.
 *
 * With --local-fixture-evidence (Issue #455) the same gate instead
 * runs the real-acceptance runner's --local-fixture mode and judges
 * its final JSON evidence. The child argv is fixed and validated
 * before spawn: the executable must be this gate's own Node
 * (process.execPath, by realpath/inode identity, never a same-named
 * shim) and the runner must be the offline-map-real-acceptance.mjs
 * beside this gate file (never a same-named path elsewhere). The
 * validated input strings are not spawned; the canonical Node and
 * runner paths are, with NODE_OPTIONS/NODE_PATH stripped from the
 * child environment, so neither a PATH/cwd shim nor environment
 * injection can turn the fixed argv into arbitrary execution.
 * --real-acceptance, both modes, unknown arguments, and any other
 * command are refused before anything runs, so CI can never start a
 * real provider acquisition through this gate. The judgement checks
 * the external evidence contract only (mode, the 19 scenario names,
 * and the headline invariants); the per-scenario expectation table
 * stays in the runner, whose asserts must all pass before the JSON
 * is printed at all. The evidence JSON must be strict: no duplicate
 * object keys anywhere (escape-equivalent keys included).
 *
 * Usage:
 *   node packages/pwa/qa/browser-runner-gate.mjs [--timeout-ms <ms>] -- <command> [args...]
 *   node packages/pwa/qa/browser-runner-gate.mjs --local-fixture-evidence [--timeout-ms <ms>] -- node packages/pwa/qa/offline-map-real-acceptance.mjs --local-fixture --chrome <path>
 */
import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync, statSync }
  from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { groupExists, terminateGroup } from "./process-cleanup.mjs";

export const COMPLETION_EVIDENCE = [
  "external control: non-loopback IP and host requests blocked, external hits 0",
  "offline-map browser runner fixture passed (no provider contacted).",
];

function processFailure({ timedOut, interrupted, leftoverDescendants,
  cleanupFailed }) {
  if (interrupted) return `interrupted by ${interrupted}`;
  if (cleanupFailed) return "owned process group could not be reclaimed";
  if (leftoverDescendants) return "child descendants outlived the run";
  if (timedOut) return "timeout";
  return null;
}

export function judgeRun(result) {
  const { code, signal, output } = result;
  const failure = processFailure(result);
  if (failure) return { ok: false, reason: failure };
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

// The canonical runner is the one beside this gate file; the
// canonical Node is the interpreter running this gate. Both are
// derived from the gate itself, never from caller-supplied strings.
const CANONICAL_RUNNER = fileURLToPath(
  new URL("./offline-map-real-acceptance.mjs", import.meta.url));

// Resolve a bare command name through PATH the way execvp would: the
// first matching entry wins (an empty entry means cwd), so a shim
// placed ahead of the real Node is the candidate and is then refused
// by identity, instead of the search skipping ahead to the real one.
function resolveOnPath(command, cwd, pathEnv) {
  if (typeof pathEnv !== "string" || pathEnv.length === 0) return null;
  for (const entry of pathEnv.split(":")) {
    const candidate = join(entry === "" ? cwd : entry, command);
    try {
      if (lstatSync(candidate).isFile() ||
          lstatSync(candidate).isSymbolicLink()) return candidate;
    } catch { /* not in this entry; keep searching */ }
  }
  return null;
}

// A candidate binds to the canonical file only by identity: same
// realpath and same device/inode, as a regular file. A symlink at a
// different path is a different path and is refused even when it
// points at the canonical file; the canonical spelling itself (for
// example a Homebrew node symlink that is process.execPath) is the
// one exception. Directory symlinks on the way (macOS /tmp) are
// absorbed by the realpath comparison.
function bindsToCanonical(candidate, canonical) {
  if (typeof candidate !== "string" || candidate.length === 0) return false;
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() && candidate !== canonical) return false;
    if (!statSync(candidate).isFile()) return false;
    if (realpathSync(candidate) !== realpathSync(canonical)) return false;
    const a = statSync(candidate);
    const b = statSync(canonical);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

// Only the fixed local-fixture argv may run through the gate in
// local-fixture-evidence mode. Anything else -- above all
// --real-acceptance, both modes together, unknown flags, a missing
// Chrome path, a same-named Node shim, or a same-named runner at a
// different path -- is refused before spawn. On success the
// canonical command/args to spawn are returned; the caller's
// strings are never spawned, so validation and execution cannot be
// split by a PATH/cwd/symlink swap in between.
export function validateLocalFixtureCommand(command, args, deps = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const execPath = deps.execPath ?? process.execPath;
  const runnerPath = deps.runnerPath ?? CANONICAL_RUNNER;
  const cwd = deps.cwd ?? process.cwd();
  const pathEnv = deps.pathEnv ?? process.env.PATH;
  if (typeof command !== "string" || command.length === 0) {
    return fail(`command is not node: ${command}`);
  }
  const commandCandidate = command.includes("/")
    ? resolve(cwd, command)
    : resolveOnPath(command, cwd, pathEnv);
  if (!commandCandidate || !bindsToCanonical(commandCandidate, execPath)) {
    return fail(`command is not this gate's Node: ${command}`);
  }
  try {
    accessSync(commandCandidate, constants.X_OK);
  } catch {
    return fail(`command is not executable: ${command}`);
  }
  if (!Array.isArray(args) || args.length !== 4) {
    return fail("argv must be exactly: <runner> --local-fixture --chrome <path>");
  }
  const [runner, mode, chromeFlag, chromePath] = args;
  const runnerCandidate = typeof runner === "string" && runner.length > 0
    ? resolve(cwd, runner)
    : null;
  if (!runnerCandidate || !bindsToCanonical(runnerCandidate, runnerPath)) {
    return fail(`runner is not the real-acceptance runner beside the gate: ${runner}`);
  }
  if (mode !== "--local-fixture") {
    return fail(`mode is not --local-fixture: ${mode}`);
  }
  if (chromeFlag !== "--chrome" || typeof chromePath !== "string" ||
      chromePath.length === 0 || chromePath.startsWith("--")) {
    return fail("an explicit --chrome <path> is required");
  }
  return {
    ok: true,
    reason: "fixed local-fixture argv (canonical Node and runner)",
    command: execPath,
    args: [runnerPath, "--local-fixture", "--chrome", chromePath],
  };
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCanonicalIso(value) {
  if (typeof value !== "string") return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

// Strict JSON: JSON.parse alone silently keeps the last of any
// duplicate object keys, so a hand-shaped evidence document could
// carry two values for one key and be judged on only one of them.
// This scanner walks the raw text (structure and strings only; the
// value still comes from JSON.parse) and refuses any object that
// repeats a key, comparing keys after escape decoding so that
// "localFixture" and "local\u0046ixture" collide as they should.
export function parseStrictJson(text) {
  const value = JSON.parse(text);
  let i = 0;
  const fail = () => {
    throw new Error("duplicate or malformed JSON object key");
  };
  const skipWs = () => {
    while (i < text.length && " \t\n\r".includes(text[i])) i += 1;
  };
  const parseString = () => {
    if (text[i] !== '"') fail();
    i += 1;
    let out = "";
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') {
        i += 1;
        return out;
      }
      if (ch === "\\") {
        const esc = text[i + 1];
        const simple = { '"': '"', "\\": "\\", "/": "/", b: "\b",
          f: "\f", n: "\n", r: "\r", t: "\t" };
        if (esc === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else if (esc in simple) {
          out += simple[esc];
          i += 2;
        } else fail();
      } else {
        out += ch;
        i += 1;
      }
    }
    fail();
  };
  const parseValue = (depth) => {
    if (depth > 512) fail();
    skipWs();
    const ch = text[i];
    if (ch === "{") {
      i += 1;
      const keys = new Set();
      skipWs();
      if (text[i] === "}") {
        i += 1;
        return;
      }
      for (;;) {
        skipWs();
        const key = parseString();
        if (keys.has(key)) fail();
        keys.add(key);
        skipWs();
        if (text[i] !== ":") fail();
        i += 1;
        parseValue(depth + 1);
        skipWs();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "}") {
          i += 1;
          return;
        }
        fail();
      }
    } else if (ch === "[") {
      i += 1;
      skipWs();
      if (text[i] === "]") {
        i += 1;
        return;
      }
      for (;;) {
        parseValue(depth + 1);
        skipWs();
        if (text[i] === ",") {
          i += 1;
          continue;
        }
        if (text[i] === "]") {
          i += 1;
          return;
        }
        fail();
      }
    } else if (ch === '"') {
      parseString();
    } else {
      // Number / true / false / null: JSON.parse already validated
      // the literal; just consume up to the next delimiter.
      while (i < text.length && !" \t\n\r,]}".includes(text[i])) i += 1;
    }
  };
  parseValue(0);
  skipWs();
  if (i !== text.length) fail();
  return value;
}

const EVIDENCE_KEYS = [
  "localFixture", "startedAt", "finishedAt", "providerCommunication",
  "seed", "scenarios", "caller", "isolationProbe", "reopen",
  "reopenMetaMutation", "strictEnd", "blockedExternalCount",
];
const ISOLATION_PROBE_KEYS = [
  "attempted", "distinctOrigin", "method", "resourceType",
  "frameMatches", "pageOutcome", "observedRequests", "blockedRequests",
  "failRequestAcknowledged", "serverArrivals", "serverConnections",
  "serviceWorkerController", "observationComplete",
];
const REOPEN_KINDS = new Set(["style", "sprite", "tile"]);

// Judge one local-fixture run from its exit state and captured
// output. Passes only on exit 0 plus a single strict final JSON
// whose headline invariants all hold. providerCommunication is a
// fixed 0 in the runner, and the blocked counters can be raised by
// a same-origin missing module, so neither is sufficient on its
// own: the distinct-origin isolation probe (observed, blocked
// before sending, zero server arrivals/connections) and every other
// invariant must also hold. Trust rests on the canonical argv
// binding plus the runner's own asserts; this judge is the external
// contract check, not a substitute for either.
export function judgeLocalFixtureRun(result) {
  const { code, signal, output } = result;
  const fail = (reason) => ({ ok: false, reason });
  const failure = processFailure(result);
  if (failure) return fail(failure);
  if (signal) return fail(`terminated by ${signal}`);
  if (code !== 0) return fail(`exit ${code}`);
  if (typeof output !== "string" || output.trim().length === 0) {
    return fail("exit 0 without final JSON evidence");
  }
  let evidence;
  try {
    evidence = parseStrictJson(output.trim());
  } catch {
    return fail("final output is not a single strict JSON object");
  }
  if (!isPlainObject(evidence)) return fail("final JSON is not an object");
  const keys = Object.keys(evidence).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...EVIDENCE_KEYS].sort())) {
    return fail("final JSON keys do not match the evidence contract");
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
  // Distinct-origin isolation negative control: a harmless request
  // to a non-allowed second loopback origin must have been observed
  // exactly once, blocked before sending (failRequest acknowledged),
  // and must never have reached its server (zero arrivals and zero
  // connections). A missing or incomplete probe fails; the
  // same-origin blocked counters above can never substitute for it.
  const probe = evidence.isolationProbe;
  if (!isPlainObject(probe) ||
      JSON.stringify(Object.keys(probe).sort()) !==
        JSON.stringify([...ISOLATION_PROBE_KEYS].sort()) ||
      probe.attempted !== true ||
      probe.distinctOrigin !== true ||
      probe.method !== "GET" ||
      // CDP reports page fetch() as Fetch or XHR depending on the
      // Chrome build; both are the page network request we armed.
      (probe.resourceType !== "Fetch" && probe.resourceType !== "XHR") ||
      probe.frameMatches !== true ||
      probe.pageOutcome !== "rejected" ||
      probe.observedRequests !== 1 ||
      probe.blockedRequests !== 1 ||
      probe.failRequestAcknowledged !== true ||
      probe.serverArrivals !== 0 ||
      probe.serverConnections !== 0 ||
      probe.serviceWorkerController !== false ||
      probe.observationComplete !== true) {
    return fail("distinct-origin isolation probe evidence does not hold");
  }
  const scenarios = evidence.scenarios;
  if (!Array.isArray(scenarios) ||
      scenarios.length !== EXPECTED_LOCAL_FIXTURE_SCENARIOS.length ||
      scenarios.some((s) => !isPlainObject(s))) {
    return fail("scenario list is not the expected 19");
  }
  const names = scenarios.map((s) => s.name);
  if (new Set(names).size !== names.length ||
      EXPECTED_LOCAL_FIXTURE_SCENARIOS.some((name) => !names.includes(name))) {
    return fail("scenario names do not match the expected set exactly");
  }
  const byName = Object.fromEntries(scenarios.map((s) => [s.name, s]));
  // Positive storage must actually have happened: the trusted
  // normal save and the final restore are the headline proof that
  // the storage path stored, not merely that nothing broke.
  if (byName["trusted-normal"].stored !== true ||
      byName["final-restore"].stored !== true) {
    return fail("positive storage evidence missing (trusted-normal/final-restore)");
  }
  for (const scenario of scenarios) {
    if (typeof scenario.stored !== "boolean") {
      return fail(`${scenario.name} stored is not a boolean`);
    }
    for (const flag of [...STORAGE_ONLY_FLAGS, ...STRICT_FLAGS]) {
      if (!Object.hasOwn(scenario, flag) ||
          (typeof scenario[flag] !== "boolean" && scenario[flag] !== null)) {
        return fail(`${scenario.name} flag ${flag} is missing or mistyped`);
      }
    }
    if (scenario.scope !== "storage-only-v1" && scenario.scope !== null) {
      return fail(`${scenario.name} scope is not storage-only-v1 or null`);
    }
    if (!Number.isInteger(scenario.arrivals) || scenario.arrivals < 0) {
      return fail(`${scenario.name} arrivals is not a non-negative integer`);
    }
    for (const field of ["snapshotUnchanged", "previousPreserved"]) {
      if (Object.hasOwn(scenario, field) &&
          typeof scenario[field] !== "boolean") {
        return fail(`${scenario.name} ${field} is not a boolean`);
      }
    }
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
    if (scenario.name.endsWith("-fence")) {
      // Fence headline: refused before any fetch, old save intact.
      if (scenario.stored !== false || scenario.arrivals !== 0 ||
          scenario.snapshotUnchanged !== true) {
        return fail(`${scenario.name} was not fenced with the old save intact`);
      }
    } else if (scenario.arrivals < 1) {
      return fail(`${scenario.name} never reached the fixture`);
    }
  }
  // Old-save preservation headline: the acknowledged quota abort
  // must have left the previous bundle in place.
  if (byName["quota-abort"].previousPreserved !== true) {
    return fail("quota-abort did not preserve the previous bundle");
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
      !isPlainObject(reopen.kinds) ||
      reopen.iconReferenceCoverageVerified !== false ||
      reopen.renderingVerified !== false ||
      reopen.strictSnapshotUnchanged !== true) {
    return fail("reopen evidence does not hold");
  }
  const kindEntries = Object.entries(reopen.kinds);
  if (kindEntries.length === 0 ||
      kindEntries.some(([kind, count]) =>
        !REOPEN_KINDS.has(kind) ||
        !Number.isInteger(count) || count < 1) ||
      kindEntries.reduce((sum, [, count]) => sum + count, 0) !==
        reopen.resourceCount) {
    return fail("reopen kinds do not match the resource count");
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
      "distinct-origin probe blocked before sending; " +
      "not a real acceptance)",
  };
}

// Run one child as its own process-group leader, capturing output
// until stdout/stderr close. The promise resolves only after close
// and after the owned group is confirmed gone; descendants that
// outlive the child, a timeout, or a signal to the gate terminate
// the owned group (SIGTERM, then SIGKILL only if still present) and
// are reported so the judge fails the run. The default TERM grace
// exceeds the runners' own Chrome cleanup budget, so a timed-out
// runner can reclaim Chrome itself before the gate escalates.
export function runGate(command, args, {
  timeoutMs = 300_000,
  termGraceMs = 20_000,
  killGraceMs = 5_000,
  exitCloseGraceMs = 2_000,
  env,
} = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(env ? { env } : {}),
    });
    let output = "";
    let timedOut = false;
    let interrupted = null;
    let leftoverDescendants = false;
    let cleanupFailed = false;
    let spawnError = null;
    let exitCode = null;
    let exitSignal = null;
    let closed = false;
    let settled = false;
    let terminating = null;
    const timers = [];
    const later = (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timers.push(timer);
      return timer;
    };
    const signalHandlers = new Map();
    const settle = () => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      for (const [signal, handler] of signalHandlers) {
        process.off(signal, handler);
      }
      resolvePromise({
        code: exitCode,
        signal: exitSignal,
        timedOut,
        interrupted,
        leftoverDescendants,
        cleanupFailed,
        output,
        spawnError,
      });
    };
    const terminateOwned = () => {
      if (!child.pid) return Promise.resolve();
      terminating ??= (async () => {
        const result = await terminateGroup(child.pid, {
          termGraceMs, killGraceMs,
        });
        if (!result.gone) cleanupFailed = true;
        // Group death should close the pipes; if an escaped process
        // still holds them, settle as a cleanup failure instead of
        // hanging the gate forever.
        if (!closed) {
          later(() => {
            if (!closed) {
              cleanupFailed = true;
              settle();
            }
          }, killGraceMs);
        }
      })();
      return terminating;
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const handler = () => {
        // A second signal must not kill the gate mid-reclaim and
        // leak the owned group; the first signal already started
        // termination and the run will fail as interrupted.
        if (interrupted) return;
        interrupted = signal;
        void terminateOwned();
      };
      signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }
    later(() => {
      timedOut = true;
      void terminateOwned();
    }, timeoutMs);
    const collect = (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", (error) => {
      spawnError = error;
      // A spawn failure normally still emits close; never hang if
      // it does not.
      later(settle, exitCloseGraceMs);
    });
    child.once("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      // Exit is not completion: output is only final at close. If
      // descendants keep the pipes open past the grace, they are
      // leaked owned descendants and the group is reclaimed.
      later(() => {
        if (!closed) {
          leftoverDescendants = true;
          void terminateOwned();
        }
      }, exitCloseGraceMs);
    });
    child.once("close", async (code, signal) => {
      closed = true;
      exitCode ??= code;
      exitSignal ??= signal;
      if (child.pid && groupExists(child.pid)) {
        // Stdio closed but group members remain: leaked descendants.
        leftoverDescendants = true;
        await terminateOwned();
      } else if (terminating) {
        await terminating;
      }
      settle();
    });
  });
}

const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

async function main(argv) {
  let timeoutMs = 300_000;
  let termGraceMs = 20_000;
  let localFixtureEvidence = false;
  let i = 0;
  while (i < argv.length && argv[i] !== "--") {
    if (argv[i] === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Number(argv[++i]);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`invalid --timeout-ms: ${argv[i]}`);
      }
    } else if (argv[i] === "--term-grace-ms" && argv[i + 1]) {
      termGraceMs = Number(argv[++i]);
      if (!Number.isFinite(termGraceMs) || termGraceMs <= 0 ||
          termGraceMs > 60_000) {
        throw new Error(`invalid --term-grace-ms: ${argv[i]}`);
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
  let spawnCommand = command;
  let spawnArgs = args;
  let env;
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
    // Spawn the canonical argv, never the caller's strings, and
    // strip environment injection vectors from the child.
    spawnCommand = check.command;
    spawnArgs = check.args;
    env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    delete env.LD_PRELOAD;
    delete env.DYLD_INSERT_LIBRARIES;
    delete env.DYLD_LIBRARY_PATH;
    delete env.DYLD_FRAMEWORK_PATH;
  }

  const result = await runGate(spawnCommand, spawnArgs, {
    timeoutMs, termGraceMs, env,
  });
  if (result.interrupted) {
    console.error(
      `browser-runner gate: FAILED (interrupted by ${result.interrupted})`);
    return 128 + (SIGNAL_NUMBERS[result.interrupted] ?? 0);
  }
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

// Entrypoint check by file identity, so a gate invoked through a
// symlink or a path with spaces/escapes still runs main instead of
// silently exiting 0 without judging anything.
const isEntrypoint = (() => {
  try {
    return Boolean(process.argv[1]) &&
      realpathSync(process.argv[1]) ===
        realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  process.exit(await main(process.argv.slice(2)));
}
