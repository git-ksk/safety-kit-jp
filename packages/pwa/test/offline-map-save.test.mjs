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
const SAVED_AT = "2026-12-27T22:00:00Z";

function recordAll(session, bytesPerTile = 1000) {
  for (const tile of PLAN.tiles) session.recordTile(tile, bytesPerTile);
}

test("offline map save: a complete in-cap save finalizes to valid metadata", () => {
  const session = createOfflineMapSaveSession(PLAN, OPTIONS);
  recordAll(session);
  assert.equal(session.progress().complete, true);
  const meta = session.finalize(SAVED_AT);
  assert.equal(meta.tileCount, PLAN.tileCount);
  assert.equal(meta.byteCount, PLAN.tileCount * 1000);
  assert.equal(meta.layer, "blank");
  // A finalized session accepts no further tiles.
  assert.throws(() => session.recordTile(PLAN.tiles[0], 1), RangeError);
});

test("offline map save: one missing tile never finalizes, then completes", () => {
  const session = createOfflineMapSaveSession(PLAN, OPTIONS);
  for (const tile of PLAN.tiles.slice(1)) session.recordTile(tile, 1000);
  // Counterexample: exactly one planned tile missing must not
  // report success.
  assert.equal(session.progress().complete, false);
  assert.equal(session.finalize(SAVED_AT), null);
  session.recordTile(PLAN.tiles[0], 1000);
  assert.notEqual(session.finalize(SAVED_AT), null);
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
  assert.notEqual(session.finalize(SAVED_AT), null);
});

test("offline map save: exceeding the byte cap poisons the partial save", () => {
  const session = createOfflineMapSaveSession(PLAN, {
    ...OPTIONS, maxBytes: PLAN.tileCount * 1000 - 1,
  });
  assert.throws(() => recordAll(session), RangeError);
  assert.equal(session.progress().failed, true);
  assert.equal(session.finalize(SAVED_AT), null);
  assert.throws(() => session.recordTile(PLAN.tiles[0], 1), RangeError);
});

test("offline map save: an explicit failure never finalizes, even when complete", () => {
  const session = createOfflineMapSaveSession(PLAN, OPTIONS);
  recordAll(session);
  session.fail();
  assert.equal(session.progress().complete, false);
  assert.equal(session.finalize(SAVED_AT), null);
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
