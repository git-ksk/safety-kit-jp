import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  getHazardAt,
  getQuakes,
  getWarnings,
  resolveTimeoutMs,
} from "../dist/index.js";

// A fetch that never answers on its own; only the abort signal ends it,
// exactly like a hung upstream server with the real fetch. The keep-alive
// timer mimics the socket handle real fetch holds: AbortSignal.timeout's
// own timer does not keep the event loop alive, so without it Node 20/22
// drain the loop and cancel the test before the timeout can fire.
function hangingFetch(url, init) {
  return new Promise((_, reject) => {
    const keepAlive = setTimeout(() => {}, 60_000);
    init.signal.addEventListener(
      "abort",
      () => {
        clearTimeout(keepAlive);
        reject(init.signal.reason);
      },
      { once: true },
    );
  });
}

test("resolveTimeoutMs applies the default and rejects invalid values", () => {
  assert.equal(resolveTimeoutMs().data, DEFAULT_FETCH_TIMEOUT_MS);
  assert.equal(resolveTimeoutMs(250).data, 250);
  // The setTimeout ceiling itself is accepted; above it Node's
  // AbortSignal.timeout would fire after ~1ms and fail every fetch.
  assert.equal(resolveTimeoutMs(2_147_483_647).data, 2_147_483_647);
  for (const bad of [
    0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, "250",
    2_147_483_648, 4_294_967_296,
  ]) {
    const res = resolveTimeoutMs(bad);
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
  }
});

test("getWarnings times out instead of hanging on a silent server", async () => {
  const res = await getWarnings({ fetchFn: hangingFetch, timeoutMs: 20 });
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "network");
  assert.match(res.error.message, /timed out after 20ms/);
});

test("getQuakes times out instead of hanging on a silent server", async () => {
  const res = await getQuakes({ fetchFn: hangingFetch, timeoutMs: 20 });
  assert.equal(res.ok, false);
  assert.equal(res.error.kind, "network");
  assert.match(res.error.message, /timed out after 20ms/);
});

test("getHazardAt reports per-layer timeouts and fails closed", async () => {
  const res = await getHazardAt({
    lat: 35.4657,
    lon: 139.6223,
    layers: ["flood-l2"],
    tileCache: false,
    fetchFn: hangingFetch,
    timeoutMs: 20,
  });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /flood-l2: timed out after 20ms/);
});

test("invalid timeoutMs is rejected before any fetch happens", async () => {
  let called = false;
  const fetchFn = async () => {
    called = true;
    throw new Error("must not be called");
  };
  for (const call of [
    () => getWarnings({ fetchFn, timeoutMs: 0 }),
    () => getWarnings({ fetchFn, timeoutMs: 2_147_483_648 }),
    () => getQuakes({ fetchFn, timeoutMs: -5 }),
    () =>
      getHazardAt({ lat: 35.4657, lon: 139.6223, fetchFn, timeoutMs: Number.NaN }),
  ]) {
    const res = await call();
    assert.equal(res.ok, false);
    assert.equal(res.error.kind, "invalid-input");
  }
  assert.equal(called, false);
});

test("a default timeout signal is passed even without timeoutMs", async () => {
  let seenSignal;
  const res = await getQuakes({
    fetchFn: async (url, init) => {
      seenSignal = init.signal;
      throw new Error("offline");
    },
  });
  assert.equal(res.ok, false);
  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal.aborted, false);
});

test("getQuakes reaches the fetcher at the timer ceiling", async () => {
  let called = false;
  const result = await getQuakes({
    timeoutMs: 2_147_483_647,
    fetchFn: async (_url, init) => {
      called = true;
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(init.signal.aborted, false);
      return new Response("[]");
    },
  });
  assert.equal(called, true);
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, []);
});
