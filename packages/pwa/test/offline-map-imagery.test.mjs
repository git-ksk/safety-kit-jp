import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { OFFLINE_MAP_PLAN_LIMITS, planOfflineMapTiles } from "../experiments/offline-map/offline-map-plan.mjs";
import { verifyOfflineMapImagery } from "../experiments/offline-map/offline-map-imagery.mjs";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const center = { lat: 35.4437, lon: 139.638 };
const args = { radiusMeters: 1000, minZoom: 12, maxZoom: 13 };
const plan = planOfflineMapTiles({ ...center, ...args });
// Distinct, structurally valid 256x256 PNG tile bytes per planned
// tile (grayscale, ancillary tEXt naming the tile, real IDAT).
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = bytes => {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)));
  return out;
};
const pngTile = ({ width = 256, height = 256, bitDepth = 8, colorType = 0,
    text = null, plte = null, extraChunks = [], omitIdat = false,
    raw = null, idatData = null, interlace = 0, splitIdat = false } = {}) => {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([bitDepth, colorType, 0, 0, interlace], 8);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr)];
  if (plte) parts.push(chunk("PLTE", plte));
  if (text !== null) parts.push(chunk("tEXt", new TextEncoder().encode(`tile\0${text}`)));
  parts.push(...extraChunks);
  if (!omitIdat) {
    const data = idatData ?? deflateSync(raw ?? new Uint8Array(height * (1 + width)));
    if (splitIdat) {
      const half = Math.floor(data.byteLength / 2);
      parts.push(chunk("IDAT", data.subarray(0, half)));
      parts.push(chunk("IDAT", data.subarray(half)));
    } else {
      parts.push(chunk("IDAT", data));
    }
  }
  parts.push(chunk("IEND", new Uint8Array(0)));
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  return bytes;
};
const tileBytes = tile => pngTile({ text: `${tile.z}/${tile.x}/${tile.y}` });
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const completeEntries = () => plan.tiles.map(tile => {
  const bytes = tileBytes(tile);
  return { ...tile, byteCount: bytes.byteLength, sha256: sha256(bytes) };
});
const completeTiles = () => plan.tiles.map(tile => ({ ...tile, bytes: tileBytes(tile) }));
const META = { version: 1, layer: "blank", savedAt: "2026-12-20T12:00:00.000Z",
  center, ...args, tileCount: plan.tileCount,
  byteCount: plan.tiles.reduce((sum, tile) => sum + tileBytes(tile).byteLength, 0),
  bounds: plan.bounds,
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
  altered[0].bytes[altered[0].bytes.byteLength - 1] ^= 0xff;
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
  extraTiles[0] = { z: 12, x: 0, y: 0, bytes: pngTile({ text: "extra" }) };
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
  tiles[0].bytes[tiles[0].bytes.byteLength - 1] ^= 0xff;
  entries[0] = { ...entries[0], sha256: "0".repeat(64) };
  const verified = await pending;
  assert.equal(verified.imageryVerified, true);
  assert.equal(verified.mismatchCount, 0);
});

test("offline map imagery: expectations use the exact validated ledger snapshot", async () => {
  const entries = completeEntries();
  const tiles = completeTiles();
  tiles[0].bytes[tiles[0].bytes.byteLength - 1] ^= 0xff;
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
  altered[altered.byteLength - 1] ^= 0xff;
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

test("offline map imagery: digest-matching non-PNG bytes never verify", async () => {
  // Ledger and digest agree with the supplied bytes in every case;
  // only the PNG structure is wrong, so slice 7 alone would verify.
  const withTile0 = async bytes => {
    const entries = completeEntries();
    const tiles = completeTiles();
    const delta = bytes.byteLength - entries[0].byteCount;
    entries[0] = { ...entries[0], byteCount: bytes.byteLength, sha256: sha256(bytes) };
    tiles[0] = { ...tiles[0], bytes };
    return verifyOfflineMapImagery(
      { ...META, byteCount: META.byteCount + delta }, entries, tiles, NOW);
  };
  const good = tileBytes(plan.tiles[0]);
  const badCrc = Uint8Array.from(good);
  badCrc[badCrc.byteLength - 13] ^= 0xff; // last IDAT data byte
  const cases = [
    new TextEncoder().encode("<html>404 Not Found</html>"),
    good.slice(0, good.byteLength - 12), // IEND removed
    Uint8Array.from([...good, 0]), // trailing byte after IEND
    badCrc,
    pngTile({ width: 255 }),
    pngTile({ height: 512 }),
    pngTile({ bitDepth: 16, colorType: 3, plte: new Uint8Array([0, 0, 0]) }),
    pngTile({ colorType: 3 }), // palette image without PLTE
    pngTile({ omitIdat: true }),
    pngTile({ extraChunks: [chunk("ABCD", new Uint8Array([1]))] }),
    pngTile({ extraChunks: [chunk("IHDR", new Uint8Array(13))] }),
  ];
  for (const bytes of cases) {
    const result = await withTile0(bytes);
    assert.equal(result.ledgerVerified, true);
    assert.equal(result.imageryVerified, false);
    assert.equal(result.inventoryVerified, false);
    assert.equal(result.reason, "invalid-png");
    assert.equal(result.invalidPngCount, 1);
    assert.equal(result.mismatchCount, 0);
  }
  // Official exceptions still pass: palette image with PLTE, and an
  // unknown ancillary chunk (the fixture tEXt is one already).
  const palette = await withTile0(pngTile({ colorType: 3, bitDepth: 8,
    plte: new Uint8Array([0, 0, 0, 255, 255, 255]) }));
  assert.equal(palette.imageryVerified, true);
  assert.equal(palette.invalidPngCount, 0);
  const ancillary = await withTile0(pngTile({
    extraChunks: [chunk("abCD", new Uint8Array([1, 2, 3]))] }));
  assert.equal(ancillary.imageryVerified, true);
});

test("offline map imagery: CRC-valid IDAT must meet strict storage-candidate rule", async () => {
  const withTile0 = async bytes => {
    const entries = completeEntries();
    const tiles = completeTiles();
    const delta = bytes.byteLength - entries[0].byteCount;
    entries[0] = { ...entries[0], byteCount: bytes.byteLength, sha256: sha256(bytes) };
    tiles[0] = { ...tiles[0], bytes };
    return verifyOfflineMapImagery(
      { ...META, byteCount: META.byteCount + delta }, entries, tiles, NOW);
  };
  const good = tileBytes(plan.tiles[0]);
  const badFilter = new Uint8Array(256 * 257);
  badFilter[0] = 5;
  const separatedParts = [good.subarray(0, good.byteLength - 12),
    chunk("tEXt", new TextEncoder().encode("x\0y")),
    chunk("IDAT", deflateSync(new Uint8Array(0))),
    good.subarray(good.byteLength - 12)];
  const separated = new Uint8Array(
    separatedParts.reduce((sum, part) => sum + part.byteLength, 0));
  let separatedAt = 0;
  for (const part of separatedParts) {
    separated.set(part, separatedAt);
    separatedAt += part.byteLength;
  }
  const cases = [
    pngTile({ idatData: new TextEncoder().encode("not a zlib stream at all") }),
    pngTile({ raw: new Uint8Array(100) }),
    pngTile({ raw: new Uint8Array(257 * 257) }),
    pngTile({ raw: badFilter }),
    // PNG decoders may ignore unused final-IDAT bytes; our storage
    // candidate policy intentionally rejects incomplete consumption.
    pngTile({ idatData: Uint8Array.from(
      [...deflateSync(new Uint8Array(256 * 257)), 1, 2, 3]) }),
    separated,
  ];
  for (const bytes of cases) {
    const result = await withTile0(bytes);
    assert.equal(result.ledgerVerified, true);
    assert.equal(result.imageryVerified, false);
    assert.equal(result.reason, "invalid-png");
    assert.equal(result.invalidPngCount, 1);
  }
  // Official exceptions still pass: split consecutive IDAT, and an
  // interlaced (Adam7) tile with exactly the pass geometry implied.
  const split = await withTile0(pngTile({ splitIdat: true }));
  assert.equal(split.imageryVerified, true);
  const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
    [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
  let interlacedRaw = 0;
  for (const [x0, y0, dx, dy] of passes) {
    interlacedRaw += Math.ceil((256 - y0) / dy) *
      (1 + Math.ceil((256 - x0) / dx));
  }
  const interlaced = await withTile0(pngTile({
    interlace: 1, raw: new Uint8Array(interlacedRaw) }));
  assert.equal(interlaced.imageryVerified, true);
});

test("offline map imagery: enforce the 1 MiB per-tile input ceiling", async () => {
  const withTile0 = async bytes => {
    const entries = completeEntries();
    const tiles = completeTiles();
    const delta = bytes.byteLength - entries[0].byteCount;
    entries[0] = { ...entries[0], byteCount: bytes.byteLength, sha256: sha256(bytes) };
    tiles[0] = { ...tiles[0], bytes };
    return verifyOfflineMapImagery(
      { ...META, byteCount: META.byteCount + delta }, entries, tiles, NOW);
  };
  // Valid PNG with an ancillary payload, right at and just above the
  // online tile byte budget (no decompression expansion fixture).
  const cap = 1024 * 1024;
  const empty = pngTile({ extraChunks: [chunk("abCD", new Uint8Array(0))] });
  const atSize = size => pngTile({
    extraChunks: [chunk("abCD", new Uint8Array(size - empty.byteLength))],
  });
  const within = await withTile0(atSize(cap));
  assert.equal(within.imageryVerified, true);
  const over = await withTile0(atSize(cap + 1));
  assert.equal(over.ledgerVerified, true);
  assert.equal(over.imageryVerified, false);
  assert.equal(over.reason, "tile-byte-cap-exceeded");

  const tiles = completeTiles();
  tiles[0] = { ...tiles[0], bytes: atSize(cap + 1) };
  const actualOver = await verifyOfflineMapImagery(META, completeEntries(), tiles, NOW);
  assert.equal(actualOver.imageryVerified, false);
  assert.equal(actualOver.reason, "tile-byte-cap-exceeded");
});

test("offline map imagery: consecutive empty IDAT chunks keep the valid payload", async () => {
  const emptyIdat = chunk("IDAT", new Uint8Array(0));
  const bytes = pngTile({ extraChunks: Array(1024).fill(emptyIdat), splitIdat: true });
  const entries = completeEntries();
  const tiles = completeTiles();
  const delta = bytes.byteLength - entries[0].byteCount;
  entries[0] = { ...entries[0], byteCount: bytes.byteLength, sha256: sha256(bytes) };
  tiles[0] = { ...tiles[0], bytes };
  const verified = await verifyOfflineMapImagery(
    { ...META, byteCount: META.byteCount + delta }, entries, tiles, NOW);
  assert.equal(verified.imageryVerified, true);
  assert.equal(verified.inventoryVerified, false);
});
