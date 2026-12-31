import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { fetchOfflineVectorResources } from "../experiments/offline-map/offline-map-vector-fetch.mjs";
import { buildOfflineVectorResourceList,
  buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { verifyOfflineVectorDeviceFontLedger }
  from "../experiments/offline-map/offline-map-vector-device-font-ledger.mjs";
import { verifyOfflineVectorLedger } from "../experiments/offline-map/offline-map-vector-ledger.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 13,
});
const destination = { provider: "OpenFreeMap", sends: "tile-coordinates" };
const confirmation = {
  radiusMeters: 1000, tileCount: plan.tileCount,
  estimatedBytes: 1_000_000, provider: "OpenFreeMap",
  planKey: JSON.stringify(plan),
};
const host = "https://tiles.openfreemap.org";
const manifest = buildOfflineVectorResourceList({
  plan,
  style: {
    version: 8, sources: { openmaptiles: { type: "vector", url: host + "/planet" } },
    sprite: host + "/sprites/ofm_f384/ofm",
    glyphs: host + "/fonts/{fontstack}/{range}.pbf",
    layers: [{ layout: { "text-font": ["Noto Sans Regular"] } }],
  },
  tilejson: { tiles: [host + "/planet/20261227_080001_pt/{z}/{x}/{y}.pbf"],
    attribution: "OpenMapTiles OpenStreetMap", maxzoom: 14 },
});
assert.equal(manifest.built, true);
const resources = manifest.resources;
const bodyOf = bytes => new ReadableStream({ start(controller) {
  if (bytes.length) controller.enqueue(bytes);
  controller.close();
}});
const okFetch = (calls) => async (url, init) => {
  calls.push({ url, init });
  const bytes = new TextEncoder().encode(`bytes:${url}`);
  return {
    ok: true, status: 200, url,
    body: bodyOf(bytes),
  };
};
const fetchWith = (extra = {}) => fetchOfflineVectorResources({
  plan, estimatedBytes: 1_000_000, destination, confirmation,
  resources, fetchImpl: okFetch([]), syntheticOnly: true, ...extra,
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
        body: bodyOf(new Uint8Array(0)) };
    }
    const bytes = new TextEncoder().encode("x");
    return { ok: true, status: 200, url,
      body: bodyOf(bytes) };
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
      body: bodyOf(bytes) };
  };
  const result = await fetchWith({ fetchImpl: slowFetch });
  assert.equal(result.fetched, true);
  assert.ok(peak <= 4);
  assert.equal(result.session.maxConcurrency, peak);
});

test("offline vector fetch: exact manifest and confirmation share one canonical snapshot", async () => {
  const other = planOfflineMapTiles({ lat: 35.44371, lon: 139.638,
    radiusMeters: 1000, minZoom: 12, maxZoom: 13 });
  assert.equal(other.tileCount, plan.tileCount);
  let reads = 0, current;
  const proxy = new Proxy({}, {
    ownKeys() { current = reads++ === 0 ? plan : other; return Reflect.ownKeys(current); },
    getOwnPropertyDescriptor(_, k) {
      const d = Object.getOwnPropertyDescriptor(current, k);
      return d && { ...d, configurable: true };
    },
  });
  const calls = [];
  assert.equal((await fetchWith({ plan: proxy, fetchImpl: okFetch(calls) })).fetched, true);
  assert.equal(reads, 1);
  assert.equal(calls.length, resources.length);
  for (const list of [
    [...resources],
    resources.map(r => r.kind === "glyph" ? { ...r, url: resources.find(r => r.kind === "tile").url } : r),
  ]) {
    const rejectedCalls = [];
    const result = await fetchWith({ resources: list, fetchImpl: okFetch(rejectedCalls) });
    assert.equal(result.reason, "invalid-resources");
    assert.equal(rejectedCalls.length, 0);
  }
  const notApproved = await fetchWith({ syntheticOnly: false, fetchImpl: okFetch([]) });
  assert.equal(notApproved.reason, "real-acquisition-unapproved");
});

test("offline vector fetch: no buffered fallback, exact response URL, shared cap and abort", async () => {
  let fallback = 0;
  const noStream = await fetchWith({ fetchImpl: async url => ({
    ok: true, status: 200, url, arrayBuffer() { fallback++; return new ArrayBuffer(1); },
  }) });
  assert.equal(noStream.fetched, false);
  assert.equal(fallback, 0);
  const wrong = await fetchWith({ fetchImpl: async url => ({
    ok: true, status: 200, url: resources.find(r => r.kind === "tile").url,
    body: bodyOf(new Uint8Array([1])),
  }) });
  assert.equal(wrong.reason, "fetch-failed");
  const signals = [], cancelCalls = [];
  let index = 0;
  const capped = await fetchWith({ maxTotalBytes: 3, fetchImpl: async (url, init) => {
    const i = index++;
    signals.push(init.signal);
    let reads = 0;
    return { ok: true, status: 200, url, body: { getReader() {
      return {
        read: async () => ++reads === 1
          ? { done: false, value: new Uint8Array([1, 2]) }
          : new Promise(() => {}),
        cancel: async () => { cancelCalls.push(i); },
        releaseLock() {},
      };
    } } };
  } });
  assert.equal(capped.reason, "byte-cap-exceeded");
  assert.equal(capped.blobs.length, 0);
  assert.ok(signals.length <= 4 && signals.every(s => s.aborted));
  assert.equal(new Set(cancelCalls).size, signals.length);
});

test("offline vector fetch: timeout aborts stalled transport and ignores late resolution", async () => {
  const signals = [], pending = [];
  let cancelled = 0;
  const result = await fetchWith({ timeoutMs: 20, fetchImpl: (url, init) => {
    signals.push(init.signal);
    return new Promise(resolve => pending.push(() => resolve({ ok: true, status: 200, url,
      body: { getReader: () => ({ cancel: async () => { cancelled++; } }) },
    })));
  } });
  assert.equal(result.reason, "fetch-timeout");
  assert.equal(result.blobs.length, 0);
  assert.equal(signals.length, 4);
  assert.ok(signals.every(s => s.aborted));
  const before = JSON.stringify(result);
  pending.forEach(resolve => resolve());
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(cancelled, 4);
  assert.equal(JSON.stringify(result), before);
});

test("offline vector fetch: digest rejection returns finite failure without partial ledger", async () => {
  const subtle = globalThis.crypto.subtle;
  const original = Object.getOwnPropertyDescriptor(subtle, "digest");
  Object.defineProperty(subtle, "digest", {
    configurable: true, value: async () => { throw Error("digest unavailable"); },
  });
  try {
    const failed = await fetchWith();
    assert.equal(failed.reason, "digest-unavailable");
    assert.deepEqual(failed.entries, []);
    assert.deepEqual(failed.blobs, []);
  } finally {
    if (original) Object.defineProperty(subtle, "digest", original);
    else delete subtle.digest;
  }
});


test("offline vector fetch: device-font manifest fetches with zero glyphs", async () => {
  const encode = value => new TextEncoder().encode(JSON.stringify(value));
  const built = buildOfflineVectorDeviceFontResourceList({
    plan,
    styleBytes: encode({
      version: 8,
      sources: { openmaptiles: { type: "vector", url: `${host}/planet`, minzoom: 0, maxzoom: 14 } },
      sprite: `${host}/sprites/ofm_f384/ofm`,
      glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
      layers: [{ id: "label", type: "symbol", source: "openmaptiles",
        "source-layer": "place",
        layout: { "text-field": "{name:ja}", "text-font": ["Noto Sans Regular"] } }],
    }),
    tilejsonBytes: encode({
      tilejson: "3.0.0",
      tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
      attribution: "© OpenMapTiles Data from OpenStreetMap",
      minzoom: 0, maxzoom: 14,
    }),
  });
  assert.equal(built.built, true);
  const calls = [];
  const result = await fetchWith({
    resources: built.resources, fetchImpl: okFetch(calls),
  });
  assert.equal(result.fetched, true);
  assert.equal(result.profileId, "device-font-6.23.1-v1");
  assert.equal(calls.length, built.resources.length);
  assert.equal(calls.some(c => c.url.includes("/fonts/")), false);
  assert.equal(result.entries.some(e => e.kind === "glyph"), false);
  assert.equal(result.session.tileFetchStarts, plan.tileCount);
  const ledger = verifyOfflineVectorDeviceFontLedger(
    plan, built.resources, result.entries, result.session);
  assert.equal(ledger.ledgerVerified, true);
  // Counterexamples: a glyph resource appended to, or a copied
  // (unbuilt) version of, the device-font manifest fetches nothing.
  for (const list of [
    [...built.resources, resources.find(r => r.kind === "glyph")],
    [...built.resources],
    built.resources.slice(0, -1),
  ]) {
    const rejectedCalls = [];
    const rejected = await fetchWith({
      resources: list, fetchImpl: okFetch(rejectedCalls),
    });
    assert.equal(rejected.fetched, false);
    assert.equal(rejected.reason, "invalid-resources");
    assert.equal(rejectedCalls.length, 0);
  }
});

test("offline vector fetch: direct real route and forged authority refuse all requests", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = okFetch(calls);
  try {
    for (const extra of [{}, { realAuthority: {} }, { syntheticOnly: "yes" }]) {
      const rejected = await fetchWith({ fetchImpl: undefined, syntheticOnly: false,
        realAcceptance: true, ...extra });
      assert.equal(rejected.fetched, false);
      assert.equal(rejected.realAcceptance, false);
      assert.equal(rejected.requestStarts, 0);
      assert.equal(calls.length, 0);
    }
  } finally { globalThis.fetch = original; }
});
