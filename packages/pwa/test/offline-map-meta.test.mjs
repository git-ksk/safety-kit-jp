import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { describeOfflineMapMeta, offlineMapPlannedBoundsContain, validateOfflineMapMeta } from "../experiments/offline-map/offline-map-meta.mjs";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const center = { lat: 35.4437, lon: 139.638 };
const args = { radiusMeters: 3000, minZoom: 12, maxZoom: 14 };
const plan = planOfflineMapTiles({ ...center, ...args });
const META = { version: 1, layer: "blank", savedAt: "2026-12-20T12:00:00.000Z",
  center, ...args, tileCount: plan.tileCount, byteCount: 123456, bounds: plan.bounds,
  attribution: "国土地理院（地理院タイル）" };

test("offline map meta: internally consistent candidate is explicitly not verified storage", () => {
  const described = describeOfflineMapMeta(JSON.parse(JSON.stringify(META)), NOW);
  assert.equal(described.candidate, true);
  assert.equal(described.inventoryVerified, false);
  assert.equal(described.meta.inventoryVerified, false);
  assert.equal(Object.hasOwn(described, "saved"), false);
  assert.equal(Object.hasOwn(described, "covered"), false);
  assert.equal(described.ageDays, 7);
  assert.equal(described.stale, false);
  assert.match(described.label, /未検証.*保存・欠測は未確認/);
  assert.equal(described.meta.plannedTileCount, plan.tileCount);
  assert.equal(described.meta.declaredByteCount, 123456);
  assert.deepEqual(described.meta.plannedBounds, plan.bounds);
  assert.ok(Object.isFrozen(described.meta.plannedBounds));
});

test("offline map meta: elapsed time strictly greater than 30 days is stale", () => {
  const at = ms => describeOfflineMapMeta({ ...META, savedAt: new Date(ms).toISOString() }, NOW);
  const threshold = NOW - 30 * 86400000;
  assert.equal(at(threshold + 1).stale, false);
  assert.equal(at(threshold).stale, false);
  const stale = at(threshold - 1);
  assert.equal(stale.stale, true);
  assert.equal(stale.ageDays, 30);
  assert.match(stale.label, /30日超経過/);
  assert.equal(at(NOW).stale, false);
});

test("offline map meta: geometry describes only recomputed planned bounds", () => {
  assert.equal(offlineMapPlannedBoundsContain(META, center.lat, center.lon, NOW), true);
  assert.equal(offlineMapPlannedBoundsContain(META, 35.6, center.lon, NOW), false);
  assert.equal(offlineMapPlannedBoundsContain(META, Number.NaN, center.lon, NOW), false);
  assert.equal(offlineMapPlannedBoundsContain(null, center.lat, center.lon, NOW), false);
  const inconsistent = { ...META, bounds: { ...META.bounds, north: 36 } };
  assert.equal(offlineMapPlannedBoundsContain(inconsistent, center.lat, center.lon, NOW), false);
});

test("offline map meta: wrong count, bounds, center, layer, type and malformed date fail closed", () => {
  let accessed = false;
  const accessor = { ...META, get bounds() { accessed = true; return META.bounds; } };
  const bad = [null, [], new Date(), Object.assign([], META), Object.create(META), accessor,
    { ...META, extra: true }, { ...META, center: [center.lat, center.lon] },
    { ...META, center: { ...center, lon: center.lon + 0.01 } },
    { ...META, center: { ...center, lat: "35.4437" } },
    { ...META, savedAt: undefined }, { ...META, savedAt: "2027-01-01T00:00:00.000Z" },
    { ...META, savedAt: "2026-02-30T00:00:00.000Z" }, { ...META, savedAt: "2026-12-20T24:00:00.000Z" },
    { ...META, savedAt: "2026-12-20T12:00:00Z" }, { ...META, savedAt: "2026-12-20T12:00:00.000+00:00" },
    { ...META, layer: "std" }, { ...META, layer: ["blank"] }, { ...META, layer: new String("blank") },
    { ...META, maxZoom: 15 }, { ...META, tileCount: 801 }, { ...META, tileCount: plan.tileCount + 1 },
    { ...META, byteCount: 0 }, { ...META, byteCount: Number.MAX_SAFE_INTEGER + 1 },
    { ...META, bounds: { ...META.bounds, north: 35.4 } }, { ...META, bounds: { ...META.bounds, north: 90 } },
    { ...META, bounds: { ...META.bounds, east: META.bounds.east + 0.000001 } },
    { ...META, bounds: Object.assign([], META.bounds) }, { ...META, attribution: "someone else" },
  ];
  for (const meta of bad) {
    assert.equal(validateOfflineMapMeta(meta, NOW), null);
    assert.deepEqual(describeOfflineMapMeta(meta, NOW), { candidate: false, inventoryVerified: false, stale: false, label: null });
  }
  assert.equal(accessed, false);
  assert.equal(validateOfflineMapMeta(META, NaN), null);
  assert.equal(validateOfflineMapMeta(META, "2026-12-27"), null);
  assert.equal(validateOfflineMapMeta(META, NOW).plannedTileCount, plan.tileCount);
  // Even plausible pale metadata with valid plan proves no inventory.
  const p = planOfflineMapTiles({ ...center, ...args, maxZoom: 16 });
  assert.equal(validateOfflineMapMeta({ ...META, layer: "pale", maxZoom: 16, bounds: p.bounds, tileCount: p.tileCount }, NOW).inventoryVerified, false);
});
