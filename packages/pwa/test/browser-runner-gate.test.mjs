import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPLETION_EVIDENCE,
  judgeRun,
  runGate,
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
