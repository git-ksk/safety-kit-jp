import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import {
  OFFLINE_VECTOR_LIMITS, verifyOfflineVectorLedger,
} from "../experiments/offline-map/offline-map-vector-ledger.mjs";

const plan = planOfflineMapTiles({
  lat: 35.4437, lon: 139.638, radiusMeters: 1000, minZoom: 12, maxZoom: 13,
});
const digest = i => i.toString(16).padStart(64, "0");
const completeEntries = () => [
  ...plan.tiles.map((tile, i) => ({
    kind: "tile", id: `${tile.z}/${tile.x}/${tile.y}`,
    byteCount: 1000, sha256: digest(i + 1),
  })),
  { kind: "style", id: "style:synthetic", byteCount: 2000, sha256: digest(9001) },
  { kind: "sprite", id: "sprite:synthetic", byteCount: 3000, sha256: digest(9002) },
  { kind: "glyph", id: "glyph:synthetic/0-255", byteCount: 4000, sha256: digest(9003) },
];
const totalOf = entries => entries.reduce((sum, e) => sum + e.byteCount, 0);
const sessionFor = entries => ({
  tileFetchStarts: plan.tileCount, maxConcurrency: 4,
  receivedBytes: totalOf(entries),
});

test("offline vector ledger: complete synthetic ledger verifies, storage and rendering do not", () => {
  const entries = completeEntries().reverse();
  const verified = verifyOfflineVectorLedger(
    JSON.parse(JSON.stringify(plan)), entries, sessionFor(entries));
  assert.equal(verified.ledgerVerified, true);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.renderingVerified, false);
  assert.equal(verified.reason, null);
  assert.equal(verified.missingTileCount, 0);
  assert.equal(verified.extraTileCount, 0);
  assert.equal(verified.duplicateCount, 0);
  assert.deepEqual(verified.resourceCounts, { style: 1, sprite: 1, glyph: 1 });
  assert.deepEqual(verified.missingResourceKinds, []);
  assert.equal(verified.totalBytes, totalOf(entries));
  assert.equal(Object.hasOwn(verified, "saved"), false);
  assert.equal(Object.hasOwn(verified, "covered"), false);
  assert.ok(Object.isFrozen(verified));
});

test("offline vector ledger: a duplicate tile cannot mask a missing tile", () => {
  const entries = completeEntries();
  entries[plan.tileCount - 1] = { ...entries[0] };
  const result = verifyOfflineVectorLedger(plan, entries, sessionFor(entries));
  assert.equal(result.ledgerVerified, false);
  assert.equal(result.reason, "ledger-incomplete");
  assert.equal(result.missingTileCount, 1);
  assert.equal(result.duplicateCount, 1);
});

test("offline vector ledger: missing glyph kind and extra tile fail closed", () => {
  const noGlyph = completeEntries().filter(e => e.kind !== "glyph");
  const missing = verifyOfflineVectorLedger(plan, noGlyph, sessionFor(noGlyph));
  assert.equal(missing.ledgerVerified, false);
  assert.equal(missing.reason, "ledger-incomplete");
  assert.deepEqual(missing.missingResourceKinds, ["glyph"]);

  const extra = [...completeEntries(),
    { kind: "tile", id: "12/0/0", byteCount: 1, sha256: digest(9999) }];
  const withExtra = verifyOfflineVectorLedger(plan, extra, sessionFor(extra));
  assert.equal(withExtra.ledgerVerified, false);
  assert.equal(withExtra.reason, "ledger-incomplete");
  assert.equal(withExtra.extraTileCount, 1);
});

test("offline vector ledger: 50,000,000-byte cap is exact for stored and received bytes", () => {
  const entries = completeEntries();
  const filler = OFFLINE_VECTOR_LIMITS.maxTotalBytes - totalOf(entries);
  entries.push({ kind: "glyph", id: "glyph:synthetic/256-511",
    byteCount: filler, sha256: digest(9100) });
  const atCap = verifyOfflineVectorLedger(plan, entries, sessionFor(entries));
  assert.equal(atCap.ledgerVerified, true);
  assert.equal(atCap.totalBytes, 50_000_000);

  const overStored = entries.map((e, i) =>
    i === entries.length - 1 ? { ...e, byteCount: e.byteCount + 1 } : e);
  const over = verifyOfflineVectorLedger(plan, overStored, sessionFor(overStored));
  assert.equal(over.ledgerVerified, false);
  assert.equal(over.reason, "byte-cap-exceeded");

  const small = completeEntries();
  const overReceived = verifyOfflineVectorLedger(plan, small,
    { ...sessionFor(small), receivedBytes: 50_000_001 });
  assert.equal(overReceived.ledgerVerified, false);
  assert.equal(overReceived.reason, "byte-cap-exceeded");

  const understated = verifyOfflineVectorLedger(plan, small,
    { ...sessionFor(small), receivedBytes: totalOf(small) - 1 });
  assert.equal(understated.ledgerVerified, false);
  assert.equal(understated.reason, "received-byte-mismatch");
});

test("offline vector ledger: fetch-start and concurrency caps include retries", () => {
  const entries = completeEntries();
  const atCaps = verifyOfflineVectorLedger(plan, entries,
    { tileFetchStarts: 800, maxConcurrency: 4, receivedBytes: totalOf(entries) });
  assert.equal(atCaps.ledgerVerified, true);

  const tooManyStarts = verifyOfflineVectorLedger(plan, entries,
    { tileFetchStarts: 801, maxConcurrency: 4, receivedBytes: totalOf(entries) });
  assert.equal(tooManyStarts.ledgerVerified, false);
  assert.equal(tooManyStarts.reason, "fetch-start-cap-exceeded");

  const tooConcurrent = verifyOfflineVectorLedger(plan, entries,
    { tileFetchStarts: 800, maxConcurrency: 5, receivedBytes: totalOf(entries) });
  assert.equal(tooConcurrent.ledgerVerified, false);
  assert.equal(tooConcurrent.reason, "concurrency-cap-exceeded");
});

test("offline vector ledger: tampered plan, accessor entry, and oversized ledger are rejected", () => {
  const entries = completeEntries();
  const tampered = JSON.parse(JSON.stringify(plan));
  tampered.tiles[0] = { ...tampered.tiles[0], x: tampered.tiles[0].x + 1 };
  assert.equal(verifyOfflineVectorLedger(tampered, entries, sessionFor(entries)).reason,
    "invalid-plan");

  const accessor = completeEntries();
  Object.defineProperty(accessor, "0", { enumerable: true, get: () => entries[0] });
  const rejected = verifyOfflineVectorLedger(plan, accessor, sessionFor(entries));
  assert.equal(rejected.ledgerVerified, false);
  assert.equal(rejected.reason, "invalid-entry");

  const oversized = Array.from({ length: OFFLINE_VECTOR_LIMITS.maxEntries + 1 },
    (_, i) => ({ kind: "glyph", id: `glyph:${i}`, byteCount: 1, sha256: digest(i + 1) }));
  assert.equal(verifyOfflineVectorLedger(plan, oversized, sessionFor(entries)).reason,
    "invalid-entries");
});

test("offline vector ledger: understated session figures fail closed", () => {
  const entries = completeEntries();
  const tooFewStarts = verifyOfflineVectorLedger(plan, entries,
    { tileFetchStarts: plan.tileCount - 1, maxConcurrency: 4,
      receivedBytes: totalOf(entries) });
  assert.equal(tooFewStarts.ledgerVerified, false);
  assert.equal(tooFewStarts.reason, "session-understated");

  const noConcurrency = verifyOfflineVectorLedger(plan, entries,
    { tileFetchStarts: plan.tileCount, maxConcurrency: 0,
      receivedBytes: totalOf(entries) });
  assert.equal(noConcurrency.ledgerVerified, false);
  assert.equal(noConcurrency.reason, "session-understated");

  // Retries above the tile count remain legitimate.
  const withRetries = verifyOfflineVectorLedger(plan, entries,
    { tileFetchStarts: plan.tileCount + 3, maxConcurrency: 1,
      receivedBytes: totalOf(entries) + 500 });
  assert.equal(withRetries.ledgerVerified, true);
});
