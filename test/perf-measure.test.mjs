import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirBytes, parseIterations, summarize, validateMcpInitialize } from "../scripts/perf/measure.mjs";

test("perf summarize: median/p95 nearest-rank (Q-08 slice 1)", () => {
  assert.deepEqual(summarize([5]), { n: 1, minMs: 5, medianMs: 5, p95Ms: 5, maxMs: 5 });
  const s = summarize([1, 2, 3, 4, 100]);
  assert.equal(s.medianMs, 3);
  assert.equal(s.p95Ms, 100);
  assert.equal(summarize([1, 2, 3, 4]).medianMs, 2.5);
  assert.throws(() => summarize([]), /non-empty/);
});

test("perf dirBytes: sums files, missing dir is not-built not zero", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "skj-perf-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "a.txt"), "12345");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "b.txt"), "123");
  assert.equal(dirBytes(dir), 8);
  assert.equal(dirBytes(join(dir, "missing")), "not-built");
});

test("perf parseIterations: fail-closed on invalid values", () => {
  assert.equal(parseIterations([]), 10);
  assert.equal(parseIterations(["--iterations", "3"]), 3);
  assert.throws(() => parseIterations(["--iterations", "0"]), /\[1, 1000\]/);
  assert.throws(() => parseIterations(["--iterations", "x"]), /\[1, 1000\]/);
  assert.throws(() => parseIterations(["--iterations"]), /\[1, 1000\]/);
});

test("perf requires a successful correlated MCP initialize and process exit", () => {
  const reply = {
    jsonrpc: "2.0", id: 1,
    result: { protocolVersion: "2024-11-05", serverInfo: { name: "safety-kit-jp", version: "0.1.0" } },
  };
  const processResult = { status: 0, signal: null, stdout: JSON.stringify(reply) + "\n" };
  assert.doesNotThrow(() => validateMcpInitialize(processResult));
  for (const patch of [
    { status: 1 }, { status: null, signal: "SIGTERM" },
    { error: new Error("timed out") }, { stdout: "not JSON" },
    { stdout: JSON.stringify({ ...reply, id: 10 }) },
    { stdout: JSON.stringify({ ...reply, error: { code: -32603 } }) },
    { stdout: JSON.stringify({ ...reply, result: { protocolVersion: "2024-11-05" } }) },
  ]) assert.throws(() => validateMcpInitialize({ ...processResult, ...patch }), /MCP initialize/);
  // A duplicated key must not let a later result conceal the
  // first; sibling objects may still reuse a key.
  const dup = '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"1999-01-01"},"result":'
    + JSON.stringify(reply.result) + '}';
  assert.throws(
    () => validateMcpInitialize({ ...processResult, stdout: dup }),
    /not a single JSON object/,
  );
  const sibling = JSON.stringify({
    ...reply,
    result: { ...reply.result, serverInfo: { name: "safety-kit-jp", version: "0.1.0" } },
  });
  assert.doesNotThrow(() => validateMcpInitialize({ ...processResult, stdout: sibling }));
});
