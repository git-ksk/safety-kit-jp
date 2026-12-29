import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { verifyOfflineVectorBundle } from "../experiments/offline-map/offline-map-vector-bundle.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const payload = (seed, length) =>
  Uint8Array.from({ length }, (_, i) => (seed + i * 31) % 256);
const encoder = new TextEncoder();

const requiredStarts = () => {
  const starts = [0, 12288, 65280];
  for (let start = 19968; start <= 40704; start += 256) starts.push(start);
  return starts.sort((a, b) => a - b);
};

const syntheticStyle = (iconImage = "shelter") => ({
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
        ...(iconImage === null ? {} : { "icon-image": iconImage }),
      },
    },
  ],
});

const spriteIndex = () => encoder.encode(JSON.stringify({
  shelter: { width: 24, height: 24, x: 0, y: 0, pixelRatio: 1 },
}));

// Deterministic synthetic resources; no real map resource is used.
const fixture = ({
  glyphStarts = requiredStarts(),
  style = syntheticStyle(),
  spriteBytes = spriteIndex(),
} = {}) => {
  const blobs = [
    ...plan.tiles.map((tile, i) => ({
      kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
      bytes: payload(i + 1, 64 + i),
    })),
    { kind: "style", id: "style:synthetic",
      bytes: encoder.encode(JSON.stringify(style)) },
    { kind: "sprite", id: "sprite:synthetic", bytes: spriteBytes },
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
  const session = { tileFetchStarts: plan.tileCount, maxConcurrency: 4,
    receivedBytes: total };
  return { blobs, entries, session, total };
};

test("offline vector bundle: glyph and sprite gates together verify", async () => {
  const { blobs, entries, session, total } = fixture();
  const verified = await verifyOfflineVectorBundle(
    JSON.parse(JSON.stringify(plan)), entries, session, [...blobs].reverse());
  assert.equal(verified.ledgerVerified, true);
  assert.equal(verified.bytesVerified, true);
  assert.equal(verified.styleVerified, true);
  assert.equal(verified.glyphsVerified, true);
  assert.equal(verified.spriteVerified, true);
  assert.equal(verified.bundleVerified, true);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.renderingVerified, false);
  assert.equal(verified.reason, null);
  assert.equal(verified.requiredBlockCount, 85);
  assert.equal(verified.coveredBlockCount, 85);
  assert.equal(verified.missingBlockCount, 0);
  assert.equal(verified.iconCount, 1);
  assert.equal(verified.iconReferenceCount, 1);
  assert.equal(verified.missingIconCount, 0);
  assert.equal(verified.totalBytes, total);
  assert.ok(Object.isFrozen(verified));
});

test("offline vector bundle: style without icon-image still verifies", async () => {
  // The style-spec default (no icon) is the permitted
  // exception and must keep passing as before.
  const { blobs, entries, session } = fixture({ style: syntheticStyle(null) });
  const verified = await verifyOfflineVectorBundle(plan, entries, session, blobs);
  assert.equal(verified.bundleVerified, true);
  assert.equal(verified.iconReferenceCount, 0);
});

test("offline vector bundle: missing glyph block never verifies", async () => {
  // Counterexample: break only glyph coverage; the sprite
  // gate still passes, but the bundle must not report success.
  const starts = requiredStarts().filter(start => start !== 19968);
  const { blobs, entries, session } = fixture({ glyphStarts: starts });
  const result = await verifyOfflineVectorBundle(plan, entries, session, blobs);
  assert.equal(result.spriteVerified, true);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.reason, "missing-glyph-coverage");
  assert.equal(result.missingBlockCount, 1);
});

test("offline vector bundle: missing sprite icon never verifies", async () => {
  // Counterexample: break only the icon reference; glyph
  // coverage still passes, but the bundle must not succeed.
  const { blobs, entries, session } = fixture({ style: syntheticStyle("hospital") });
  const result = await verifyOfflineVectorBundle(plan, entries, session, blobs);
  assert.equal(result.glyphsVerified, true);
  assert.equal(result.spriteVerified, false);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.reason, "missing-sprite-icon");
  assert.equal(result.missingIconCount, 1);
});

test("offline vector bundle: caller mutation after start cannot change verdict", async () => {
  const { blobs, entries, session } = fixture();
  const pending = verifyOfflineVectorBundle(plan, entries, session, blobs);
  // Mutate every caller-owned input synchronously, before
  // either gate's asynchronous byte verification resumes.
  for (const blob of blobs) blob.bytes.fill(0);
  for (const entry of entries) entry.sha256 = "0".repeat(64);
  blobs.length = 0;
  entries.length = 0;
  const verified = await pending;
  assert.equal(verified.bundleVerified, true);
  assert.equal(verified.reason, null);
});

test("offline vector bundle: plan mutation after start cannot change either gate", async () => {
  const { blobs, entries, session } = fixture();
  const mutablePlan = JSON.parse(JSON.stringify(plan));
  const pending = verifyOfflineVectorBundle(mutablePlan, entries, session, blobs);
  mutablePlan.tiles[0].x += 1;
  mutablePlan.center.lat += 1;
  const verified = await pending;
  assert.equal(verified.glyphsVerified, true);
  assert.equal(verified.spriteVerified, true);
  assert.equal(verified.bundleVerified, true);
  assert.equal(verified.reason, null);
});

test("offline vector bundle: session mutation after start cannot change either gate", async () => {
  const { blobs, entries, session } = fixture();
  const pending = verifyOfflineVectorBundle(plan, entries, session, blobs);
  session.tileFetchStarts = 0;
  session.maxConcurrency = 5;
  session.receivedBytes = 0;
  const verified = await pending;
  assert.equal(verified.glyphsVerified, true);
  assert.equal(verified.spriteVerified, true);
  assert.equal(verified.bundleVerified, true);
  assert.equal(verified.reason, null);
});

test("offline vector bundle: correcting an initially invalid plan cannot rehabilitate either gate", async () => {
  const { blobs, entries, session } = fixture();
  const mutablePlan = JSON.parse(JSON.stringify(plan));
  mutablePlan.tiles[0].x += 1;
  const pending = verifyOfflineVectorBundle(mutablePlan, entries, session, blobs);
  mutablePlan.tiles[0].x = plan.tiles[0].x;
  const rejected = await pending;
  assert.equal(rejected.glyphsVerified, false);
  assert.equal(rejected.spriteVerified, false);
  assert.equal(rejected.bundleVerified, false);
  assert.equal(rejected.reason, "invalid-plan");
});

test("offline vector bundle: correcting an initially over-cap session cannot rehabilitate either gate", async () => {
  const { blobs, entries, session } = fixture();
  session.maxConcurrency = 5;
  const pending = verifyOfflineVectorBundle(plan, entries, session, blobs);
  session.maxConcurrency = 4;
  const rejected = await pending;
  assert.equal(rejected.glyphsVerified, false);
  assert.equal(rejected.spriteVerified, false);
  assert.equal(rejected.bundleVerified, false);
  assert.equal(rejected.reason, "concurrency-cap-exceeded");
});

test("offline vector bundle: tampered bytes fail closed before either gate", async () => {
  const { blobs, entries, session } = fixture();
  const tampered = blobs.map(blob => blob.kind === "glyph"
    ? { ...blob, bytes: Uint8Array.from(blob.bytes, (b, i) => i === 0 ? b ^ 1 : b) }
    : blob);
  const result = await verifyOfflineVectorBundle(plan, entries, session, tampered);
  assert.equal(result.bundleVerified, false);
  assert.equal(result.glyphsVerified, false);
  assert.equal(result.spriteVerified, false);
  assert.equal(result.reason, "digest-mismatch");
});

test("offline vector bundle: accessor entries and non-byte blobs are rejected", async () => {
  const { blobs, entries, session } = fixture();
  const accessorEntries = entries.map((entry, i) => i === 0
    ? Object.defineProperty({ ...entry }, "sha256",
      { enumerable: true, get: () => entry.sha256 })
    : entry);
  const accessorResult = await verifyOfflineVectorBundle(
    plan, accessorEntries, session, blobs);
  assert.equal(accessorResult.bundleVerified, false);
  assert.equal(accessorResult.reason, "invalid-entries");

  const badBlobs = blobs.map((blob, i) => i === 0
    ? { ...blob, bytes: [1, 2, 3] } : blob);
  const blobResult = await verifyOfflineVectorBundle(plan, entries, session, badBlobs);
  assert.equal(blobResult.bundleVerified, false);
  assert.equal(blobResult.reason, "invalid-blob");
});
