import { test } from "node:test";
import assert from "node:assert/strict";

import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { createOfflineMapSaveSession } from "../experiments/offline-map/offline-map-save.mjs";

const PLAN = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const OPTIONS = {
  layer: "blank",
  attribution: "国土地理院（地理院タイル）",
  maxBytes: 10 * 1024 * 1024,
};
const SAVED_AT = "2026-12-27T22:00:00.000Z";
const NOW = Date.parse(SAVED_AT);

function recordAll(session, bytesPerTile = 1000) {
  for (const tile of PLAN.tiles) session.recordTile(tile, bytesPerTile);
}

test("offline map save: complete in-cap mock tally finalizes to raw metadata and candidate", () => {
  const session = createOfflineMapSaveSession(PLAN, OPTIONS);
  recordAll(session);
  assert.equal(session.progress().tallyComplete, true);
  const { rawMeta, candidate } = session.finalize(SAVED_AT, NOW);
  assert.equal(rawMeta.tileCount, PLAN.tileCount);
  assert.equal(rawMeta.byteCount, PLAN.tileCount * 1000);
  assert.equal(rawMeta.layer, "blank");
  assert.equal(candidate.inventoryVerified, false);
  assert.equal(candidate.plannedTileCount, PLAN.tileCount);
  assert.deepEqual(rawMeta.center, PLAN.center);
  // A finalized session accepts no further tiles.
  assert.throws(() => session.recordTile(PLAN.tiles[0], 1), RangeError);
});

test("offline map save: one missing tile never finalizes, then completes", () => {
  const session = createOfflineMapSaveSession(PLAN, OPTIONS);
  for (const tile of PLAN.tiles.slice(1)) session.recordTile(tile, 1000);
  // Counterexample: exactly one planned tile missing must not
  // report success.
  assert.equal(session.progress().tallyComplete, false);
  assert.equal(session.finalize(SAVED_AT, NOW), null);
  session.recordTile(PLAN.tiles[0], 1000);
  assert.notEqual(session.finalize(SAVED_AT, NOW), null);
});

test("offline map save: duplicate, unplanned, and empty tiles are rejected without poisoning", () => {
  const session = createOfflineMapSaveSession(PLAN, OPTIONS);
  session.recordTile(PLAN.tiles[0], 1000);
  assert.throws(() => session.recordTile(PLAN.tiles[0], 1000), RangeError);
  assert.throws(
    () => session.recordTile({ z: 13, x: 0, y: 0 }, 1000), RangeError);
  assert.throws(() => session.recordTile(PLAN.tiles[1], 0), RangeError);
  assert.throws(() => session.recordTile(PLAN.tiles[1], 1.5), RangeError);
  // The caller still behaves as before after those rejections:
  // recording the remaining tiles completes the same save.
  for (const tile of PLAN.tiles.slice(1)) session.recordTile(tile, 1000);
  assert.notEqual(session.finalize(SAVED_AT, NOW), null);
});

test("offline map save: exceeding the byte cap poisons the partial save", () => {
  const session = createOfflineMapSaveSession(PLAN, {
    ...OPTIONS, maxBytes: PLAN.tileCount * 1000 - 1,
  });
  assert.throws(() => recordAll(session), RangeError);
  assert.equal(session.progress().failed, true);
  assert.equal(session.finalize(SAVED_AT, NOW), null);
  assert.throws(() => session.recordTile(PLAN.tiles[0], 1), RangeError);
});

test("offline map save: an explicit failure never finalizes, even when complete", () => {
  const session = createOfflineMapSaveSession(PLAN, OPTIONS);
  recordAll(session);
  session.fail();
  assert.equal(session.progress().tallyComplete, false);
  assert.equal(session.finalize(SAVED_AT, NOW), null);
});

test("offline map save: inconsistent plans and options are refused up front", () => {
  assert.throws(() => createOfflineMapSaveSession(null, OPTIONS), RangeError);
  assert.throws(
    () => createOfflineMapSaveSession({ ...PLAN, tileCount: 1 }, OPTIONS),
    RangeError);
  assert.throws(
    () => createOfflineMapSaveSession(PLAN, { ...OPTIONS, layer: "std" }),
    RangeError);
  assert.throws(
    () => createOfflineMapSaveSession(PLAN, { ...OPTIONS, attribution: "x" }),
    RangeError);
  assert.throws(
    () => createOfflineMapSaveSession(PLAN, { ...OPTIONS, maxBytes: 0 }),
    RangeError);
  // Blank tiles end at zoom 14, so a zoom-15 plan is refused for
  // that layer while the same plan is accepted for pale.
  const deep = planOfflineMapTiles({
    lat: 35.4437, lon: 139.638, radiusMeters: 500, minZoom: 15, maxZoom: 15,
  });
  assert.throws(() => createOfflineMapSaveSession(deep, OPTIONS), RangeError);
  assert.ok(createOfflineMapSaveSession(deep, { ...OPTIONS, layer: "pale" }));
});


test("offline map save: forged same-count, dropped and changed-bound plans fail before tally", () => {
  const tiles = PLAN.tiles.map(t => ({ ...t }));
  const forged = tiles.map(t => ({ ...t })); forged[0] = { z: tiles[0].z, x: 0, y: 0 };
  for (const candidate of [
    { ...PLAN, tiles: forged },
    { ...PLAN, tiles: [{ z: 12, x: 0, y: 0 }], tileCount: 1 },
    { ...PLAN, tiles: tiles.slice(1), tileCount: tiles.length - 1 },
    { ...PLAN, bounds: { ...PLAN.bounds, north: PLAN.bounds.north + 0.001 } },
    { ...PLAN, perZoom: { ...PLAN.perZoom, 12: 999 } },
  ]) assert.throws(() => createOfflineMapSaveSession(candidate, OPTIONS), /canonical/);
  const copy = JSON.parse(JSON.stringify(PLAN));
  const session = createOfflineMapSaveSession(copy, OPTIONS);
  copy.tiles[0].x = 0; copy.center.lat = 0;
  assert.deepEqual(session.plan, PLAN);
  assert.ok(Object.isFrozen(session.plan.center) && Object.isFrozen(session.plan.tiles[0]));
  recordAll(session, 1);
  assert.equal(session.finalize("2099-01-01T00:00:00.000Z", NOW), null);
  assert.equal(session.finalize(SAVED_AT, undefined), null);
  assert.equal(session.finalize(SAVED_AT, NOW).candidate.inventoryVerified, false);
});
