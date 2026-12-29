import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { describeOfflineVectorBundleState } from "../experiments/offline-map/offline-map-vector-state.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const payload = (seed, length) =>
  Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);
const encoder = new TextEncoder();
const NOW = Date.parse("2026-12-29T09:00:00.000Z");
const SAVED = "2026-12-29T08:00:00.000Z";
const CENTER = { lat: 35.4437, lon: 139.638 };

const requiredStarts = () => {
  const starts = [0, 12288, 65280];
  for (let start = 19968; start <= 40704; start += 256) starts.push(start);
  return starts.sort((a, b) => a - b);
};

const syntheticStyle = () => ({
  version: 8,
  sources: { synthetic: { type: "vector", tiles: ["{z}/{x}/{y}"],
    attribution: "© OpenFreeMap © OpenMapTiles © OpenStreetMap contributors" } },
  sprite: "sprite:synthetic",
  glyphs: "glyph:synthetic/{fontstack}/{range}",
  layers: [
    { id: "background", type: "background" },
    {
      id: "place-labels", type: "symbol", source: "synthetic",
      layout: {
        "text-field": ["get", "name:ja"],
        "text-font": ["Noto Sans JP"],
        "icon-image": "shelter",
      },
    },
  ],
});

// Deterministic synthetic resources; no real map resource is used.
const fixture = ({ glyphStarts = requiredStarts(), bundlePlan = plan } = {}) => {
  const blobs = [
    ...bundlePlan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "style:synthetic",
      bytes: encoder.encode(JSON.stringify(syntheticStyle())) },
    { kind: "sprite", id: "sprite:synthetic",
      bytes: encoder.encode(JSON.stringify({
        shelter: { width: 24, height: 24, x: 0, y: 0, pixelRatio: 1 },
      })) },
    ...glyphStarts.map((start, i) => ({
      kind: "glyph",
      id: `glyph:synthetic/Noto Sans JP/${start}-${start + 255}`,
      bytes: payload(203 + i, 80),
    })),
  ];
  const entries = blobs.map(blob => ({
    kind: blob.kind, id: blob.id,
    byteCount: blob.bytes.byteLength, sha256: sha256(blob.bytes),
  }));
  const total = entries.reduce((sum, e) => sum + e.byteCount, 0);
  const session = { tileFetchStarts: bundlePlan.tileCount, maxConcurrency: 4,
    receivedBytes: total };
  return { blobs, entries, session, total };
};

const describe = (overrides = {}) => {
  const { blobs, entries, session } = fixture(overrides.fixture);
  return describeOfflineVectorBundleState(
    plan, entries, session, blobs,
    overrides.savedAt ?? SAVED,
    overrides.nowMs ?? NOW,
    "point" in overrides ? overrides.point : CENTER,
  );
};

test("offline vector state: verified fresh in-range bundle is a candidate", async () => {
  const state = await describe();
  assert.equal(state.state, "candidate");
  assert.equal(state.bundleVerified, true);
  assert.equal(state.inventoryVerified, false);
  assert.equal(state.renderingVerified, false);
  assert.equal(state.reason, null);
  assert.equal(state.savedDate, "2026-12-29");
  assert.equal(state.ageDays, 0);
  assert.equal(state.stale, false);
  assert.equal(state.insidePlannedBounds, true);
  assert.match(state.label, /保存日時の候補（未検証）: 2026-12-29（0日前）/);
  assert.match(state.label, /模式図・一覧も併用/);
  assert.ok(Object.isFrozen(state));
});

test("offline vector state: no point still candidates, coverage unclaimed", async () => {
  // Location permission denied / not yet obtained is the
  // permitted exception and must keep passing as before,
  // without claiming the current position is covered.
  const state = await describe({ point: null });
  assert.equal(state.state, "candidate");
  assert.equal(state.insidePlannedBounds, null);
  assert.match(state.label, /現在地は未確認/);
});

test("offline vector state: exactly 30 days is not stale, beyond is", async () => {
  const savedAt = "2026-11-29T09:00:00.000Z";
  const boundary = await describe({ savedAt });
  assert.equal(boundary.ageDays, 30);
  assert.equal(boundary.stale, false);
  assert.equal(boundary.state, "candidate");
  const stale = await describe({
    savedAt, nowMs: NOW + 1,
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.state, "stale");
  assert.equal(stale.reason, "stale");
  assert.match(stale.label, /30日超経過/);
  assert.match(stale.label, /模式図・一覧も併用/);
});

test("offline vector state: out-of-range point is not a candidate", async () => {
  // Counterexample: break only the point condition.
  const state = await describe({ point: { lat: 34.0, lon: 139.638 } });
  assert.equal(state.bundleVerified, true);
  assert.equal(state.insidePlannedBounds, false);
  assert.equal(state.state, "out-of-range");
  assert.equal(state.reason, "out-of-range");
  assert.match(state.label, /保存範囲の候補の外/);
});

test("offline vector state: unverified bundle never candidates", async () => {
  // Counterexample: break only glyph coverage; the date and
  // point are fine, but no usable-map state may result.
  const starts = requiredStarts().filter(start => start !== 19968);
  const state = await describe({ fixture: { glyphStarts: starts } });
  assert.equal(state.bundleVerified, false);
  assert.equal(state.state, "unavailable");
  assert.equal(state.reason, "missing-glyph-coverage");
  assert.equal(state.savedDate, null);
  assert.match(state.label, /未確認/);
});

test("offline vector state: future or non-canonical saved-at is unavailable", async () => {
  for (const savedAt of [
    "2026-12-29T09:00:00.001Z",
    "2026-12-29T08:00:00Z",
    "2026-02-30T08:00:00.000Z",
    12345,
  ]) {
    const state = await describe({ savedAt });
    assert.equal(state.bundleVerified, true);
    assert.equal(state.state, "unavailable");
    assert.equal(state.reason, "invalid-saved-at");
  }
});

test("offline vector state: malformed point is unavailable", async () => {
  for (const point of [
    { lat: Number.NaN, lon: 139.638 },
    { lat: 91, lon: 139.638 },
    { lat: 35.4437 },
    "35.4437,139.638",
  ]) {
    const state = await describe({ point });
    assert.equal(state.state, "unavailable");
    assert.equal(state.reason, "invalid-point");
  }
});

test("offline vector state: caller mutation after start cannot change verdict", async () => {
  const { blobs, entries, session } = fixture();
  const point = { ...CENTER };
  const mutablePlan = structuredClone(plan);
  const pending = describeOfflineVectorBundleState(
    mutablePlan, entries, session, blobs, SAVED, NOW, point);
  point.lat = 0;
  mutablePlan.center.lat = 0;
  mutablePlan.tiles.length = 0;
  session.maxConcurrency = 5;
  for (const blob of blobs) blob.bytes.fill(0);
  blobs.length = 0;
  entries.length = 0;
  const state = await pending;
  assert.equal(state.state, "candidate");
  assert.equal(state.insidePlannedBounds, true);
});

// A descriptor proxy presents a complete first plan on the first
// snapshot, then a different complete plan on every later snapshot.
function changingPlan(first, later) {
  let snapshots = 0;
  let current = first;
  const proxy = new Proxy({}, {
    ownKeys() {
      current = snapshots++ === 0 ? first : later;
      return Reflect.ownKeys(current);
    },
    getOwnPropertyDescriptor(_, key) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      return descriptor && { ...descriptor, configurable: true };
    },
  });
  return { proxy, count: () => snapshots };
}

test("offline vector state: one canonical plan binds both resources and coverage", async () => {
  const otherPlan = planOfflineMapTiles({
    lat: 34.0, lon: 135.0, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
  });
  assert.ok(CENTER.lat > otherPlan.bounds.north);
  const { blobs, entries, session } = fixture({ bundlePlan: otherPlan });
  const changing = changingPlan(plan, otherPlan);
  const state = await describeOfflineVectorBundleState(
    changing.proxy, entries, session, blobs, SAVED, NOW, CENTER);
  assert.equal(state.bundleVerified, false);
  assert.equal(state.state, "unavailable");
  assert.equal(state.insidePlannedBounds, null);
  assert.equal(changing.count(), 1);
});

test("offline vector state: initially invalid plan cannot be rehabilitated", async () => {
  const { blobs, entries, session } = fixture();
  const changing = changingPlan({ ...plan, tileCount: plan.tileCount + 1 }, plan);
  const state = await describeOfflineVectorBundleState(
    changing.proxy, entries, session, blobs, SAVED, NOW, CENTER);
  assert.equal(state.bundleVerified, false);
  assert.equal(state.state, "unavailable");
  assert.equal(state.reason, "invalid-plan");
  assert.equal(state.insidePlannedBounds, null);
  assert.equal(changing.count(), 1);
});

test("offline vector state: accuracy circle fully inside still candidates", async () => {
  // Slice 19: a GPS accuracy radius that fits inside the
  // planned bounds keeps the candidate verdict, as does the
  // permitted no-accuracy point form above.
  for (const accuracyMeters of [0, 100]) {
    const state = await describe({
      point: { ...CENTER, accuracyMeters },
    });
    assert.equal(state.state, "candidate");
    assert.equal(state.insidePlannedBounds, true);
    assert.equal(state.accuracyMeters, accuracyMeters);
  }
});

test("offline vector state: accuracy circle crossing an edge is not a candidate", async () => {
  // Counterexample: the centre point is inside, but breaking
  // only the accuracy-circle condition must not report
  // success; coverage is uncertain, never claimed.
  const state = await describe({
    point: { ...CENTER, accuracyMeters: 2000 },
  });
  assert.equal(state.state, "uncertain-coverage");
  assert.equal(state.reason, "accuracy-crosses-bounds");
  assert.equal(state.insidePlannedBounds, null);
  assert.equal(state.accuracyMeters, 2000);
  assert.match(state.label, /精度円/);
  assert.match(state.label, /模式図・一覧も併用/);
});

test("offline vector state: outside point whose circle reaches bounds is uncertain", async () => {
  const justSouth = { lat: plan.bounds.south - 0.001, lon: CENTER.lon };
  const reaching = await describe({
    point: { ...justSouth, accuracyMeters: 500 },
  });
  assert.equal(reaching.state, "uncertain-coverage");
  assert.equal(reaching.insidePlannedBounds, null);
  const clear = await describe({
    point: { ...justSouth, accuracyMeters: 50 },
  });
  assert.equal(clear.state, "out-of-range");
  assert.equal(clear.insidePlannedBounds, false);
});

test("offline vector state: malformed accuracy is unavailable", async () => {
  for (const accuracyMeters of [-1, Number.NaN, Infinity, "100", null]) {
    const state = await describe({
      point: { ...CENTER, accuracyMeters },
    });
    assert.equal(state.state, "unavailable");
    assert.equal(state.reason, "invalid-accuracy");
    assert.equal(state.insidePlannedBounds, null);
  }
});


test("offline vector state: once-invalid point cannot hide accuracy on a second read", async () => {
  const changing = changingPlan(
    { ...CENTER, accuracyMeters: -1, extra: true }, CENTER);
  const state = await describe({ point: changing.proxy });
  assert.equal(state.state, "unavailable");
  assert.equal(state.reason, "invalid-point");
  assert.equal(state.insidePlannedBounds, null);
  assert.equal(changing.count(), 1);
});

test("offline vector state: point snapshot rejects accessor or symbol fields", async () => {
  let reads = 0;
  const accessor = { ...CENTER, get accuracyMeters() { reads++; return 0; } };
  for (const point of [accessor, { ...CENTER, [Symbol("extra")]: 1 }]) {
    const state = await describe({ point });
    assert.equal(state.state, "unavailable");
    assert.equal(state.reason, "invalid-point");
  }
  assert.equal(reads, 0);
});

const describeAt = (bundlePlan, point) => {
  const { blobs, entries, session } = fixture({ bundlePlan });
  return describeOfflineVectorBundleState(
    bundlePlan, entries, session, blobs, SAVED, NOW, point);
};

test("offline vector state: longitude wraps across the antimeridian", async () => {
  const edge = planOfflineMapTiles({
    lat: 0, lon: 179.99, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
  });
  const near = { lat: 0, lon: -179.999 };
  const touching = await describeAt(edge, { ...near, accuracyMeters: 500 });
  assert.equal(touching.state, "uncertain-coverage");
  assert.equal(touching.insidePlannedBounds, null);
  const clear = await describeAt(edge, { ...near, accuracyMeters: 50 });
  assert.equal(clear.state, "out-of-range");
  assert.equal(clear.insidePlannedBounds, false);
  const inside = await describeAt(edge, { ...edge.center, accuracyMeters: 100 });
  assert.equal(inside.state, "candidate");
  assert.equal(inside.insidePlannedBounds, true);
});

test("offline vector state: polar or global radius cannot overclaim disjointness", async () => {
  const polar = planOfflineMapTiles({
    lat: 84.9, lon: 0, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
  });
  const acrossPole = await describeAt(polar, {
    lat: 84.9, lon: 179, accuracyMeters: 1150000,
  });
  assert.equal(acrossPole.state, "uncertain-coverage");
  assert.equal(acrossPole.insidePlannedBounds, null);
  const far = await describeAt(polar, {
    lat: -80, lon: 179, accuracyMeters: 2000000,
  });
  assert.equal(far.state, "out-of-range");
  assert.equal(far.insidePlannedBounds, false);
  const global = await describeAt(polar, {
    lat: -90, lon: 179, accuracyMeters: Number.MAX_VALUE,
  });
  assert.equal(global.state, "uncertain-coverage");
  assert.equal(global.insidePlannedBounds, null);
});
