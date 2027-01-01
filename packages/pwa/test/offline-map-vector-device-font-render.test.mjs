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
  let seenPlan, reads = 0;
  const sourceBytes = fx.blobs.find(blob => blob.kind === "style").bytes;
  const rawDigest = sha256(sourceBytes);
  const result = await consume(fx, fx.blobs, {
    renderLocal(renderPlan, resolveLocal) {
      seenPlan = renderPlan;
      assert.equal(renderPlan.networkRequired, false);
      assert.deepEqual(renderPlan.glyphKeys, []);
      assert.equal(renderPlan.spriteKeys.length, 4);
      assert.equal(renderPlan.tileKeys.length, plan.tileCount);
      const style = resolveLocal(renderPlan.styleKey);
      const local = JSON.parse(new TextDecoder().decode(style));
      assert.notEqual(sha256(style), rawDigest);
      assert.equal(Object.hasOwn(local, "glyphs"), false);
      assert.equal(Object.hasOwn(local, "font-faces"), false);
      assert.equal(Object.hasOwn(local.sources.openmaptiles, "url"), false);
      assert.deepEqual(local.sources.openmaptiles.tiles, ["{z}/{x}/{y}"]);
      assert.equal(local.sources.openmaptiles.minzoom, 0);
      assert.equal(local.sources.openmaptiles.maxzoom, 14);
      assert.equal(local.sprite, "sprite:ofm");
      assert.equal(local.layers[1].layout["text-field"], "{name:ja}");
      assert.deepEqual(local.layers[1].layout["text-font"],
        ["Noto Sans CJK JP", "Hiragino Sans", "sans-serif"]);
      assert.equal(JSON.stringify(local).includes(host), false);
      assert.deepEqual(renderPlan.renderOptions, { localIdeographFontFamily: false });
      assert.equal(Object.isFrozen(renderPlan.renderOptions), true);
      style[0] ^= 0xff; // mutation must not reach the snapshot
      assert.notEqual(resolveLocal(renderPlan.styleKey)[0], style[0]);
      for (const key of [...renderPlan.spriteKeys, ...renderPlan.tileKeys]) {
        assert.ok(resolveLocal(key).byteLength > 0);
      }
    },
  }, { store: { async readSaved() {
    reads += 1;
    return { meta: fx.meta, blobs: fx.blobs };
  } } });
  assert.equal(reads, 1);
  assert.equal(sha256(sourceBytes), rawDigest);
  assert.equal(result.totalBytes, fx.meta.totalBytes);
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
    "tile:0/0/0", // valid grammar, but not in the verified plan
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

test("device-font render: invalid source with matching raw digest never reaches adapter", async () => {
  const fx = fixture();
  const index = fx.blobs.findIndex(blob => blob.kind === "style");
  const source = JSON.parse(new TextDecoder().decode(fx.blobs[index].bytes));
  source.sources.openmaptiles.url = "https://outside.invalid/tiles";
  const bytes = encode(source);
  const change = bytes.length - fx.entries[index].byteCount;
  fx.blobs[index] = { ...fx.blobs[index], bytes };
  fx.entries[index] = { ...fx.entries[index],
    byteCount: bytes.length, sha256: sha256(bytes) };
  fx.session.receivedBytes += change;
  fx.meta.totalBytes += change;
  let called = false;
  const result = await consume(fx, fx.blobs, { renderLocal() { called = true; } });
  assert.equal(result.consumed, false);
  assert.equal(result.readbackVerified, false);
  assert.equal(called, false);
});

test("device-font render: excess reads fail closed even if caught", async () => {
  const fx = fixture();
  const result = await consume(fx, fx.blobs, {
    renderLocal(renderPlan, resolveLocal) {
      const limit = fx.blobs.length * 4;
      for (let i = 0; i < limit; ++i) resolveLocal(renderPlan.styleKey);
      assert.throws(() => resolveLocal(renderPlan.styleKey));
    },
  });
  assert.equal(result.consumed, false);
  assert.equal(result.reason, "renderer-adapter-failed");
});

test("device-font render: resolver closes on completion and timeout", async () => {
  const fx = fixture();
  let after;
  const result = await consume(fx, fx.blobs, {
    renderLocal(renderPlan, resolveLocal) {
      resolveLocal(renderPlan.styleKey);
      after = () => resolveLocal(renderPlan.styleKey);
    },
  });
  assert.equal(result.consumed, true);
  assert.throws(after);

  let late, settle;
  const timed = await consume(fx, fx.blobs, {
    renderLocal(renderPlan, resolveLocal) {
      resolveLocal(renderPlan.styleKey);
      late = () => resolveLocal(renderPlan.styleKey);
      return new Promise(resolve => { settle = resolve; });
    },
  }, { renderTimeoutMs: 5 });
  assert.equal(timed.consumed, false);
  assert.equal(timed.reason, "renderer-adapter-failed");
  assert.throws(late);
  settle();
  assert.throws(late);
});

test("device-font render: storage-only bundle is never consumed", async () => {
  const fx = fixture();
  const storageMeta = {
    profileId: "device-font-6.23.1-v1", scope: "storage-only-v1",
    savedAt, resourceCount: fx.blobs.length,
    totalBytes: fx.meta.totalBytes,
    planDigest: "0".repeat(64), entriesDigest: "0".repeat(64),
    iconReferenceCoverageVerified: false, renderingVerified: false,
  };
  let calls = 0;
  const adapter = { renderLocal() { calls += 1; } };
  // Strict consumption over a storage-only record: the strict
  // read-back rejects the meta shape, adapter never called.
  const result = await consumeOfflineVectorDeviceFontStoredBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, nowMs, adapter,
    store: { async readSaved() {
      return { meta: storageMeta, blobs: fx.blobs }; } },
  });
  assert.equal(result.consumed, false);
  assert.equal(result.readbackVerified, false);
  assert.equal(calls, 0);
  // Naming the scope is refused before any read.
  let reads = 0;
  const scoped = await consumeOfflineVectorDeviceFontStoredBundle({
    plan, resources: fx.resources, entries: fx.entries,
    session: fx.session, nowMs, adapter, scope: "storage-only-v1",
    store: { async readSaved() { reads += 1; return null; } },
  });
  assert.equal(scoped.consumed, false);
  assert.equal(scoped.reason, "storage-only-not-renderable");
  assert.equal(reads, 0);
  assert.equal(calls, 0);
});
