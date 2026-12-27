import { test } from "node:test";
import assert from "node:assert/strict";

import {
  describeOfflineMapMeta,
  offlineMapCovers,
  validateOfflineMapMeta,
} from "../experiments/offline-map/offline-map-meta.mjs";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const META = {
  version: 1,
  layer: "blank",
  savedAt: "2026-12-20T12:00:00Z",
  radiusMeters: 3000,
  minZoom: 12,
  maxZoom: 14,
  tileCount: 29,
  byteCount: 123456,
  bounds: { north: 35.47, south: 35.42, east: 139.67, west: 139.61 },
  attribution: "国土地理院（地理院タイル）",
};

test("offline map meta: valid save shows its date and age, stale is flagged", () => {
  const described = describeOfflineMapMeta(META, NOW);
  assert.equal(described.saved, true);
  assert.equal(described.ageDays, 7);
  assert.equal(described.stale, false);
  assert.match(described.label, /保存日: 2026-12-20（7日前）/);
  const old = describeOfflineMapMeta({ ...META, savedAt: "2026-10-01T12:00:00Z" }, NOW);
  assert.equal(old.saved, true);
  assert.equal(old.stale, true);
  assert.match(old.label, /古い保存地図/);
});

test("offline map meta: coverage is bounds-only and fail-closed", () => {
  assert.equal(offlineMapCovers(META, 35.4437, 139.638, NOW), true);
  assert.equal(offlineMapCovers(META, 35.6, 139.638, NOW), false);
  assert.equal(offlineMapCovers(META, Number.NaN, 139.638, NOW), false);
  assert.equal(offlineMapCovers(null, 35.4437, 139.638, NOW), false);
});

test("offline map meta: malformed metadata never describes as saved", () => {
  const bad = [
    null,
    { ...META, savedAt: undefined },
    { ...META, savedAt: "2027-01-01T00:00:00Z" }, // future-dated
    { ...META, layer: "std" },
    { ...META, maxZoom: 15 }, // blank tiles end at zoom 14
    { ...META, tileCount: 801 },
    { ...META, byteCount: 0 },
    { ...META, bounds: { ...META.bounds, north: 35.4 } }, // north < south
    { ...META, attribution: "someone else" },
  ];
  for (const meta of bad) {
    assert.equal(validateOfflineMapMeta(meta, NOW), null);
    assert.deepEqual(describeOfflineMapMeta(meta, NOW),
      { saved: false, stale: false, label: null });
  }
  // The valid metadata still validates exactly as before.
  assert.equal(validateOfflineMapMeta(META, NOW).tileCount, 29);
});
