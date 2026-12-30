import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { fetchOfflineVectorResources } from "../experiments/offline-map/offline-map-vector-fetch.mjs";
import { verifyOfflineVectorLedger } from "../experiments/offline-map/offline-map-vector-ledger.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 13,
});
const destination = { provider: "OpenFreeMap", sends: "tile-coordinates" };
const confirmation = {
  radiusMeters: 1000, tileCount: plan.tileCount,
  estimatedBytes: 1_000_000, provider: "OpenFreeMap",
};
const host = "https://tiles.openfreemap.org";
const resources = [
  { kind: "style", id: "liberty", url: `${host}/styles/liberty` },
  { kind: "sprite", id: "ofm.json", url: `${host}/sprites/ofm_f384/ofm.json` },
  { kind: "glyph", id: "Noto Sans Regular/0-255",
    url: `${host}/fonts/Noto%20Sans%20Regular/0-255.pbf` },
  ...plan.tiles.map(t => ({
    kind: "tile", id: `${t.z}/${t.x}/${t.y}`,
    url: `${host}/planet/20261227_080001_pt/${t.z}/${t.x}/${t.y}.pbf`,
  })),
];
const okFetch = (calls) => async (url, init) => {
  calls.push({ url, init });
  const bytes = new TextEncoder().encode(`bytes:${url}`);
  return {
    ok: true, status: 200, url,
    arrayBuffer: async () => bytes.buffer,
  };
};
const fetchWith = (extra = {}) => fetchOfflineVectorResources({
  plan, estimatedBytes: 1_000_000, destination, confirmation,
  resources, fetchImpl: okFetch([]), ...extra,
});

test("offline vector fetch: confirmed plan fetches once within caps", async () => {
  const calls = [];
  const result = await fetchWith({ fetchImpl: okFetch(calls) });
  assert.equal(result.fetched, true);
  assert.equal(result.reason, null);
  assert.equal(calls.length, resources.length);
  assert.equal(new Set(calls.map(c => c.url)).size, resources.length);
  for (const call of calls) {
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.credentials, "omit");
    assert.equal(call.init.referrerPolicy, "origin");
    assert.equal(call.init.redirect, "error");
  }
  assert.equal(result.session.tileFetchStarts, plan.tileCount);
  assert.ok(result.session.maxConcurrency >= 1);
  assert.ok(result.session.maxConcurrency <= 4);
  assert.equal(result.entries.length, resources.length);
  assert.equal(result.blobs.length, resources.length);
  assert.match(result.attribution, /OpenFreeMap/);
  assert.match(result.attribution, /OpenMapTiles/);
  assert.match(result.attribution, /OpenStreetMap/);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  // The fetched ledger passes the existing slice-10 gate.
  const ledger = verifyOfflineVectorLedger(
    plan, result.entries, result.session);
  assert.equal(ledger.ledgerVerified, true);
});

test("offline vector fetch: unconfirmed or mismatched saves fetch nothing", async () => {
  // Counterexamples: each gate piece broken in turn must
  // stop before any request starts.
  const cases = [
    [{ confirmation: null }, "not-confirmed"],
    [{ confirmation: { ...confirmation, radiusMeters: 3000 } },
      "confirmation-mismatch"],
    [{ destination: { provider: "Other", sends: "tile-coordinates" } },
      "unknown-destination"],
    [{ estimatedBytes: 50_000_001 }, "invalid-estimate"],
  ];
  for (const [extra, reason] of cases) {
    const calls = [];
    const result = await fetchWith({
      ...extra, fetchImpl: okFetch(calls),
    });
    assert.equal(result.fetched, false);
    assert.equal(result.reason, reason);
    assert.equal(calls.length, 0);
    assert.equal(result.entries.length, 0);
    assert.equal(result.blobs.length, 0);
  }
});

test("offline vector fetch: off-host or incomplete lists fetch nothing", async () => {
  const cases = [
    // A resource on another host is refused, not fetched.
    resources.map(r => r.kind === "style"
      ? { ...r, url: "https://example.com/styles/liberty" } : r),
    // Query strings could leak more than tile coordinates.
    resources.map(r => r.kind === "style"
      ? { ...r, url: `${r.url}?lat=35.4` } : r),
    // One planned tile missing: never a partial "complete".
    resources.slice(0, -1),
    // A tile outside the confirmed plan.
    [...resources, { kind: "tile", id: "12/0/0",
      url: `${host}/planet/x/12/0/0.pbf` }],
    // No glyph resource.
    resources.filter(r => r.kind !== "glyph"),
    // Duplicate resource.
    [...resources, resources[0]],
  ];
  for (const list of cases) {
    const calls = [];
    const result = await fetchWith({
      resources: list, fetchImpl: okFetch(calls),
    });
    assert.equal(result.fetched, false);
    assert.equal(result.reason, "invalid-resources");
    assert.equal(calls.length, 0);
  }
});

test("offline vector fetch: failure yields no partial bundle, no retry", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    if (url.includes("/styles/")) {
      return { ok: false, status: 404, url,
        arrayBuffer: async () => new ArrayBuffer(0) };
    }
    const bytes = new TextEncoder().encode("x");
    return { ok: true, status: 200, url,
      arrayBuffer: async () => bytes.buffer };
  };
  const result = await fetchWith({ fetchImpl });
  assert.equal(result.fetched, false);
  assert.equal(result.reason, "fetch-failed");
  assert.equal(result.entries.length, 0);
  assert.equal(result.blobs.length, 0);
  // Each started URL was requested exactly once.
  assert.equal(new Set(calls).size, calls.length);
  assert.ok(result.session.tileFetchStarts <= plan.tileCount);
});

test("offline vector fetch: byte cap and concurrency cap hold", async () => {
  const capped = await fetchWith({ maxTotalBytes: 10 });
  assert.equal(capped.fetched, false);
  assert.equal(capped.reason, "byte-cap-exceeded");
  assert.equal(capped.entries.length, 0);
  assert.ok(capped.session.receivedBytes > 10);
  // The cap may only tighten, never raise past the adopted cap.
  const raised = await fetchWith({ maxTotalBytes: 50_000_001 });
  assert.equal(raised.fetched, false);
  assert.equal(raised.reason, "invalid-byte-cap");

  let active = 0;
  let peak = 0;
  const slowFetch = async (url) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active -= 1;
    const bytes = new TextEncoder().encode(`bytes:${url}`);
    return { ok: true, status: 200, url,
      arrayBuffer: async () => bytes.buffer };
  };
  const result = await fetchWith({ fetchImpl: slowFetch });
  assert.equal(result.fetched, true);
  assert.ok(peak <= 4);
  assert.equal(result.session.maxConcurrency, peak);
});
