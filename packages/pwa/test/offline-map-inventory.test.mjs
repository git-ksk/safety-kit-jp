import { test } from "node:test";
import assert from "node:assert/strict";
import { planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { validateOfflineMapMeta } from "../experiments/offline-map/offline-map-meta.mjs";
import { verifyOfflineMapInventory } from "../experiments/offline-map/offline-map-inventory.mjs";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const center = { lat: 35.4437, lon: 139.638 };
const args = { radiusMeters: 1000, minZoom: 12, maxZoom: 13 };
const plan = planOfflineMapTiles({ ...center, ...args });
const BYTES_PER_TILE = 1000;
const META = { version: 1, layer: "blank", savedAt: "2026-12-20T12:00:00.000Z",
  center, ...args, tileCount: plan.tileCount,
  byteCount: plan.tileCount * BYTES_PER_TILE, bounds: plan.bounds,
  attribution: "国土地理院（地理院タイル）" };
const digest = i => i.toString(16).padStart(64, "0");
const completeEntries = () => plan.tiles.map((tile, i) =>
  ({ ...tile, byteCount: BYTES_PER_TILE, sha256: digest(i + 1) }));

test("offline map inventory: exact ledger verifies, metadata alone and imagery do not", () => {
  assert.equal(validateOfflineMapMeta(META, NOW).inventoryVerified, false);
  const entries = completeEntries().reverse();
  const verified = verifyOfflineMapInventory(
    JSON.parse(JSON.stringify(META)), JSON.parse(JSON.stringify(entries)), NOW);
  assert.equal(verified.inventoryVerified, true);
  assert.equal(verified.imageryVerified, false);
  assert.equal(verified.reason, null);
  assert.equal(verified.tileCount, plan.tileCount);
  assert.equal(verified.entryCount, plan.tileCount);
  assert.equal(verified.missingCount, 0);
  assert.equal(verified.extraCount, 0);
  assert.equal(verified.duplicateCount, 0);
  assert.equal(verified.totalBytes, META.byteCount);
  assert.equal(Object.hasOwn(verified, "saved"), false);
  assert.equal(Object.hasOwn(verified, "covered"), false);
  assert.ok(Object.isFrozen(verified));
});

test("offline map inventory: a duplicate cannot mask a missing tile at equal bytes", () => {
  const entries = completeEntries();
  entries[entries.length - 1] = { ...entries[0] };
  const result = verifyOfflineMapInventory(META, entries, NOW);
  assert.equal(result.inventoryVerified, false);
  assert.equal(result.reason, "inventory-incomplete");
  assert.equal(result.missingCount, 1);
  assert.equal(result.duplicateCount, 1);
  assert.equal(result.entryCount, plan.tileCount);
  assert.equal(result.totalBytes, META.byteCount);
});

test("offline map inventory: missing, extra and empty ledgers fail closed with counts", () => {
  const missing = verifyOfflineMapInventory(META, completeEntries().slice(1), NOW);
  assert.equal(missing.inventoryVerified, false);
  assert.equal(missing.missingCount, 1);

  const extraEntries = completeEntries();
  extraEntries[0] = { z: 12, x: 0, y: 0, byteCount: BYTES_PER_TILE, sha256: digest(999) };
  const extra = verifyOfflineMapInventory(META, extraEntries, NOW);
  assert.equal(extra.inventoryVerified, false);
  assert.equal(extra.extraCount, 1);
  assert.equal(extra.missingCount, 1);

  const empty = verifyOfflineMapInventory(META, [], NOW);
  assert.equal(empty.inventoryVerified, false);
  assert.equal(empty.missingCount, plan.tileCount);
  assert.equal(empty.totalBytes, 0);
});

test("offline map inventory: byte mismatch, cap and malformed entries are rejected", () => {
  const short = completeEntries();
  short[0] = { ...short[0], byteCount: BYTES_PER_TILE - 1 };
  const mismatch = verifyOfflineMapInventory(META, short, NOW);
  assert.equal(mismatch.inventoryVerified, false);
  assert.equal(mismatch.reason, "byte-mismatch");

  const overCapMeta = { ...META, byteCount: 100 * 1024 * 1024 + 1 };
  const overCapEntries = completeEntries();
  overCapEntries[0] = { ...overCapEntries[0],
    byteCount: overCapMeta.byteCount - (plan.tileCount - 1) * BYTES_PER_TILE };
  const overCap = verifyOfflineMapInventory(overCapMeta, overCapEntries, NOW);
  assert.equal(overCap.inventoryVerified, false);
  assert.equal(overCap.reason, "byte-cap-exceeded");

  let accessed = false;
  const accessorEntries = completeEntries();
  Object.defineProperty(accessorEntries, "0", {
    enumerable: true, get() { accessed = true; return completeEntries()[0]; } });
  const badLedgers = [null, {}, "entries", accessorEntries,
    completeEntries().map((e, i) => i === 0 ? { ...e, byteCount: 0 } : e),
    completeEntries().map((e, i) => i === 0 ? { ...e, sha256: "A".repeat(64) } : e),
    completeEntries().map((e, i) => i === 0 ? { ...e, sha256: "abc" } : e),
    completeEntries().map((e, i) => i === 0 ? { ...e, extra: true } : e),
    completeEntries().map((e, i) => i === 0 ? { ...e, z: "12" } : e)];
  for (const ledger of badLedgers) {
    const result = verifyOfflineMapInventory(META, ledger, NOW);
    assert.equal(result.inventoryVerified, false);
  }
  assert.equal(accessed, false);

  const invalidMeta = verifyOfflineMapInventory(
    { ...META, tileCount: plan.tileCount + 1 }, completeEntries(), NOW);
  assert.equal(invalidMeta.inventoryVerified, false);
  assert.equal(invalidMeta.reason, "invalid-meta");
});
