/**
 * Offline map imagery gate (ROADMAP 2026-12-27, slices 7-8).
 * Not shipped in the PWA build; no fetch or storage here.
 *
 * Slice 6 verifies only the inventory ledger: declared byte counts
 * and well-formed SHA-256 strings. This gate additionally requires
 * the actual tile bytes, supplied in memory by the caller, to match
 * the ledger exactly: every planned tile once, no extras or
 * duplicates, each byte length equal to the declared count, and
 * each SHA-256 recomputed from the supplied bytes equal to the
 * ledger digest, and (slice 8) each tile must be a structurally
 * valid 256x256 PNG: signature, chunk walk with CRC-32, IHDR
 * first with a permitted bit-depth/color-type pair, PLTE rules,
 * consecutive IDAT, IEND exactly at end of input, no unknown
 * critical chunk. A digest-matching HTML error page, truncated
 * file or wrong-size image therefore never verifies. Only then
 * is imageryVerified true.
 *
 * Supplied in-memory bytes do not prove durable storage, so
 * inventoryVerified remains false, and nothing here claims the map
 * is saved or covered. IDAT inflate/pixel decoding, provider terms,
 * real acquisition, persistence and offline display remain
 * unverified. Entries and bytes are copied synchronously before
 * the first await, so later caller mutation cannot change the
 * outcome of a verification already started.
 */
import { OFFLINE_MAP_PLAN_LIMITS, readPlainRecord } from "./offline-map-plan.mjs";
import { verifyOfflineMapInventory } from "./offline-map-inventory.mjs";

const ENTRY_KEYS = ["z", "x", "y", "byteCount", "sha256"];
const TILE_KEYS = ["z", "x", "y", "bytes"];
const tileKey = tile => `${tile.z}/${tile.x}/${tile.y}`;
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayName = Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayProto, "byteLength").get;
const typedArrayBuffer = Object.getOwnPropertyDescriptor(typedArrayProto, "buffer").get;
const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
const typedArraySet = typedArrayProto.set;

function snapshotLedgerEntries(entries) {
  if (!Array.isArray(entries)) return null;
  const count = Object.getOwnPropertyDescriptor(entries, "length")?.value;
  if (!Number.isSafeInteger(count) || count < 0 ||
      count > OFFLINE_MAP_PLAN_LIMITS.maxTiles ||
      Reflect.ownKeys(entries).length !== count + 1) return null;
  const snapshot = [];
  for (let i = 0; i < count; i += 1) {
    const d = Object.getOwnPropertyDescriptor(entries, String(i));
    snapshot.push(d && d.enumerable && Object.hasOwn(d, "value")
      ? readPlainRecord(d.value, ENTRY_KEYS) : null);
  }
  return snapshot;
}

function tileByteLength(bytes) {
  if (typedArrayName.call(bytes) !== "Uint8Array") return null;
  try {
    // Require an ordinary ArrayBuffer, not shared memory that can mutate
    // during a synchronous copy. These getters ignore instance properties.
    arrayBufferLength.call(typedArrayBuffer.call(bytes));
    return typedArrayLength.call(bytes);
  } catch {
    return null;
  }
}

function result(fields) {
  return Object.freeze({ ledgerVerified: false, inventoryVerified: false,
    imageryVerified: false, reason: null, tileCount: null, blobCount: null,
    missingCount: null, extraCount: null, duplicateCount: null,
    mismatchCount: null, invalidPngCount: null, totalBytes: null, ...fields });
}

function hex(buffer) {
  return [...new Uint8Array(buffer)]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const BIT_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8],
  4: [8, 16], 6: [8, 16] };

function crc32(bytes, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (bytes, at) => bytes[at] * 0x1000000 +
  (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];

/**
 * Structural PNG check for one 256x256 tile (the basemap tile
 * size). This walks chunks and CRCs only; it does not inflate
 * IDAT or decode pixels, so decodability stays unverified.
 */
function isPngTile(bytes) {
  if (bytes.byteLength < PNG_SIGNATURE.length + 12) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  let at = PNG_SIGNATURE.length;
  let seenIhdr = false, seenPlte = false, seenIdat = false;
  let idatEnded = false, idatBytes = 0, bitDepth = 0, colorType = -1;
  while (at < bytes.byteLength) {
    if (bytes.byteLength - at < 12) return false;
    const length = u32(bytes, at);
    if (length > 0x7fffffff || length > bytes.byteLength - at - 12) return false;
    const typeAt = at + 4, dataAt = at + 8, crcAt = dataAt + length;
    let type = "";
    for (let i = 0; i < 4; i += 1) {
      const code = bytes[typeAt + i];
      if (!((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a))) {
        return false;
      }
      type += String.fromCharCode(code);
    }
    // Reserved bit: third type letter must be uppercase in a
    // conforming PNG; unknown critical chunks must not be ignored.
    if (bytes[typeAt + 2] > 0x5a) return false;
    if (crc32(bytes, typeAt, crcAt) !== u32(bytes, crcAt)) return false;
    if (!seenIhdr) {
      if (type !== "IHDR" || length !== 13) return false;
      if (u32(bytes, dataAt) !== 256 || u32(bytes, dataAt + 4) !== 256) return false;
      bitDepth = bytes[dataAt + 8];
      colorType = bytes[dataAt + 9];
      if (!BIT_DEPTHS[colorType]?.includes(bitDepth)) return false;
      if (bytes[dataAt + 10] !== 0 || bytes[dataAt + 11] !== 0 ||
          bytes[dataAt + 12] > 1) return false;
      seenIhdr = true;
    } else if (type === "IHDR") {
      return false;
    } else if (type === "PLTE") {
      if (seenPlte || seenIdat || colorType === 0 || colorType === 4) return false;
      if (length === 0 || length % 3 !== 0 || length > 768 ||
          (colorType === 3 && length / 3 > 2 ** bitDepth)) return false;
      seenPlte = true;
    } else if (type === "IDAT") {
      if (idatEnded || (colorType === 3 && !seenPlte)) return false;
      seenIdat = true;
      idatBytes += length;
    } else if (type === "IEND") {
      return length === 0 && seenIdat && idatBytes > 0 &&
        crcAt + 4 === bytes.byteLength;
    } else if (bytes[typeAt] <= 0x5a) {
      return false; // unknown critical chunk
    }
    if (seenIdat && type !== "IDAT") idatEnded = true;
    at = crcAt + 4;
  }
  return false; // no IEND
}

/**
 * Verify supplied tile bytes against a ledger that itself verifies
 * against the metadata candidate's recomputed plan. Fail-closed:
 * an unverified ledger, malformed/missing/extra/duplicated blobs,
 * a byte-length mismatch, or any recomputed digest differing from
 * the ledger keeps imageryVerified false with a finite reason code.
 */
export async function verifyOfflineMapImagery(meta, entries, tiles, nowMs) {
  try {
    // Validate and derive expectations from the same bounded plain snapshot.
    const snapshot = snapshotLedgerEntries(entries);
    const ledger = verifyOfflineMapInventory(meta, snapshot, nowMs);
    if (!ledger.ledgerVerified) {
      return result({ reason: ledger.reason ?? "invalid-entries",
        tileCount: ledger.tileCount, totalBytes: ledger.totalBytes });
    }
    const expected = new Map(snapshot.map(entry => [tileKey(entry), entry]));
    if (!Array.isArray(tiles)) {
      return result({ ledgerVerified: true, reason: "invalid-tiles",
        tileCount: ledger.tileCount, totalBytes: ledger.totalBytes });
    }
    // Bound the untrusted blob list before enumerating or touching it.
    const blobCount = Object.getOwnPropertyDescriptor(tiles, "length")?.value;
    if (!Number.isSafeInteger(blobCount) || blobCount < 0 ||
        blobCount > OFFLINE_MAP_PLAN_LIMITS.maxTiles ||
        Reflect.ownKeys(tiles).length !== blobCount + 1) {
      return result({ ledgerVerified: true, reason: "invalid-tiles",
        tileCount: ledger.tileCount, totalBytes: ledger.totalBytes });
    }
    const seen = new Set();
    const copies = [];
    let extraCount = 0, duplicateCount = 0, copiedBytes = 0;
    for (let i = 0; i < blobCount; i += 1) {
      const d = Object.getOwnPropertyDescriptor(tiles, String(i));
      const tile = d && d.enumerable && Object.hasOwn(d, "value")
        ? readPlainRecord(d.value, TILE_KEYS) : null;
      const byteLength = tile ? tileByteLength(tile.bytes) : null;
      if (!tile || ![tile.z, tile.x, tile.y].every(Number.isInteger) || byteLength === null) {
        return result({ ledgerVerified: true, reason: "invalid-tile",
          tileCount: ledger.tileCount, blobCount,
          totalBytes: ledger.totalBytes });
      }
      const key = tileKey(tile);
      const claim = expected.get(key);
      if (!claim) { extraCount += 1; continue; }
      if (seen.has(key)) { duplicateCount += 1; continue; }
      seen.add(key);
      // The validated ledger total is already capped at 100 MiB.
      if (byteLength !== claim.byteCount || byteLength > ledger.totalBytes - copiedBytes) {
        return result({ ledgerVerified: true, reason: "byte-mismatch",
          tileCount: ledger.tileCount, blobCount,
          totalBytes: ledger.totalBytes });
      }
      // Native typed-array copy reads only the branded view, not a caller's iterator.
      const bytes = new Uint8Array(byteLength);
      typedArraySet.call(bytes, tile.bytes);
      if (typedArrayLength.call(bytes) !== claim.byteCount) {
        return result({ ledgerVerified: true, reason: "byte-mismatch",
          tileCount: ledger.tileCount, blobCount,
          totalBytes: ledger.totalBytes });
      }
      copiedBytes += byteLength;
      copies.push({ sha256: claim.sha256, bytes });
    }
    const counts = { tileCount: ledger.tileCount, blobCount,
      missingCount: ledger.tileCount - seen.size, extraCount, duplicateCount,
      totalBytes: ledger.totalBytes };
    if (counts.missingCount > 0 || extraCount > 0 || duplicateCount > 0) {
      return result({ ledgerVerified: true, reason: "imagery-incomplete", ...counts });
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.digest !== "function") {
      return result({ ledgerVerified: true, reason: "digest-unavailable", ...counts });
    }
    let mismatchCount = 0;
    for (const copy of copies) {
      const digest = hex(await subtle.digest("SHA-256", copy.bytes));
      if (digest !== copy.sha256) mismatchCount += 1;
    }
    if (mismatchCount > 0) {
      return result({ ledgerVerified: true, reason: "digest-mismatch",
        mismatchCount, ...counts });
    }
    let invalidPngCount = 0;
    for (const copy of copies) {
      if (!isPngTile(copy.bytes)) invalidPngCount += 1;
    }
    if (invalidPngCount > 0) {
      return result({ ledgerVerified: true, reason: "invalid-png",
        mismatchCount: 0, invalidPngCount, ...counts });
    }
    return result({ ledgerVerified: true, imageryVerified: true,
      mismatchCount: 0, invalidPngCount: 0, ...counts });
  } catch {
    return result({ reason: "invalid-tiles" });
  }
}
