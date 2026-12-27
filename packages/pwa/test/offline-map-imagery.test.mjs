import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { OFFLINE_MAP_PLAN_LIMITS, planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { verifyOfflineMapImagery } from "../experiments/offline-map/offline-map-imagery.mjs";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const center = { lat: 35.4437, lon: 139.638 };
const args = { radiusMeters: 1000, minZoom: 12, maxZoom: 13 };
const plan = planOfflineMapTiles({ ...center, ...args });
// Distinct, same-length synthetic tile bytes per planned tile.
const tileBytes = tile => {
  const bytes = new Uint8Array(64);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set(new TextEncoder().encode(`${tile.z}/${tile.x}/${tile.y}`), 8);
  return bytes;
};
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const completeEntries = () => plan.tiles.map(tile => {
  const bytes = tileBytes(tile);
  return { ...tile, byteCount: bytes.byteLength, sha256: sha256(bytes) };
});
const completeTiles = () => plan.tiles.map(tile => ({ ...tile, bytes: tileBytes(tile) }));
const META = { version: 1, layer: "blank", savedAt: "2026-12-20T12:00:00.000Z",
  center, ...args, tileCount: plan.tileCount,
  byteCount: plan.tileCount * 64, bounds: plan.bounds,
  attribution: "国土地理院（地理院タイル）" };

test("offline map imagery: exact bytes verify imagery, not durable inventory", async () => {
  // Blob order is irrelevant, as with the ledger in slice 6.
  const verified = await verifyOfflineMapImagery(
    META, completeEntries(), completeTiles().reverse(), NOW);
  assert.equal(verified.ledgerVerified, true);
  assert.equal(verified.imageryVerified, true);
  assert.equal(verified.inventoryVerified, false);
  assert.equal(verified.reason, null);
  assert.equal(verified.tileCount, plan.tileCount);
  assert.equal(verified.blobCount, plan.tileCount);
  assert.equal(verified.missingCount, 0);
  assert.equal(verified.extraCount, 0);
  assert.equal(verified.duplicateCount, 0);
  assert.equal(verified.mismatchCount, 0);
  assert.equal(verified.totalBytes, META.byteCount);
  assert.equal(Object.hasOwn(verified, "saved"), false);
  assert.equal(Object.hasOwn(verified, "covered"), false);
  assert.ok(Object.isFrozen(verified));
});

test("offline map imagery: same-length altered or swapped bytes never verify", async () => {
  const altered = completeTiles();
  altered[0] = { ...altered[0], bytes: Uint8Array.from(altered[0].bytes) };
  altered[0].bytes[63] ^= 0xff;
  const alteredResult = await verifyOfflineMapImagery(
    META, completeEntries(), altered, NOW);
  assert.equal(alteredResult.ledgerVerified, true);
  assert.equal(alteredResult.imageryVerified, false);
  assert.equal(alteredResult.inventoryVerified, false);
  assert.equal(alteredResult.reason, "digest-mismatch");
  assert.equal(alteredResult.mismatchCount, 1);

  const swapped = completeTiles();
  const first = swapped[0].bytes;
  swapped[0] = { ...swapped[0], bytes: swapped[1].bytes };
  swapped[1] = { ...swapped[1], bytes: first };
  const swappedResult = await verifyOfflineMapImagery(
    META, completeEntries(), swapped, NOW);
  assert.equal(swappedResult.imageryVerified, false);
  assert.equal(swappedResult.reason, "digest-mismatch");
  assert.equal(swappedResult.mismatchCount, 2);
});

test("offline map imagery: missing, extra, duplicate and short blobs fail closed", async () => {
  const missing = await verifyOfflineMapImagery(
    META, completeEntries(), completeTiles().slice(1), NOW);
  assert.equal(missing.imageryVerified, false);
  assert.equal(missing.reason, "imagery-incomplete");
  assert.equal(missing.missingCount, 1);

  const extraTiles = completeTiles();
  extraTiles[0] = { z: 12, x: 0, y: 0, bytes: new Uint8Array(64) };
  const extra = await verifyOfflineMapImagery(
    META, completeEntries(), extraTiles, NOW);
  assert.equal(extra.imageryVerified, false);
  assert.equal(extra.reason, "imagery-incomplete");
  assert.equal(extra.extraCount, 1);
  assert.equal(extra.missingCount, 1);

  const duplicateTiles = completeTiles();
  duplicateTiles[duplicateTiles.length - 1] = { ...duplicateTiles[0] };
  const duplicate = await verifyOfflineMapImagery(
    META, completeEntries(), duplicateTiles, NOW);
  assert.equal(duplicate.imageryVerified, false);
  assert.equal(duplicate.reason, "imagery-incomplete");
  assert.equal(duplicate.duplicateCount, 1);
  assert.equal(duplicate.missingCount, 1);

  const shortTiles = completeTiles();
  shortTiles[0] = { ...shortTiles[0], bytes: shortTiles[0].bytes.slice(1) };
  const short = await verifyOfflineMapImagery(
    META, completeEntries(), shortTiles, NOW);
  assert.equal(short.imageryVerified, false);
  assert.equal(short.reason, "byte-mismatch");
});

test("offline map imagery: unverified ledger and malformed blobs are rejected", async () => {
  const incompleteLedger = await verifyOfflineMapImagery(
    META, completeEntries().slice(1), completeTiles(), NOW);
  assert.equal(incompleteLedger.ledgerVerified, false);
  assert.equal(incompleteLedger.imageryVerified, false);
  assert.equal(incompleteLedger.reason, "inventory-incomplete");

  const badTileLists = [null, {}, "tiles",
    completeTiles().map((t, i) => i === 0 ? { ...t, bytes: [...t.bytes] } : t),
    completeTiles().map((t, i) => i === 0 ? { ...t, bytes: t.bytes.buffer } : t),
    completeTiles().map((t, i) => i === 0 ? { ...t, extra: true } : t),
    completeTiles().map((t, i) => i === 0 ? { ...t, z: "12" } : t)];
  for (const tiles of badTileLists) {
    const result = await verifyOfflineMapImagery(
      META, completeEntries(), tiles, NOW);
    assert.equal(result.imageryVerified, false);
    assert.equal(result.inventoryVerified, false);
  }

  let accessed = false;
  const accessorTiles = completeTiles();
  Object.defineProperty(accessorTiles, "0", {
    enumerable: true, get() { accessed = true; return completeTiles()[0]; } });
  const accessor = await verifyOfflineMapImagery(
    META, completeEntries(), accessorTiles, NOW);
  assert.equal(accessor.imageryVerified, false);
  assert.equal(accessed, false);

  let enumerated = false;
  const oversized = new Proxy(new Array(OFFLINE_MAP_PLAN_LIMITS.maxTiles + 1), {
    ownKeys(target) { enumerated = true; return Reflect.ownKeys(target); },
  });
  const overCap = await verifyOfflineMapImagery(
    META, completeEntries(), oversized, NOW);
  assert.equal(overCap.imageryVerified, false);
  assert.equal(overCap.reason, "invalid-tiles");
  assert.equal(enumerated, false);
});

test("offline map imagery: caller mutation after start cannot change the outcome", async () => {
  const entries = completeEntries();
  const tiles = completeTiles();
  const pending = verifyOfflineMapImagery(META, entries, tiles, NOW);
  tiles[0].bytes[63] ^= 0xff;
  entries[0] = { ...entries[0], sha256: "0".repeat(64) };
  const verified = await pending;
  assert.equal(verified.imageryVerified, true);
  assert.equal(verified.mismatchCount, 0);
});

test("offline map imagery: expectations use the exact validated ledger snapshot", async () => {
  const entries = completeEntries();
  const tiles = completeTiles();
  tiles[0].bytes[63] ^= 0xff;
  let reads = 0;
  const changingLedger = new Proxy(entries, {
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      if (key !== "0" || ++reads === 1) return descriptor;
      return { ...descriptor, value: { ...descriptor.value, sha256: sha256(tiles[0].bytes) } };
    },
  });
  const verified = await verifyOfflineMapImagery(META, changingLedger, tiles, NOW);
  assert.equal(reads, 1);
  assert.equal(verified.ledgerVerified, true);
  assert.equal(verified.imageryVerified, false);
  assert.equal(verified.reason, "digest-mismatch");
});

test("offline map imagery: verification uses native view lengths and bytes only", async () => {
  const entries = completeEntries();
  const tiles = completeTiles();
  const original = tiles[0].bytes;
  const short = original.slice(1);
  let overrideAccesses = 0;
  const fakeProperties = view => Object.defineProperties(view, {
    byteLength: { get() { overrideAccesses += 1; return original.byteLength; } },
    [Symbol.iterator]: { value() { overrideAccesses += 1; return original[Symbol.iterator](); } },
  });
  tiles[0].bytes = fakeProperties(short);
  const shortResult = await verifyOfflineMapImagery(META, entries, tiles, NOW);
  assert.equal(shortResult.imageryVerified, false);
  assert.equal(shortResult.reason, "byte-mismatch");

  const altered = original.slice();
  altered[63] ^= 0xff;
  tiles[0].bytes = fakeProperties(altered);
  const alteredResult = await verifyOfflineMapImagery(META, entries, tiles, NOW);
  assert.equal(alteredResult.imageryVerified, false);
  assert.equal(alteredResult.reason, "digest-mismatch");
  assert.equal(overrideAccesses, 0);

  const shared = new Uint8Array(new SharedArrayBuffer(original.byteLength));
  shared.set(original);
  tiles[0].bytes = shared;
  const sharedResult = await verifyOfflineMapImagery(META, entries, tiles, NOW);
  assert.equal(sharedResult.imageryVerified, false);
  assert.equal(sharedResult.reason, "invalid-tile");
});
