import assert from "node:assert/strict";
import { installTestClock } from "../../../cli/test/fixtures/fixed-clock.mjs";

const firstTime = "2026-12-08T00:00:00.123Z";
const t0 = Date.parse(firstTime);
const setTime = installTestClock(t0);
// Import exactly once, after installing the clock used by the default
// tile cache. Only the clock and outbound fetch are substituted.
const { handleMessage } = await import("../../dist/index.js");
const { encodeStdioReply } = await import("../../dist/stdio.js");
const { downstreamOutageUrls } = await import("../../../core/test/fixtures/downstream-lookup-contract.mjs");
const { hazardTileMockResponse } = await import("../../../core/test/fixtures/hazard-tiles-synthetic.mjs");
const urls = downstreamOutageUrls.hazard.slice(0, 2).sort();
const requests = [];
let outage = false;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  assert.ok(urls.includes(url), "unexpected offline tile URL");
  assert.equal(init?.redirect, "error");
  requests.push(url);
  return outage ? new Response("unavailable", { status: 503 }) : hazardTileMockResponse(url);
};

async function call(id) {
  const line = JSON.stringify({
    jsonrpc: "2.0", id, method: "tools/call",
    params: {
      name: "get_hazard",
      arguments: { lat: 35.4657, lon: 139.6223, layers: ["flood-l2", "tsunami"] },
    },
  });
  const { result } = JSON.parse(await encodeStdioReply(line, handleMessage));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result;
}

function assertSuccess(result, cached) {
  assert.equal(result.isError, false);
  const out = result.structuredContent;
  assert.equal(out.ok, true);
  assert.deepEqual(Object.fromEntries(out.data.layers.map((l) => [l.layer, l.status])),
    { "flood-l2": "colored", tsunami: "not-colored" });
  for (const layer of out.data.layers) {
    assert.equal(layer.tileFromCache, cached, layer.layer);
    assert.equal(layer.tileFetchedAt, firstTime, layer.layer);
  }
  assert.equal(out.source.retrievedAt, firstTime);
}

assertSuccess(await call(1), false);
assert.deepEqual(requests.slice().sort(), urls, "first fetch visits each target once");
setTime(t0 + 30_000);
assertSuccess(await call(2), true);
assert.equal(requests.length, 2, "cache hit makes no outbound request");

setTime(t0 + 24 * 60 * 60 * 1000);
outage = true;
const expired = await call(3);
assert.deepEqual(requests.slice(2).sort(), urls, "expired cache refetches each target once");
assert.equal(expired.isError, true);
const out = expired.structuredContent;
assert.equal(out.ok, false);
assert.equal(Object.hasOwn(out, "data"), false);
assert.equal(out.error.kind, "network");
assert.equal(out.error.message, "all hazard layers failed: flood-l2: HTTP 503; tsunami: HTTP 503");
assert.match(out.disclaimer, /公式の緊急速報/);
console.log("default MCP hazard freshness verified");
