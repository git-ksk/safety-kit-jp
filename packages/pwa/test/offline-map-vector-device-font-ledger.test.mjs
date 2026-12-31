import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { buildOfflineVectorDeviceFontResourceList }
  from "../experiments/offline-map/offline-map-vector-resources.mjs";
import { verifyOfflineVectorDeviceFontLedger }
  from "../experiments/offline-map/offline-map-vector-device-font-ledger.mjs";
import { verifyOfflineVectorLedger }
  from "../experiments/offline-map/offline-map-vector-ledger.mjs";

const host = "https://tiles.openfreemap.org";
const encoder = new TextEncoder();
const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000,
  minZoom: 12, maxZoom: 14,
});
const encode = value => encoder.encode(JSON.stringify(value));

function built() {
  const result = buildOfflineVectorDeviceFontResourceList({
    plan,
    styleBytes: encode({
      version: 8,
      sources: { openmaptiles: { type: "vector", url: `${host}/planet`, minzoom: 0, maxzoom: 14 } },
      sprite: `${host}/sprites/ofm_f384/ofm`,
      glyphs: `${host}/fonts/{fontstack}/{range}.pbf`,
      layers: [
        { id: "background", type: "background" },
        { id: "label", type: "symbol", source: "openmaptiles",
          "source-layer": "place",
          layout: { "text-field": "{name:ja}", "text-font": ["Noto Sans Regular"] } },
      ],
    }),
    tilejsonBytes: encode({
      tilejson: "3.0.0",
      tiles: [`${host}/planet/20261227_080001_pt/{z}/{x}/{y}.pbf`],
      attribution: "© OpenMapTiles Data from OpenStreetMap",
      minzoom: 0, maxzoom: 14,
    }),
  });
  assert.equal(result.built, true);
  return result.resources;
}

const sha = "a".repeat(64);
function entriesFor(resources, byteCount = 100) {
  return resources.map(r => ({ kind: r.kind, id: r.id, byteCount, sha256: sha }));
}
function sessionFor(entries, extra = {}) {
  return {
    tileFetchStarts: plan.tileCount,
    maxConcurrency: 4,
    receivedBytes: entries.reduce((sum, e) => sum + e.byteCount, 0),
    ...extra,
  };
}
function assertUnverified(result, reason) {
  assert.equal(result.ledgerVerified, false);
  assert.equal(result.reason, reason);
  assert.equal(result.profileId, "device-font-6.23.1-v1");
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  assert.equal(Object.isFrozen(result), true);
}

test("device-font ledger: exact manifest cover with zero glyphs verifies", () => {
  const resources = built();
  const entries = entriesFor(resources);
  const result = verifyOfflineVectorDeviceFontLedger(
    plan, resources, entries, sessionFor(entries));
  assert.equal(result.ledgerVerified, true);
  assert.equal(result.reason, null);
  assert.equal(result.entryCount, resources.length);
  assert.equal(result.missingCount, 0);
  assert.equal(result.extraCount, 0);
  assert.equal(result.duplicateCount, 0);
  assert.deepEqual(result.resourceCounts,
    { style: 1, sprite: 4, glyph: 0, tile: plan.tileCount });
  assert.equal(result.totalBytes, entries.length * 100);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.renderingVerified, false);
  // The glyph-required profile must not accept this ledger:
  // the two profiles never satisfy each other.
  const glyphProfile = verifyOfflineVectorLedger(plan, entries, sessionFor(entries));
  assert.equal(glyphProfile.ledgerVerified, false);
});

test("device-font ledger: glyph, missing, extra, and duplicate entries fail closed", () => {
  const resources = built();
  const entries = entriesFor(resources);

  const withGlyph = [...entries,
    { kind: "glyph", id: "Noto Sans Regular/0-255", byteCount: 100, sha256: sha }];
  assertUnverified(verifyOfflineVectorDeviceFontLedger(
    plan, resources, withGlyph, sessionFor(withGlyph)), "unexpected-glyph");

  const missing = entries.slice(1);
  const missingResult = verifyOfflineVectorDeviceFontLedger(
    plan, resources, missing, sessionFor(entries));
  assertUnverified(missingResult, "ledger-incomplete");
  assert.equal(missingResult.missingCount, 1);

  const extra = [...entries,
    { kind: "tile", id: "12/0/0", byteCount: 100, sha256: sha }];
  assertUnverified(verifyOfflineVectorDeviceFontLedger(
    plan, resources, extra, sessionFor(extra)), "ledger-incomplete");

  const duplicate = [...entries, entries[0]];
  const duplicateResult = verifyOfflineVectorDeviceFontLedger(
    plan, resources, duplicate, sessionFor(duplicate));
  assertUnverified(duplicateResult, "ledger-incomplete");
  assert.equal(duplicateResult.duplicateCount, 1);
});

test("device-font ledger: unbuilt manifest and malformed entries are rejected", () => {
  const resources = built();
  const entries = entriesFor(resources);
  // A fabricated copy of the manifest is not the built manifest.
  assertUnverified(verifyOfflineVectorDeviceFontLedger(
    plan, resources.map(r => ({ ...r })), entries, sessionFor(entries)),
    "invalid-resources");
  // The built manifest bound to a different plan is rejected.
  const otherPlan = planOfflineMapTiles({
    lat: 35.4437, lon: 139.638, radiusMeters: 2000,
    minZoom: 12, maxZoom: 14,
  });
  assertUnverified(verifyOfflineVectorDeviceFontLedger(
    otherPlan, resources, entries, sessionFor(entries)), "invalid-resources");

  for (const bad of [
    { kind: "style", id: "liberty", byteCount: 0, sha256: sha },
    { kind: "style", id: "liberty", byteCount: 100, sha256: "XYZ" },
    { kind: "font", id: "liberty", byteCount: 100, sha256: sha },
    { kind: "style", id: "liberty", byteCount: 100, sha256: sha, url: "x" },
  ]) {
    const mutated = [bad, ...entries.slice(1)];
    assertUnverified(verifyOfflineVectorDeviceFontLedger(
      plan, resources, mutated, sessionFor(entries)), "invalid-entry");
  }
});

test("device-font ledger: session caps and understated figures fail closed", () => {
  const resources = built();
  const entries = entriesFor(resources);
  const verify = session =>
    verifyOfflineVectorDeviceFontLedger(plan, resources, entries, session);

  assertUnverified(verify(sessionFor(entries,
    { tileFetchStarts: plan.tileCount - 1 })), "session-understated");
  assertUnverified(verify(sessionFor(entries,
    { maxConcurrency: 0 })), "session-understated");
  assertUnverified(verify(sessionFor(entries,
    { tileFetchStarts: 801 })), "fetch-start-cap-exceeded");
  assertUnverified(verify(sessionFor(entries,
    { maxConcurrency: 5 })), "concurrency-cap-exceeded");
  assertUnverified(verify(sessionFor(entries,
    { receivedBytes: entries.length * 100 - 1 })), "received-byte-mismatch");
  assertUnverified(verify(sessionFor(entries,
    { receivedBytes: 50_000_001 })), "byte-cap-exceeded");

  const huge = entriesFor(resources, 50_000_000);
  assertUnverified(verifyOfflineVectorDeviceFontLedger(
    plan, resources, huge, sessionFor(huge)), "byte-cap-exceeded");

  // Retried transfers may legitimately receive more than stored.
  const retried = verify(sessionFor(entries,
    { tileFetchStarts: plan.tileCount + 3,
      receivedBytes: entries.length * 100 + 500 }));
  assert.equal(retried.ledgerVerified, true);
});
