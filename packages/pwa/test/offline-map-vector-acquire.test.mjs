import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from
  "../experiments/offline-map/offline-map-plan.mjs";
import { acquireOfflineVectorBundle } from
  "../experiments/offline-map/offline-map-vector-acquire.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 13,
});
const destination = { provider: "OpenFreeMap", sends: "tile-coordinates" };
const confirmation = {
  radiusMeters: 1000, tileCount: plan.tileCount,
  estimatedBytes: 1_000_000, provider: "OpenFreeMap", planKey: JSON.stringify(plan),
};

const providerStyle = (extra = {}) => ({
  version: 8,
  name: "Liberty",
  sources: {
    openmaptiles: { type: "vector", url: `${host}/planet`, maxzoom: 14 },
  },
  sprite: `${host}/sprites/ofm_f384/ofm`,
  glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
  layers: [
    { id: "background", type: "background" },
    { id: "place", type: "symbol", source: "openmaptiles",
      layout: { "text-field": "{name:ja}",
        "text-font": ["Noto Sans Regular"], "icon-image": "park" } },
  ],
  ...extra,
});
const tilejson = {
  tilejson: "3.0.0",
  tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
  attribution: "© OpenMapTiles Data from OpenStreetMap",
  minzoom: 0, maxzoom: 14,
};

// Injected provider: serves style, TileJSON, sprite, glyph
// and tile bytes by URL shape; never touches the network.
function providerFetch(calls, overrides = {}) {
  const styleBytes = encoder.encode(
    JSON.stringify(overrides.style ?? providerStyle(), null, 2));
  let styleRequests = 0;
  return async (url, init) => {
    calls.push({ url, init });
    const respond = bytes => ({
      ok: true, status: 200, url,
      headers: { get: name => name === "access-control-allow-origin" &&
        overrides.acao !== false ? "*" : null },
      body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
    });
    if (url === `${host}/styles/liberty`) {
      styleRequests += 1;
      if (overrides.changedStyle && styleRequests > 1) {
        return respond(encoder.encode(JSON.stringify(
          providerStyle({ name: "Changed" }), null, 2)));
      }
      return respond(styleBytes);
    }
    if (url === `${host}/planet`) {
      return respond(encoder.encode(JSON.stringify(
        overrides.tilejson ?? tilejson)));
    }
    if (url.endsWith("/ofm.json") || url.endsWith("/ofm@2x.json")) {
      return respond(encoder.encode(
        JSON.stringify({ park: { width: 24, height: 24, x: 0, y: 0,
          pixelRatio: 1 } }, null, 2)));
    }
    if (overrides.failTile && /\/\d+\/\d+\/\d+\.pbf$/.test(url) &&
        url.includes("/planet/")) {
      return { ok: false, status: 404, url,
        body: null };
    }
    return respond(encoder.encode(`bytes:${url}`));
  };
}
const acquireWith = (extra = {}) => acquireOfflineVectorBundle({
  plan, estimatedBytes: 1_000_000, destination, confirmation,
  fetchImpl: providerFetch([]), syntheticOnly: true, ...extra,
});

test("offline vector acquire: confirmed plan acquires a verified bundle", async () => {
  const calls = [];
  const result = await acquireWith({ fetchImpl: providerFetch(calls) });
  assert.equal(result.acquired, true, result.reason + " @ " + result.stage);
  assert.equal(result.reason, null);
  assert.equal(result.bundleVerified, true);
  // Style + TileJSON first, then the enumerated resources
  // (style again, 4 sprite files, 85 glyph blocks, tiles).
  assert.equal(result.preliminaryRequests, 2);
  assert.equal(result.resourceRequests, 1 + 4 + 85 + plan.tileCount);
  assert.equal(calls.length, 2 + result.resourceRequests);
  assert.equal(calls[0].url, `${host}/styles/liberty`);
  assert.equal(calls[1].url, `${host}/planet`);
  assert.ok(calls.every(c => c.url.startsWith(`${host}/`)));
  assert.ok(calls.every(c => c.init.credentials === "omit" &&
    c.init.referrerPolicy === "origin" &&
    c.init.redirect === "error"));
  assert.deepEqual(result.fontstacks, ["Noto Sans Regular"]);
  assert.equal(result.sourceMaxZoom, 14);
  assert.equal(result.session.tileFetchStarts, plan.tileCount);
  assert.ok(result.session.maxConcurrency >= 1);
  assert.ok(result.session.maxConcurrency <= 4);
  // Received bytes count the preliminary documents too, so
  // they exceed the stored (localized) total.
  const stored = result.entries.reduce((sum, e) => sum + e.byteCount, 0);
  assert.equal(result.totalBytes, stored);
  assert.ok(result.session.receivedBytes > stored);
  assert.equal(result.entries.length, result.resourceRequests);
  for (const entry of result.entries) {
    const blob = result.blobs.find(
      b => b.kind === entry.kind && b.id === entry.id);
    assert.equal(entry.byteCount, blob.bytes.length);
    assert.equal(entry.sha256, sha(blob.bytes));
  }
  const ids = result.entries.map(e => `${e.kind}:${e.id}`);
  assert.ok(ids.includes("sprite:sprite:ofm"));
  assert.ok(ids.includes(
    "glyph:glyph:ofm/Noto Sans Regular/12288-12543"));
  assert.match(result.attribution, /OpenFreeMap/);
  assert.match(result.attribution, /OpenMapTiles/);
  assert.match(result.attribution, /OpenStreetMap/);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
});

test("offline vector acquire: unconfirmed plan starts no request", async () => {
  // Counterexample: break only the confirmation; nothing
  // may be fetched, not even the preliminary style.
  const calls = [];
  const result = await acquireWith({
    confirmation: null, fetchImpl: providerFetch(calls),
  });
  assert.equal(result.acquired, false);
  assert.equal(result.reason, "not-confirmed");
  assert.equal(result.stage, "confirmation");
  assert.equal(calls.length, 0);
  assert.equal(result.entries.length, 0);
  assert.equal(result.blobs.length, 0);
});

test("offline vector acquire: plan past source zoom fetches no tile", async () => {
  const deepPlan = planOfflineMapTiles({
    lat: 35.4437, lon: 139.638, radiusMeters: 1000,
    minZoom: 12, maxZoom: 15,
  });
  const calls = [];
  const result = await acquireWith({
    plan: deepPlan,
    confirmation: { ...confirmation, tileCount: deepPlan.tileCount, planKey: JSON.stringify(deepPlan) },
    fetchImpl: providerFetch(calls),
  });
  assert.equal(result.acquired, false);
  assert.equal(result.reason, "plan-zoom-exceeds-source");
  assert.equal(result.stage, "resources");
  assert.equal(calls.length, 2);
  assert.equal(result.session.tileFetchStarts, 0);
  assert.equal(result.entries.length, 0);
});

test("offline vector acquire: style changed mid-acquisition fails closed", async () => {
  // Counterexample: the stored style differs from the style
  // the resource list was enumerated from.
  const result = await acquireWith({
    fetchImpl: providerFetch([], { changedStyle: true }),
  });
  assert.equal(result.acquired, false);
  assert.equal(result.reason, "style-changed");
  assert.equal(result.stage, "fetch");
  assert.equal(result.entries.length, 0);
  assert.equal(result.blobs.length, 0);
  assert.equal(result.session.tileFetchStarts, plan.tileCount);
});

test("offline vector acquire: one missing tile acquires nothing", async () => {
  const result = await acquireWith({
    fetchImpl: providerFetch([], { failTile: true }),
  });
  assert.equal(result.acquired, false);
  assert.equal(result.reason, "fetch-failed");
  assert.equal(result.stage, "fetch");
  assert.equal(result.entries.length, 0);
  assert.equal(result.blobs.length, 0);
  assert.ok(result.session.receivedBytes > 0);
});

test("offline vector acquire: style without Japanese labels never acquires", async () => {
  // Counterexample: fetching and localization succeed, but
  // the bundle gate rejects a style with no name:ja layer,
  // so the result must not report success.
  const style = providerStyle({
    layers: [
      { id: "background", type: "background" },
      { id: "place", type: "symbol", source: "openmaptiles",
        layout: { "text-field": ["get", "name"],
          "text-font": ["Noto Sans Regular"], "icon-image": "park" } },
    ],
  });
  const result = await acquireWith({
    fetchImpl: providerFetch([], { style }),
  });
  assert.equal(result.acquired, false);
  assert.equal(result.stage, "verify");
  assert.equal(result.bundleVerified, false);
  assert.equal(result.entries.length, 0);
  assert.equal(result.blobs.length, 0);
});

test("synthetic acquire: denied platform or unapproved fetch never invokes", async () => {
  const calls = [];
  assert.equal((await acquireWith({ syntheticOnly: false, fetchImpl: providerFetch(calls) })).reason,
    "real-acquisition-unapproved");
  assert.equal(calls.length, 0);
  assert.equal((await acquireWith({ fetchImpl: globalThis.fetch })).reason, "real-acquisition-unapproved");
});

test("synthetic acquire: strict preliminary style/TileJSON path and JSON", async () => {
  for (const style of [providerStyle({ imports: [{ id: "foreign", url: "/outside" }] }),
    providerStyle({ sources: { openmaptiles: { type: "vector", url: `${host}/fonts/foreign` } } })]) {
    const calls = [];
    const r = await acquireWith({ fetchImpl: providerFetch(calls, { style }) });
    assert.equal(r.acquired, false); assert.equal(r.stage, "style"); assert.equal(calls.length, 1);
  }
  let calls = [];
  const original = providerFetch(calls);
  const duplicate = await acquireWith({ fetchImpl: async (url, init) => {
    const r = await original(url, init);
    if (url.endsWith("/styles/liberty")) {
      const bytes = encoder.encode('{"version":8,"ver\\u0073ion":8}');
      return { ...r, body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
    }
    return r;
  } });
  assert.equal(duplicate.acquired, false); assert.equal(calls.length, 1);
  calls = [];
  const wrong = await acquireWith({ fetchImpl: providerFetch(calls, {
    tilejson: { ...tilejson, tiles: [`${host}/fonts/{z}/{x}/{y}.pbf`] },
  }) });
  assert.equal(wrong.acquired, false); assert.equal(wrong.stage, "tilejson"); assert.equal(calls.length, 2);
});

test("synthetic acquire: preliminary stream cap and timeout abort without arrayBuffer", async () => {
  let signal, canceled = 0, started = 0;
  const r = await acquireWith({ maxTotalBytes: 4, fetchImpl: async (url, init) => {
    signal = init.signal; started++;
    return { ok: true, status: 200, url,
      arrayBuffer() { assert.fail("unbounded arrayBuffer"); },
      body: { getReader: () => ({ async read() { return { done: false, value: new Uint8Array(5) }; },
        cancel() { canceled++; }, releaseLock() {} }) } };
  } });
  assert.equal(r.reason, "byte-cap-exceeded"); assert.equal(r.stage, "style");
  assert.equal(r.session.receivedBytes, 5); assert.equal(started, 1); assert.equal(canceled, 1); assert.equal(signal.aborted, true);
  // A deferred preliminary body must not start TileJSON or resource fetches.
  started = 0; canceled = 0;
  const timed = await acquireWith({ timeoutMs: 20, fetchImpl: async (url, init) => {
    started++; signal = init.signal;
    return { ok: true, status: 200, url, body: { getReader: () => ({
      read() { return new Promise(() => {}); }, cancel() { canceled++; }, releaseLock() {},
    }) } };
  } });
  assert.equal(timed.reason, "fetch-timeout"); assert.equal(started, 1); assert.equal(canceled, 1); assert.equal(signal.aborted, true);
});

test("synthetic acquire: caller plan/confirmation mutation cannot change approved tile enumeration", async () => {
  const mutable = structuredClone(plan), approval = { ...confirmation };
  const another = planOfflineMapTiles({ lat: 34, lon: 135, radiusMeters: 1000, minZoom: 12, maxZoom: 13 });
  const calls = [], mock = providerFetch(calls);
  const r = await acquireWith({ plan: mutable, confirmation: approval, fetchImpl: async (url, init) => {
    Object.assign(mutable, structuredClone(another)); approval.planKey = JSON.stringify(another);
    return mock(url, init);
  } });
  assert.equal(r.acquired, true, r.reason);
  assert.deepEqual(r.entries.filter(e => e.kind === "tile").map(e => e.id).sort(),
    plan.tiles.map(t => `${t.z}/${t.x}/${t.y}`).sort());
});

test("synthetic acquire: preliminary documents consume the aggregate body budget", async () => {
  const calls = [], cap = encoder.encode(JSON.stringify(providerStyle(), null, 2)).length +
    encoder.encode(JSON.stringify(tilejson)).length;
  const r = await acquireWith({ maxTotalBytes: cap, fetchImpl: providerFetch(calls) });
  assert.equal(r.reason, "byte-cap-exceeded"); assert.equal(r.stage, "fetch");
  assert.equal(r.session.receivedBytes, cap); assert.equal(calls.length, 2);
});

test("synthetic acquire: monotonic deadline cannot starve behind immediately resolved mock requests", async t => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const calls = [], mock = providerFetch(calls);
  const r = await acquireWith({ timeoutMs: 80, fetchImpl: async (url, init) => {
    const response = await mock(url, init);
    if (calls.length > 2) clock += 3;
    return response;
  } });
  assert.equal(r.acquired, false); assert.equal(r.reason, "fetch-timeout");
  assert.equal(r.entries.length, 0); assert.equal(r.blobs.length, 0);
  assert.equal(r.preliminaryRequests, 2);
  assert.equal(r.resourceRequests, calls.length - r.preliminaryRequests);
  assert.ok(r.resourceRequests < 1 + 4 + 85 + plan.tileCount);
  assert.ok(calls.slice(2).every(c => c.init.signal.aborted));
});

test("synthetic acquire: preliminary done observed after deadline does not authorize next request", async t => {
  let clock = 0, calls = 0, reads = 0, canceled = 0;
  t.mock.method(performance, "now", () => clock);
  const bytes = encoder.encode(JSON.stringify(providerStyle()));
  const r = await acquireWith({ timeoutMs: 80, fetchImpl: async url => {
    calls++;
    return { ok: true, status: 200, url, body: { getReader: () => ({
      async read() {
        if (++reads === 1) return { done: false, value: bytes };
        clock = 80; return { done: true };
      }, cancel() { canceled++; }, releaseLock() {},
    }) } };
  } });
  assert.equal(r.reason, "fetch-timeout"); assert.equal(r.stage, "style");
  assert.equal(calls, 1); assert.equal(r.preliminaryRequests, 1); assert.equal(canceled, 1);
});

test("synthetic acquire: stored resource hashing cannot return a successful late result", async t => {
  let clock = 0, hashes = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.method(globalThis.crypto.subtle, "digest", async () => {
    hashes++; clock = 80; return new ArrayBuffer(32);
  });
  const calls = [];
  const r = await acquireWith({ timeoutMs: 80, fetchImpl: providerFetch(calls) });
  assert.equal(r.reason, "fetch-timeout"); assert.equal(r.acquired, false);
  assert.equal(hashes, 1); assert.equal(r.resourceRequests, calls.length - 2);
  assert.equal(r.entries.length, 0); assert.equal(r.blobs.length, 0);
});

test("synthetic acquire: early manifest failure reports actual invocations not planned requests", async () => {
  const calls = [], mock = providerFetch(calls);
  const r = await acquireWith({ fetchImpl: async (url, init) => {
    const pending = mock(url, init);
    const firstResource = calls.length === 3;
    const response = await pending;
    return firstResource ? { ok: false, status: 404, url } : response;
  } });
  assert.equal(r.acquired, false); assert.equal(r.stage, "fetch");
  assert.equal(r.resourceRequests, calls.length - 2);
  assert.ok(r.resourceRequests >= 1 && r.resourceRequests <= 4);
});

// Synthetic sample of the expanded provider form reviewed in slice 36.
const providerTileJson = {
  ...tilejson,
  attribution: '<a href="https://openfreemap.org" target="_blank">' +
    'OpenFreeMap</a> <a href="https://www.openmaptiles.org/">' +
    '&copy; OpenMapTiles</a> Data from ' +
    '<a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  bounds: [-180, -85.05113, 180, 85.05113],
  center: [0, 0, 1],
  name: "OpenFreeMap",
  description: "https://openfreemap.org",
  version: "3.16.0",
  vector_layers: [
    { id: "place", fields: { name: "String", "name:ja": "String" },
      minzoom: 0, maxzoom: 14 },
    { id: "water", fields: {}, minzoom: 0, maxzoom: 14 },
  ],
};

test("offline vector acquire: reviewed provider TileJSON shape passes", async () => {
  const calls = [];
  const result = await acquireWith({
    fetchImpl: providerFetch(calls, { tilejson: providerTileJson }) });
  assert.equal(result.acquired, true, result.reason + " @ " + result.stage);
  assert.equal(result.bundleVerified, true);
  // The HTML attribution is never returned; the constant one is.
  assert.equal(result.attribution,
    "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors");
});

test("offline vector acquire: TileJSON deviations fail before resources", async () => {
  const deviations = [
    { ...tilejson, unexpected: true },
    { ...tilejson, tiles: [`${host}/planet/other/{z}/{x}/{y}.pbf`] },
    { ...tilejson, attribution: "© OpenMapTiles only" },
    { ...tilejson, attribution: "notOpenMapTilesX notOpenStreetMapX" },
    { ...providerTileJson, attribution: "<!-- OpenMapTiles OpenStreetMap -->" },
    { ...providerTileJson, attribution: providerTileJson.attribution.replace("https://www.openstreetmap.org/copyright", "https://example.invalid/copyright") },
    { ...providerTileJson, attribution: providerTileJson.attribution.replace(/^<a[^>]+>OpenFreeMap<\/a> /, "") },
    { ...providerTileJson, attribution: providerTileJson.attribution + "\n" },
    { ...providerTileJson, bounds: [0, 0, 1, 1] },
    { ...providerTileJson, bounds: undefined },
    { ...providerTileJson, center: [0, 89, 1] },
    { ...providerTileJson, version: undefined },
    { ...providerTileJson, vector_layers: [{ id: "place" }] },
    { ...providerTileJson, vector_layers: [
      { id: "place", fields: {} }, { id: "place", fields: { name: "String" } }] },
    { ...tilejson, bounds: [180, -85, -180, 85] },
    { ...tilejson, center: [0, 91, 1] },
    { ...tilejson, vector_layers: [{ id: "a/b" }] },
    { ...tilejson, vector_layers: [] },
    { ...tilejson, maxzoom: 15 },
  ];
  for (const bad of deviations) {
    const calls = [];
    const result = await acquireWith({
      fetchImpl: providerFetch(calls, { tilejson: bad }) });
    assert.equal(result.acquired, false);
    assert.equal(result.reason, "invalid-tilejson");
    assert.equal(result.stage, "tilejson");
    // Only the preliminary style and TileJSON were requested.
    assert.equal(calls.length, 2);
    assert.equal(result.resourceRequests, 0);
  }
});

test("offline vector acquire: nil layer in reviewed raster style fails before other requests", async () => {
  const style = providerStyle();
  style.sources.ne2_shaded = { type: "raster", tileSize: 256, maxzoom: 6,
    tiles: [host + "/natural_earth/ne2sr/{z}/{x}/{y}.png"] };
  style.layers.push({ id: "natural_earth", type: "raster", source: "ne2_shaded",
    maxzoom: 7, paint: { "raster-opacity": 0.5 } }, null);
  const calls = [];
  const result = await acquireWith({ fetchImpl: providerFetch(calls, { style }) });
  assert.equal(result.acquired, false);
  assert.equal(result.reason, "invalid-style");
  assert.equal(result.stage, "style");
  assert.equal(result.preliminaryRequests, 1);
  assert.equal(result.resourceRequests, 0);
  assert.deepEqual(calls.map(c => c.url), [host + "/styles/liberty"]);
  assert.deepEqual(result.blobs, []);
});

test("offline vector acquire: device-font profile acquires with zero glyphs", async () => {
  const calls = [];
  const base = providerFetch(calls);
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/ofm.json") || url.endsWith("/ofm@2x.json")) {
      calls.push({ url, init });
      const ratio = url.endsWith("@2x.json") ? 2 : 1;
      const bytes = encoder.encode(JSON.stringify({
        park: { width: 24 * ratio, height: 24 * ratio, x: 0, y: 0, pixelRatio: ratio },
      }));
      return { ok: true, status: 200, url,
        body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
    }
    return base(url, init);
  };
  const result = await acquireWith({
    profileId: "device-font-6.23.1-v1", fetchImpl,
  });
  assert.equal(result.acquired, true, result.reason + " @ " + result.stage);
  assert.equal(result.profileId, "device-font-6.23.1-v1");
  assert.equal(result.spriteVerified, true);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.resourceRequests, 1 + 4 + plan.tileCount);
  assert.equal(calls.some(c => c.url.includes("/fonts/")), false);
  assert.equal(result.entries.some(e => e.kind === "glyph"), false);
  assert.equal(result.entries.length, result.resourceRequests);
  // Counterexample: an unknown profile starts no request at all.
  const rejectedCalls = [];
  const rejected = await acquireWith({
    profileId: "device-font-unknown", fetchImpl: providerFetch(rejectedCalls),
  });
  assert.equal(rejected.acquired, false);
  assert.equal(rejected.reason, "invalid-profile");
  assert.equal(rejectedCalls.length, 0);
});

test("offline vector acquire: direct real calls cannot obtain integrated authority", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = providerFetch(calls);
  try {
    for (const extra of [{}, { realAuthority: {} }, { syntheticOnly: true },
      { syntheticOnly: "yes" }, { fetchImpl: providerFetch(calls) },
      { profileId: undefined }]) {
      const rejected = await acquireOfflineVectorBundle({
        plan, estimatedBytes: 1_000_000, destination, confirmation,
        profileId: "device-font-6.23.1-v1", realAcceptance: true, ...extra,
      });
      assert.equal(rejected.acquired, false);
      assert.equal(rejected.realAcceptance, false);
      assert.equal(rejected.stage, "confirmation");
      assert.equal(rejected.entries.length, 0);
      assert.equal(calls.length, 0);
    }
  } finally { globalThis.fetch = original; }
});

test("offline vector acquire: storage-only scope classifies dynamic icons", async () => {
  const style = providerStyle();
  style.layers.push(
    { id: "poi", type: "symbol", source: "openmaptiles",
      layout: { "icon-image": ["match", ["get", "subclass"],
        ["florist", "furniture"], ["get", "subclass"], ["get", "class"]] } },
    { id: "wetland", type: "fill", source: "openmaptiles",
      paint: { "fill-pattern": "park" } });
  const calls = [];
  const base = providerFetch(calls, { style });
  const fetchImpl = async (url, init) => {
    if (url.endsWith("/ofm.json") || url.endsWith("/ofm@2x.json")) {
      calls.push({ url, init });
      const ratio = url.endsWith("@2x.json") ? 2 : 1;
      const bytes = encoder.encode(JSON.stringify({
        park: { width: 24 * ratio, height: 24 * ratio, x: 0, y: 0,
          pixelRatio: ratio },
        florist: { width: 24 * ratio, height: 24 * ratio,
          x: 24 * ratio, y: 0, pixelRatio: ratio },
        furniture: { width: 24 * ratio, height: 24 * ratio,
          x: 48 * ratio, y: 0, pixelRatio: ratio },
      }));
      return { ok: true, status: 200, url,
        body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }) };
    }
    return base(url, init);
  };
  const result = await acquireWith({
    profileId: "device-font-6.23.1-v1", fetchImpl,
    storageScope: "storage-only-v1",
  });
  assert.equal(result.acquired, true, result.reason + " @ " + result.stage);
  assert.equal(result.storageOnlyAcquired, true);
  assert.equal(result.storageOnlySpriteVerified, true);
  assert.equal(result.scope, "storage-only-v1");
  assert.equal(result.spriteVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.iconReferenceCoverageVerified, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.entries.some(e => e.kind === "glyph"), false);

  // Without the scope the same style fails the strict gate;
  // an unknown scope or scope without the profile starts
  // no request at all.
  const strict = await acquireWith({
    profileId: "device-font-6.23.1-v1", fetchImpl,
  });
  assert.equal(strict.acquired, false);
  assert.equal(strict.reason, "unhandled-icon-reference");
  for (const extra of [
    { profileId: "device-font-6.23.1-v1", storageScope: "storage-only-v2" },
    { storageScope: "storage-only-v1" },
  ]) {
    const rejectedCalls = [];
    const rejected = await acquireWith({
      fetchImpl: providerFetch(rejectedCalls), ...extra });
    assert.equal(rejected.acquired, false);
    assert.equal(rejected.reason, "invalid-storage-scope");
    assert.equal(rejected.stage, "confirmation");
    assert.equal(rejectedCalls.length, 0);
  }
});
