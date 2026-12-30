import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from
  "../experiments/offline-map/offline-map-plan.mjs";
import { acquireAndStoreOfflineVectorBundle } from
  "../experiments/offline-map/offline-map-vector-acceptance.mjs";

import { createOfflineVectorFixtureBackend, createOfflineVectorIndexedDbStore } from
  "../experiments/offline-map/offline-map-vector-idb.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 13,
});
const destination = { provider: "OpenFreeMap", sends: "tile-coordinates" };
const confirmation = {
  radiusMeters: 1000, tileCount: plan.tileCount,
  estimatedBytes: 1_000_000, provider: "OpenFreeMap", planKey: JSON.stringify(plan),
};
const savedAt = "2026-12-30T02:00:00.000Z";
const nowMs = Date.parse("2026-12-30T03:00:00Z");

const style = {
  version: 8,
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
};
const tilejson = {
  tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
  attribution: "© OpenMapTiles Data from OpenStreetMap",
  minzoom: 0, maxzoom: 14,
};
function providerFetch(styleDocument = style) {
  return async url => {
    const respond = bytes => ({
      ok: true, status: 200, url,
      body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
    });
    if (url === `${host}/styles/liberty`) {
      return respond(encoder.encode(JSON.stringify(styleDocument, null, 2)));
    }
    if (url === `${host}/planet`) {
      return respond(encoder.encode(JSON.stringify(tilejson)));
    }
    if (url.endsWith("/ofm.json") || url.endsWith("/ofm@2x.json")) {
      return respond(encoder.encode(JSON.stringify({
        park: { width: 24, height: 24, x: 0, y: 0, pixelRatio: 1 },
      }, null, 2)));
    }
    return respond(encoder.encode(`bytes:${url}`));
  };
}

function fixtureStore(fault) {
  const backend = createOfflineVectorFixtureBackend();
  if (fault) backend.failOnce(fault);
  return createOfflineVectorIndexedDbStore({ fixtureBackend: backend });
}
const runWith = (extra = {}) => acquireAndStoreOfflineVectorBundle({
  plan, estimatedBytes: 1_000_000, destination, confirmation,
  fetchImpl: providerFetch(), store: fixtureStore(), syntheticOnly: true,
  savedAt, nowMs, ...extra,
});

test("offline vector acceptance: acquire, store, read back, evidence", async () => {
  const store = fixtureStore();
  const result = await runWith({ store });
  assert.equal(result.stored, true, result.reason);
  assert.equal(result.inventoryVerified, true);
  assert.equal(result.renderingVerified, false);
  const e = result.evidence;
  assert.equal(e.radiusMeters, 1000);
  assert.equal(e.tileCount, plan.tileCount);
  assert.equal(e.resourceCount, 1 + 4 + 85 + plan.tileCount);
  assert.equal(e.tileFetchStarts, plan.tileCount);
  assert.ok(e.receivedBytes > e.storedBytes);
  assert.equal(e.fontstackCount, 1);
  assert.equal(Object.hasOwn(e, "fontstacks"), false);
  assert.equal(e.sourceMaxZoom, 14);
  assert.equal(e.savedAt, savedAt);
  assert.match(e.attribution, /OpenFreeMap/);
  assert.match(e.attribution, /OpenStreetMap/);
  assert.ok(await store.readSaved());
  assert.equal(Object.hasOwn(e, "center"), false);
  assert.equal(Object.hasOwn(e, "bounds"), false);
});

test("offline vector acceptance: unconfirmed never touches the store", async () => {
  const store = fixtureStore();
  const result = await runWith({ store, confirmation: null });
  assert.equal(result.stored, false);
  assert.equal(result.reason, "not-confirmed");
  assert.equal(await store.readSaved(), null);
  assert.equal(result.evidence, null);
});

test("offline vector acceptance: commit failure is not stored", async () => {
  // Counterexample: acquisition succeeds but commit throws;
  // the flow must not report stored.
  const store = fixtureStore("commit");
  const result = await runWith({ store });
  assert.equal(result.stored, false);
  assert.equal(result.stage, "save");
  assert.equal(result.reason, "save-failed");
  assert.equal(result.errorName, "OfflineVectorOutcomeUnknownError");
  assert.ok(result.evidence);
  assert.equal(result.inventoryVerified, false);
});

test("offline vector acceptance: corrupted read-back is not stored", async () => {
  // Counterexample: bytes were committed but read back
  // altered; success must not be reported.
  const store = fixtureStore("read-bytes");
  const result = await runWith({ store });
  assert.equal(result.stored, false);
  assert.equal(result.stage, "read-back");
  assert.equal(result.inventoryVerified, false);
  assert.ok(result.evidence);
});

test("synthetic acceptance: fixed canonical plan and full-flow lease across handles", async () => {
  const fixtureBackend = createOfflineVectorFixtureBackend();
  const a = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const b = createOfflineVectorIndexedDbStore({ fixtureBackend });
  const mutable = structuredClone(plan), approval = { ...confirmation };
  const other = planOfflineMapTiles({ lat: 34, lon: 135, radiusMeters: 1000, minZoom: 12, maxZoom: 13 });
  const mock = providerFetch(); let interposed = false;
  const r = await runWith({ plan: mutable, confirmation: approval, store: a, fetchImpl: async url => {
    if (!interposed) {
      interposed = true;
      await assert.rejects(b.deleteSaved(), /busy/);
      await assert.rejects(a.writeResource("tile", "12/1/2", Uint8Array.of(1)), /busy/);
      Object.assign(mutable, structuredClone(other)); approval.planKey = JSON.stringify(other);
    }
    return mock(url);
  } });
  assert.equal(r.stored, true, r.reason); assert.equal(interposed, true);
  assert.equal(Object.hasOwn(r.evidence, "center"), false);
  const read = await b.readSaved();
  assert.deepEqual(read.blobs.filter(x => x.kind === "tile").map(x => x.id).sort(),
    plan.tiles.map(t => `${t.z}/${t.x}/${t.y}`).sort());
});


test("synthetic acceptance: provider-controlled fontstack text never reaches evidence", async () => {
  const altered = structuredClone(style);
  const raw = "Noto Sans 35.1000 139.2000";
  altered.layers[1].layout["text-font"] = [raw];
  const r = await runWith({ fetchImpl: providerFetch(altered) });
  assert.equal(r.stored, true, r.reason);
  assert.equal(r.evidence.fontstackCount, 1);
  assert.equal(Object.hasOwn(r.evidence, "fontstacks"), false);
  assert.equal(JSON.stringify(r.evidence).includes(raw), false);
});
