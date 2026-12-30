import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { describeOfflineVectorSaveConfirmation } from "../experiments/offline-map/offline-map-vector-confirm.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const destination = { provider: "OpenFreeMap", sends: "tile-coordinates" };
const confirmation = {
  radiusMeters: 1000, tileCount: plan.tileCount,
  estimatedBytes: 1_000_000, provider: "OpenFreeMap",
  planKey: JSON.stringify(plan),
};
const describe = (extra = {}) => describeOfflineVectorSaveConfirmation({
  plan, estimatedBytes: 1_000_000, destination, confirmation, ...extra,
});

test("offline vector confirm: complete confirmation is a save candidate", () => {
  const result = describe();
  assert.equal(result.saveCandidate, true);
  assert.equal(result.reason, null);
  assert.equal(result.summary.tileCount, plan.tileCount);
  assert.equal(result.summary.radiusMeters, 1000);
  assert.equal(result.summary.estimatedBytes, 1_000_000);
  assert.equal(result.summary.destination, "OpenFreeMap");
  assert.match(result.label, /半径1000m/);
  assert.match(result.label, /OpenFreeMap/);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.summary));
});

test("offline vector confirm: missing pieces never become candidates", () => {
  // Counterexamples: each required piece removed or broken
  // in turn. The display summary stays available for the
  // confirmation screen, but no save may start.
  const cases = [
    [{ confirmation: null }, "not-confirmed"],
    [{ confirmation: undefined }, "not-confirmed"],
    [{ destination: null }, "unknown-destination"],
    [{ destination: { provider: "Other", sends: "tile-coordinates" } },
      "unknown-destination"],
    [{ destination: { provider: "OpenFreeMap", sends: "precise-location" } },
      "unknown-destination"],
    [{ estimatedBytes: 0 }, "invalid-estimate"],
    [{ estimatedBytes: -1 }, "invalid-estimate"],
    [{ estimatedBytes: 50_000_001 }, "invalid-estimate"],
    [{ estimatedBytes: 1.5 }, "invalid-estimate"],
    [{ estimatedBytes: undefined }, "invalid-estimate"],
    // Confirmation bound to a different plan/estimate/provider
    // must not carry over to this save.
    [{ confirmation: { ...confirmation, radiusMeters: 3000 } },
      "confirmation-mismatch"],
    [{ confirmation: { ...confirmation, estimatedBytes: 2_000_000 } },
      "confirmation-mismatch"],
    [{ confirmation: { ...confirmation, provider: "Other" } },
      "confirmation-mismatch"],
    [{ confirmation: true }, "confirmation-mismatch"],
  ];
  for (const [extra, reason] of cases) {
    const result = describe(extra);
    assert.equal(result.saveCandidate, false, JSON.stringify(extra));
    assert.equal(result.reason, reason, JSON.stringify(extra));
    assert.notEqual(result.summary, null);
  }
  const broken = describe({ plan: { ...plan, tileCount: 999 } });
  assert.equal(broken.saveCandidate, false);
  assert.equal(broken.reason, "invalid-plan");
  assert.equal(broken.summary, null);
});

test("offline vector confirm: same radius and tile count cannot authorize another center", () => {
  const shifted = planOfflineMapTiles({
    lat: 35.44371, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
  });
  assert.equal(shifted.tileCount, plan.tileCount);
  assert.equal(describe({ plan: shifted }).reason, "confirmation-mismatch");
  const absent = { ...confirmation }; delete absent.planKey;
  assert.equal(describe({ confirmation: absent }).saveCandidate, false);
  assert.equal(describe().canonicalPlan.center.lat, plan.center.lat);
  assert.ok(Object.isFrozen(describe().canonicalPlan.tiles));
});
