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
 * Usage:
 *   node packages/pwa/qa/browser-runner-gate.mjs [--timeout-ms <ms>] -- <command> [args...]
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
  let i = 0;
  while (i < argv.length && argv[i] !== "--") {
    if (argv[i] === "--timeout-ms" && argv[i + 1]) {
      timeoutMs = Number(argv[++i]);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`invalid --timeout-ms: ${argv[i]}`);
      }
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
    i += 1;
  }
  const [command, ...args] = argv.slice(i + 1);
  if (!command) throw new Error("usage: browser-runner-gate.mjs [--timeout-ms <ms>] -- <command> [args...]");

  const result = await runGate(command, args, { timeoutMs });
  if (result.spawnError) {
    console.error(`browser-runner gate: FAILED (spawn error: ${result.spawnError.message})`);
    return 1;
  }
  const verdict = judgeRun(result);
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
