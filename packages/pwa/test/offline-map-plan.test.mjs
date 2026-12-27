import { test } from "node:test";
import assert from "node:assert/strict";

import {
  OFFLINE_MAP_PLAN_LIMITS,
  planOfflineMapTiles,
} from "../experiments/offline-map/offline-map-plan.mjs";

// Yokohama station area, the same fixture area as the basemap tests.
const YOKOHAMA = { lat: 35.4437, lon: 139.638 };

test("offline map plan: finite tile set inside the adopted caps", () => {
  const plan = planOfflineMapTiles({ ...YOKOHAMA, radiusMeters: 3000, minZoom: 12, maxZoom: 16 });
  assert.equal(plan.tileCount, 247);
  assert.deepEqual(plan.perZoom, { 12: 4, 13: 9, 14: 16, 15: 49, 16: 169 });
  assert.equal(plan.tiles.length, plan.tileCount);
  assert.ok(plan.tiles.every((t) => t.z >= 12 && t.z <= 16));
  // Deterministic and duplicate-free.
  const keys = plan.tiles.map((t) => `${t.z}/${t.x}/${t.y}`);
  assert.equal(new Set(keys).size, keys.length);
  const again = planOfflineMapTiles({ ...YOKOHAMA, radiusMeters: 3000, minZoom: 12, maxZoom: 16 });
  assert.deepEqual(again.tiles, plan.tiles);
  // A blank-tile-only plan (zoom ceiling 14) stays far below the cap.
  const blank = planOfflineMapTiles({ ...YOKOHAMA, radiusMeters: 5000, minZoom: 12, maxZoom: 14 });
  assert.equal(blank.tileCount, 49);
});

test("offline map plan: 5 km at zoom 16 fits in Japan but the cap still binds", () => {
  // Sapporo is the high-latitude end of the intended area.
  const sapporo = planOfflineMapTiles({
    lat: 43.06, lon: 141.35, radiusMeters: 5000, minZoom: 12, maxZoom: 16,
  });
  assert.equal(sapporo.tileCount, 754);
  assert.ok(sapporo.tileCount <= OFFLINE_MAP_PLAN_LIMITS.maxTiles);
  // Counterexample: the same request where tiles are narrower must
  // be rejected outright, never truncated into a partial plan that
  // would imply the whole requested area is saved.
  assert.throws(
    () => planOfflineMapTiles({ lat: 60, lon: 140, radiusMeters: 5000, minZoom: 12, maxZoom: 16 }),
    RangeError,
  );
});

test("offline map plan: out-of-bounds input is rejected, not clamped", () => {
  const base = { ...YOKOHAMA, radiusMeters: 3000, minZoom: 12, maxZoom: 16 };
  assert.throws(() => planOfflineMapTiles({ ...base, radiusMeters: 5001 }), RangeError);
  assert.throws(() => planOfflineMapTiles({ ...base, radiusMeters: 0 }), RangeError);
  assert.throws(() => planOfflineMapTiles({ ...base, maxZoom: 17 }), RangeError);
  assert.throws(() => planOfflineMapTiles({ ...base, minZoom: 11 }), RangeError);
  assert.throws(() => planOfflineMapTiles({ ...base, minZoom: 15, maxZoom: 14 }), RangeError);
  assert.throws(() => planOfflineMapTiles({ ...base, lat: Number.NaN }), RangeError);
  assert.throws(() => planOfflineMapTiles({ ...base, lon: 181 }), RangeError);
  assert.throws(() => planOfflineMapTiles({ ...base, lat: 85 }), RangeError);
  assert.throws(() => planOfflineMapTiles(null), RangeError);
  // The previously valid request still plans exactly as before.
  assert.equal(planOfflineMapTiles(base).tileCount, 247);
});

test("offline map plan: closed world edges use legal edge tiles at every zoom", () => {
  const dLat = (1 / 6378137) * (180 / Math.PI);
  const maxLat = Math.atan(Math.sinh(Math.PI)) * 180 / Math.PI;
  const base = { radiusMeters: 1, minZoom: 12, maxZoom: 16 };
  const candidates = [
    { lat: 0, lon: 180 - dLat, edge: "east", bound: 180, axis: "x", upper: true },
    { lat: 0, lon: -180 + dLat, edge: "west", bound: -180, axis: "x", upper: false },
    { lat: maxLat - dLat, lon: 0, edge: "north", bound: maxLat, axis: "y", upper: false },
    { lat: -maxLat + dLat, lon: 0, edge: "south", bound: -maxLat, axis: "y", upper: true },
  ];
  for (const { lat, lon, edge, bound, axis, upper } of candidates) {
    const plan = planOfflineMapTiles({ ...base, lat, lon });
    assert.equal(plan.bounds[edge], bound);
    for (let z = 12; z <= 16; z++) {
      const tiles = plan.tiles.filter(t => t.z === z);
      assert.equal(tiles.length, plan.perZoom[z]);
      assert.ok(tiles.some(t => t[axis] === (upper ? 2 ** z - 1 : 0)));
      assert.ok(tiles.every(t => [t.x, t.y].every(n => Number.isInteger(n) && n >= 0 && n < 2 ** z)));
    }
  }
  for (const {lat, lon} of [{lat: 0, lon: 180}, {lat: 0, lon: -180}, {lat: maxLat, lon: 0}, {lat: -maxLat, lon: 0}]) {
    assert.throws(() => planOfflineMapTiles({ ...base, lat, lon }), RangeError);
  }
  assert.throws(() => planOfflineMapTiles({ ...base, ...YOKOHAMA, radiusMeters: 0.5 }), RangeError);
});

test("offline map plan: accepted regional and edge-adjacent plans always have legal unique indices", () => {
  for (const lat of [-85, -60, -35, 0, 35, 60, 85]) {
    for (const lon of [-179.8, -140, 0, 140, 179.8]) {
      const plan = planOfflineMapTiles({ lat, lon, radiusMeters: 10, minZoom: 12, maxZoom: 16 });
      assert.ok(plan.tiles.every(({z,x,y}) => Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < 2 ** z && y >= 0 && y < 2 ** z));
      assert.equal(new Set(plan.tiles.map(t => `${t.z}/${t.x}/${t.y}`)).size, plan.tileCount);
    }
  }
});
