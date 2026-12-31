import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { consumeOfflineVectorDeviceFontStoredBundle }
  from "../experiments/offline-map/offline-map-vector-device-font-render.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 14,
});
const encode = value => encoder.encode(JSON.stringify(value));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const savedAt = "2026-12-31T07:00:00.000Z";
const nowMs = Date.parse("2026-12-31T08:00:00.000Z");

function fixture() {
  const style = encode({
    version: 8,
    sources: { openmaptiles: { type: "vector", url: `${host}/planet`, minzoom: 0, maxzoom: 14 } },
    sprite: `${host}/sprites/ofm_f384/ofm`,
    glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
    layers: [
      { id: "background", type: "background" },
      { id: "label", type: "symbol", source: "openmaptiles",
        "source-layer": "place",
        layout: { "text-field": "{name:ja}",
          "text-font": ["Noto Sans Regular"], "icon-image": "shield" } },
    ],
  });
  const built = buildOfflineVectorDeviceFontResourceList({
    plan,
    styleBytes: style,
    tilejsonBytes: encode({
      tilejson: "3.0.0",
      tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
      attribution: "© OpenMapTiles Data from OpenStreetMap",
      minzoom: 0, maxzoom: 14,
    }),
  });
  assert.equal(built.built, true);
  const blobs = built.resources.map(resource => {
    let bytes;
    if (resource.kind === "style") bytes = style;
    else if (resource.id === "ofm.json") bytes = encode({
      shield: { width: 20, height: 20, x: 0, y: 0, pixelRatio: 1 } });
    else if (resource.id === "ofm@2x.json") bytes = encode({
      shield: { width: 40, height: 40, x: 0, y: 0, pixelRatio: 2 } });
    else bytes = encoder.encode(`synthetic-${resource.kind}-${resource.id}`);
    return { kind: resource.kind, id: resource.id, bytes };
  });
  const entries = blobs.map(blob => ({
    kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.byteLength, sha256: sha256(blob.bytes),
  }));
  const session = {
    tileFetchStarts: plan.tileCount,
    maxConcurrency: 4,
    receivedBytes: entries.reduce((sum, entry) => sum + entry.byteCount, 0),
  };
  const meta = {
    profileId: "device-font-6.23.1-v1",
    savedAt,
    resourceCount: blobs.length,
    totalBytes: session.receivedBytes,
  };
  return { resources: built.resources, blobs, entries, session, meta };
}

function consume(fx, blobs, adapter, extra = {}) {
  return consumeOfflineVectorDeviceFontStoredBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, nowMs,
    store: { async readSaved() { return { meta: fx.meta, blobs }; } },
    adapter, ...extra,
  });
}

test("device-font render: verified snapshot resolves locally, glyph-free", async () => {
  const fx = fixture();
  let seenPlan;
  const result = await consume(fx, fx.blobs, {
    renderLocal(renderPlan, resolveLocal) {
      seenPlan = renderPlan;
      assert.equal(renderPlan.networkRequired, false);
      assert.deepEqual(renderPlan.glyphKeys, []);
      assert.equal(renderPlan.spriteKeys.length, 4);
      assert.equal(renderPlan.tileKeys.length, plan.tileCount);
      const style = resolveLocal(renderPlan.styleKey);
      style[0] ^= 0xff; // mutation must not reach the snapshot
      assert.notEqual(resolveLocal(renderPlan.styleKey)[0], style[0]);
      for (const key of [...renderPlan.spriteKeys, ...renderPlan.tileKeys]) {
        assert.ok(resolveLocal(key).byteLength > 0);
      }
    },
  });
  assert.equal(result.consumed, true);
  assert.equal(result.readbackVerified, true);
  assert.equal(result.reason, null);
  assert.equal(result.resourceCount, fx.blobs.length);
  assert.equal(result.referencedKeys.length, fx.blobs.length);
  assert.equal(result.renderingVerified, false);
  assert.equal(result.networkRequests, null);
  assert.equal(Object.isFrozen(seenPlan), true);
});

test("device-font render: one flipped stored byte never reaches the adapter", async () => {
  // Counterexample: profile, count, and total all match; only
  // one stored tile byte differs, so no success may be shown.
  const fx = fixture();
  const blobs = fx.blobs.slice();
  const lastTile = blobs.findLastIndex(blob => blob.kind === "tile");
  const bytes = blobs[lastTile].bytes.slice();
  bytes[0] ^= 0xff;
  blobs[lastTile] = { ...blobs[lastTile], bytes };
  let called = false;
  const result = await consume(fx, blobs, {
    renderLocal() { called = true; },
  });
  assert.equal(called, false);
  assert.equal(result.consumed, false);
  assert.equal(result.readbackVerified, false);
  assert.equal(result.reason, "digest-mismatch");
});

test("device-font render: glyph or URL reach fails even when caught", async () => {
  const fx = fixture();
  for (const key of [
    "glyph:ofm/Noto Sans Regular/0-255",
    "https://tiles.openfreemap.org/fonts/Noto%20Sans%20Regular/0-255.pbf",
  ]) {
    const result = await consume(fx, fx.blobs, {
      renderLocal(renderPlan, resolveLocal) {
        resolveLocal(renderPlan.styleKey);
        try { resolveLocal(key); } catch { /* caught on purpose */ }
      },
    });
    assert.equal(result.consumed, false, key);
    assert.equal(result.readbackVerified, true, key);
    assert.equal(result.reason, "renderer-adapter-failed", key);
  }
});

test("device-font render: resolving nothing is not an offline connection", async () => {
  const fx = fixture();
  const result = await consume(fx, fx.blobs, { renderLocal() {} });
  assert.equal(result.consumed, false);
  assert.equal(result.readbackVerified, true);
  assert.equal(result.reason, "renderer-did-not-resolve-style");
});
